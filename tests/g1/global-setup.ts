import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { Client } from "pg";
import type { TestProject } from "vitest/node";
import { DATABASE_URL, RLS_TEST_MODE } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_URL } from "../stack/config";
import { client, prepareCapabilities } from "./capabilities";

export default async function setup(project: TestProject) {
  assert.ok(
    process.env.DATABASE_URL && process.env.RLS_TEST_MODE,
    "G1 requires explicit disposable DATABASE_URL and RLS_TEST_MODE",
  );
  assert.match(new URL(DATABASE_URL).hostname, /^(localhost|127\.0\.0\.1)$/);
  if (RLS_TEST_MODE === "supabase") {
    assert.ok(
      STACK_AVAILABLE && process.env.SUPABASE_SERVICE_ROLE_KEY,
      "G1 real API evidence required",
    );
    assert.equal(new URL(SUPABASE_URL).hostname, new URL(DATABASE_URL).hostname);
  }
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    assert.ok(
      (await db.query("select to_regprocedure('private.guard_g0_v1_write()') is not null ok"))
        .rows[0].ok,
      "Run historical 0042 stage, then G0 before G1",
    );
    assert.equal(
      (
        await db.query(
          "select count(*)::int n from pg_policies where schemaname='storage' and policyname like 'm5_g1_%'",
        )
      ).rows[0].n,
      0,
      "G1 already installed: reset the disposable DB to 0042 and run G0 first; never reapply",
    );
    const caps = RLS_TEST_MODE === "supabase" ? await prepareCapabilities() : null;
    project.provide("g1Capabilities", caps);
    const snapshot = async () => {
      const relations = (
        await db.query(
          "select schemaname,tablename from pg_tables where schemaname in ('public','private','storage') order by 1,2",
        )
      ).rows;
      const result = [];
      for (const { schemaname, tablename } of relations) {
        // Identifiers are Catalog-owned, quoted; no user supplied identifier.
        const relation = [schemaname, tablename]
          .map((x: string) => `"${x.replaceAll('"', '""')}"`)
          .join(".");
        result.push(
          (
            await db.query(
              `select md5(coalesce(string_agg(to_jsonb(t)::text,',' order by to_jsonb(t)::text),'')) digest from ${relation} t`,
            )
          ).rows,
        );
      }
      result.push(
        (
          await db.query(
            "select oid,relacl,relrowsecurity,relforcerowsecurity from pg_class where relnamespace in ('public'::regnamespace,'private'::regnamespace,'storage'::regnamespace) order by oid",
          )
        ).rows,
      );
      result.push(
        (
          await db.query(
            "select oid,proacl,prosrc from pg_proc where pronamespace in ('public'::regnamespace,'private'::regnamespace) order by oid",
          )
        ).rows,
      );
      result.push(
        (
          await db.query(
            "select oid,tgenabled,pg_get_triggerdef(oid) from pg_trigger where not tgisinternal order by oid",
          )
        ).rows,
      );
      return result;
    };
    const before = await snapshot();
    const policies = (
      await db.query(
        "select * from pg_policies where schemaname='storage' order by tablename,policyname",
      )
    ).rows;
    await db.query(
      await readFile("supabase/migrations/20261024183259_m5_g1_media_jwt_embargo.sql", "utf8"),
    );
    assert.deepEqual(
      await snapshot(),
      before,
      "G1 must change no data/objects/ACLs/RLS flags/functions/guards",
    );
    assert.deepEqual(
      (
        await db.query(
          "select * from pg_policies where schemaname='storage' and policyname not like 'm5_g1_%' order by tablename,policyname",
        )
      ).rows,
      policies,
    );
    console.log(
      "[g1] applied once after G0; all public/private/storage rows, keys, metadata, ACLs, functions, triggers and prior policies unchanged",
    );
    if (!caps) console.log("[g1] shim SQL only; Storage HTTP/TUS NOT RUN in this project mode");
    return async () => {
      if (caps) {
        const server = client(process.env.SUPABASE_SERVICE_ROLE_KEY!);
        for (const bucket of ["media", "source-documents"]) {
          const users: { id: string; token: string }[] = [caps.owner, caps.other];
          for (const user of users) {
            const listed = await server.storage.from(bucket).list(`${user.id}/g1`, { limit: 100 });
            assert.equal(listed.error, null);
            const paths: string[] = (listed.data ?? [])
              .filter((o) => o.id)
              .map((o) => `${user.id}/g1/${o.name}`);
            if (paths.length)
              assert.equal((await server.storage.from(bucket).remove(paths)).error, null);
          }
        }
        // Remove a potentially unfinished synthetic TUS session through Storage.
        const terminated = await fetch(caps.location, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
            "tus-resumable": "1.0.0",
          },
        });
        assert.ok([204, 404, 410].includes(terminated.status), `TUS cleanup ${terminated.status}`);
        for (const user of [caps.owner, caps.other])
          assert.equal((await server.auth.admin.deleteUser(user.id)).error, null);
      }
    };
  } finally {
    await db.end();
  }
}
