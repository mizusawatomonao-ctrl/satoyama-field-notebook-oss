import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, expect, it } from "vitest";
import { admin, closeDb, createTestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
afterAll(closeDb);

it("applies the restriction to an inherited authenticated role without persisting role grants", async () => {
  const url = process.env.RLS_M4_DATABASE_URL ?? DATABASE_URL;
  expect(new URL(url).host).toBe(new URL(DATABASE_URL).host);
  expect(new URL(url).pathname).toBe(new URL(DATABASE_URL).pathname);
  const db = new Client({ connectionString: url });
  const role = `g1_inherit_${randomUUID().replaceAll("-", "")}`;
  const key = `${randomUUID()}/inherited.jpg`;
  await db.connect();
  try {
    await db.query("begin");
    await db.query(`create role ${role} nologin inherit; grant authenticated to ${role}`);
    await db.query(
      "insert into storage.objects(bucket_id,name) values('media',$1),('source-documents',$1)",
      [key],
    );
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: key.split("/")[0], role: "authenticated" }),
    ]);
    await db.query(`set local role ${role}`);
    expect(
      (await db.query("select pg_has_role(current_user,'authenticated','USAGE') inherited")).rows[0]
        .inherited,
    ).toBe(true);
    expect(
      (
        await db.query(
          "select name from storage.objects where bucket_id='source-documents' and name=$1",
          [key],
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await db.query("select name from storage.objects where bucket_id='media' and name=$1", [
          key,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      db.query("insert into storage.objects(bucket_id,name) values('media',$1)", [key + ".new"]),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.query("rollback");
    await db.end();
  }
});

it("audits four authenticated RESTRICTIVE commands and unchanged bypass boundary", async () => {
  const policies = (
    await admin.query(
      "select policyname,permissive,roles::text,cmd,qual,with_check from pg_policies where schemaname='storage' and tablename='objects' order by policyname",
    )
  ).rows;
  expect(policies).toHaveLength(8);
  const predicate = "(bucket_id <> 'media'::text)";
  for (const cmd of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
    expect(
      policies.find((p) => p.policyname === `m5_g1_media_${cmd.toLowerCase()}_embargo`),
    ).toEqual({
      policyname: `m5_g1_media_${cmd.toLowerCase()}_embargo`,
      permissive: "RESTRICTIVE",
      roles: "{authenticated}",
      cmd,
      qual: cmd === "INSERT" ? null : predicate,
      with_check: ["INSERT", "UPDATE"].includes(cmd) ? predicate : null,
    });
  }
  for (const role of ["anon", "authenticated"]) {
    expect(
      (await admin.query("select rolbypassrls from pg_roles where rolname=$1", [role])).rows[0]
        .rolbypassrls,
    ).toBe(false);
  }
  expect(
    (
      await admin.query(
        "select count(*)::int n from pg_trigger where tgname like '%_g0_%' and not tgisinternal and tgenabled='O'",
      )
    ).rows[0].n,
  ).toBe(12);
});

it("composes SQL DML with owner-folder grants, prevents bucket reassignment and preserves bytes metadata", async () => {
  const owner = await createTestUser("g1-sql");
  const db = await admin.connect();
  try {
    await db.query("begin");
    const key = `${owner.id}/g1/sql.jpg`;
    await db.query(
      "insert into storage.objects(bucket_id,name,owner_id,metadata) values('media',$1,$2,'{\"size\":3}'),('source-documents',$1,$2,'{\"size\":3}')",
      [key, owner.id],
    );
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: owner.id, role: "authenticated" }),
    ]);
    await db.query("set local role authenticated");
    expect(
      (await db.query("select * from storage.objects where name=$1 and bucket_id='media'", [key]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await db.query(
          "update storage.objects set metadata='{}' where name=$1 and bucket_id='media'",
          [key],
        )
      ).rowCount,
    ).toBe(0);
    for (const statement of [
      "insert into storage.objects(bucket_id,name) values('media',$1)",
      "update storage.objects set bucket_id='media' where bucket_id='source-documents' and name=$1",
    ]) {
      await db.query("savepoint denied");
      await expect(db.query(statement, [key])).rejects.toMatchObject({ code: "42501" });
      await db.query("rollback to denied");
    }
    // DELETE has no existing allow; prove G1 remains a restriction even if an
    // additional permissive policy exists. Everything here rolls back.
    await db.query("reset role");
    await db.query(
      "create policy g1_test_only_allow_delete on storage.objects for delete to authenticated using(true)",
    );
    await db.query("set local role authenticated");
    await db.query("savepoint denied");
    try {
      expect(
        (await db.query("delete from storage.objects where bucket_id='media' and name=$1", [key]))
          .rowCount,
      ).toBe(0);
    } catch (error) {
      expect(error).toMatchObject({ code: "42501" });
      await db.query("rollback to denied");
    }
    expect(
      (
        await db.query(
          "update storage.objects set metadata='{\"size\":4}' where bucket_id='source-documents' and name=$1 returning id",
          [key],
        )
      ).rowCount,
    ).toBe(1);
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: randomUUID(), role: "authenticated" }),
    ]);
    expect((await db.query("select * from storage.objects where name=$1", [key])).rowCount).toBe(0);
    await db.query("reset role");
    expect(
      (
        await db.query("select metadata from storage.objects where bucket_id='media' and name=$1", [
          key,
        ])
      ).rows[0].metadata,
    ).toEqual({ size: 3 });
  } finally {
    await db.query("rollback");
    db.release();
    // This fixture has no domain rows or real Storage object.
    await admin.query("delete from auth.users where id=$1", [owner.id]);
  }
});

it("evaluates bucket-fixed plans at 403 and 1500 synthetic metadata rows without a classifier", async () => {
  const db = await admin.connect();
  try {
    await db.query("begin");
    for (const size of [403, 1500]) {
      const prefix = randomUUID();
      await db.query(
        "insert into storage.objects(bucket_id,name) select 'media',$1||'/'||n||'.jpg' from generate_series(1,$2) n",
        [prefix, size],
      );
      await db.query("set local role authenticated");
      const plan = (
        await db.query(
          "explain (analyze,buffers,format json) select name from storage.objects where bucket_id='media' and name like $1",
          [`${prefix}/%`],
        )
      ).rows[0]["QUERY PLAN"][0];
      expect(plan.Plan["Actual Rows"]).toBe(0);
      expect(JSON.stringify(plan)).not.toMatch(
        /classify_media|media_storage_access_classification/,
      );
      console.log(
        `[g1] metadata ${size}: execution=${plan["Execution Time"]}ms; buffers=${JSON.stringify(plan.Plan["Shared Hit Blocks"])}`,
      );
      await db.query("reset role");
    }
  } finally {
    await db.query("rollback");
    db.release();
  }
});
