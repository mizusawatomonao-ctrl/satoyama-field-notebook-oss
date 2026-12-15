import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb, trusted, denied } from "../fixtures/m4-delivery";
import { DATABASE_URL } from "./config";

const S1 = "127b138c-9882-4ddc-a7ce-29a936bda0de";
const S2 = "380b1109-c427-4c3b-bbd0-51deacb38591";
const S0 = "dd476c7c-eae0-44a3-8935-220d9a8bf52d";
const fn = "media_containment.m5_allow_direct_media_object";
const signature = `${fn}(text,text)`;
const reader = "media_storage_classifier";

async function rollback(run: (db: PoolClient) => Promise<void>) {
  if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(DATABASE_URL).hostname))
    throw new Error("M5 fixtures require an isolated loopback database");
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function rejected(db: PoolClient, sql: string, args: unknown[], code: string) {
  await db.query("savepoint rejected");
  try {
    await expect(db.query(sql, args)).rejects.toMatchObject({ code });
  } finally {
    await db.query("rollback to savepoint rejected");
  }
}
async function subject(db: PoolClient, id: string | null) {
  await db.query("select set_config('request.jwt.claims',$1,true)", [
    JSON.stringify(id ? { sub: id, role: "authenticated", is_anonymous: false } : { role: "anon" }),
  ]);
}
async function classify(db: PoolClient, key: string | null, bucket: string | null = "media") {
  return (await db.query(`select ${fn}($1,$2) allowed`, [bucket, key])).rows[0].allowed as boolean;
}
async function fixture(db: PoolClient) {
  const owner = randomUUID();
  await db.query(
    `insert into auth.users(id,email,email_confirmed_at,is_anonymous,
      raw_user_meta_data,raw_app_meta_data,aud,role)
     values($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
    [owner, `m5-${owner}@rls-test.local`],
  );
  await subject(db, owner);
  const site = (
    await db.query("insert into public.sites(name) values('M5 synthetic') returning id")
  ).rows[0].id;
  const participant = (
    await db.query("select id from public.participants where legacy_profile_id=$1", [owner])
  ).rows[0].id;
  const program = (
    await db.query(
      "insert into public.programs(name,created_by_participant_id) values('M5 synthetic',$1) returning id",
      [participant],
    )
  ).rows[0].id;
  const items = [];
  for (const survey of [S1, S2, S0, randomUUID()]) {
    await db.query("insert into public.surveys(id,site_id) values($1,$2)", [survey, site]);
    const observation = (
      await db.query("insert into public.observations(survey_id) values($1) returning id", [survey])
    ).rows[0].id;
    const original = `${owner}/M5/${survey}/原本 %2F.jpg`;
    const media = (
      await db.query(
        `insert into public.media_assets(observation_id,client_sync_id,media_type,
          storage_path,mime_type,file_size_bytes)
         values($1,$2,'image',$3,'image/jpeg',123) returning id`,
        [observation, randomUUID(), original],
      )
    ).rows[0].id;
    const derivative = `${owner}/M5/${survey}/preview.webp`;
    await db.query(
      `insert into public.media_derivatives(media_asset_id,kind,profile_version,
         storage_path,mime_type,width,height,byte_size)
       values($1,'preview',1,$2,'image/webp',10,10,50)`,
      [media, derivative],
    );
    items.push({ survey, observation, media, original, derivative });
  }
  return { owner, participant, program, items };
}
type Item = Awaited<ReturnType<typeof fixture>>["items"][number];
async function register(db: PoolClient, item: Item, derivative = false) {
  const object = (
    await db.query(
      `insert into private.protected_media_objects
       (media_asset_id,object_class,derivative_kind,profile_version)
       values($1,$2,$3,$4) returning id`,
      [
        item.media,
        derivative ? "derivative" : "original",
        derivative ? "preview" : null,
        derivative ? 1 : null,
      ],
    )
  ).rows[0].id;
  await db.query(
    `insert into private.protected_media_object_keys
     (protected_media_object_id,storage_bucket,storage_path) values($1,'media',$2)`,
    [object, derivative ? item.derivative : item.original],
  );
  return object as string;
}
function seal(db: PoolClient, survey = S1) {
  return db.query(
    `insert into private.media_storage_seals
     (survey_id,operation_id,authorized_actor,audit_reference) values($1,$2,$3,$4)`,
    [survey, randomUUID(), randomUUID(), randomUUID()],
  );
}
async function dataSnapshot(db: PoolClient) {
  return (
    await db.query(`select
      (select jsonb_agg(to_jsonb(t) order by id) from public.surveys t) surveys,
      (select jsonb_agg(to_jsonb(t) order by id) from public.observations t) observations,
      (select jsonb_agg(to_jsonb(t) order by id) from public.media_assets t) media,
      (select jsonb_agg(to_jsonb(t) order by media_asset_id,kind,profile_version) from public.media_derivatives t) derivatives,
      (select jsonb_agg(to_jsonb(t) order by id) from public.media_metadata_extractions t) extractions,
      (select jsonb_agg(to_jsonb(t) order by id) from public.observation_survey_change_events t) corrections,
      (select jsonb_agg(to_jsonb(t) order by id) from private.protected_media_objects t) objects,
      (select jsonb_agg(to_jsonb(t) order by id) from private.protected_media_object_keys t) keys,
      (select jsonb_agg(to_jsonb(t) order by survey_id) from private.media_storage_seals t) seals`)
  ).rows[0];
}

afterAll(closeDb);

describe("M5-I1 inactive classification and empty seals", () => {
  it("keeps the seal empty, API ACLs closed and the dedicated owner minimal", async () => {
    expect((await admin.query("select * from private.media_storage_seals")).rows).toEqual([]);
    const role = (await admin.query("select * from pg_roles where rolname=$1", [reader])).rows[0];
    for (const flag of [
      "rolcanlogin",
      "rolinherit",
      "rolsuper",
      "rolcreatedb",
      "rolcreaterole",
      "rolreplication",
      "rolbypassrls",
    ])
      expect(role[flag]).toBe(false);
    const memberships = (
      await admin.query(
        `select m.*, pg_get_userbyid(m.member) member_name from pg_auth_members m
         where roleid=$1 or member=$1`,
        [role.oid],
      )
    ).rows;
    // Real Supabase postgres is a non-superuser role creator. PostgreSQL keeps
    // its bootstrap ADMIN-only edge; it cannot inherit or SET the role.
    for (const membership of memberships)
      expect(membership).toMatchObject({
        roleid: role.oid,
        member_name: "postgres",
        admin_option: true,
        inherit_option: false,
        set_option: false,
      });
    const catalog = (
      await admin.query(
        `select p.prosecdef,p.provolatile,p.proconfig,p.proleakproof,r.rolname,
         exists(select 1 from aclexplode(p.proacl) where grantee=0) public_execute
         from pg_proc p join pg_roles r on r.oid=p.proowner where p.oid=$1::regprocedure`,
        [signature],
      )
    ).rows[0];
    expect(catalog).toEqual({
      prosecdef: true,
      provolatile: "s",
      proconfig: ['search_path=""'],
      proleakproof: false,
      rolname: reader,
      public_execute: false,
    });
    const table = (
      await admin.query(
        "select relrowsecurity from pg_class where oid='private.media_storage_seals'::regclass",
      )
    ).rows[0];
    expect(table.relrowsecurity).toBe(true);
    for (const role of ["anon", "authenticated", "service_role"]) {
      const acl = (
        await admin.query(
          `select has_schema_privilege($1,'media_containment','USAGE') schema_usage,
          has_function_privilege($1,$2,'EXECUTE') execute,
          has_table_privilege($1,'private.media_storage_seals','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') table_access`,
          [role, signature],
        )
      ).rows[0];
      expect(acl).toEqual({ schema_usage: false, execute: false, table_access: false });
    }
    await rollback(async (db) => {
      for (const role of ["anon", "authenticated", "service_role"]) {
        await db.query(`set local role ${role}`);
        for (const sql of [
          "select * from private.media_storage_seals",
          "insert into private.media_storage_seals default values",
          "update private.media_storage_seals set operation_id=null",
          "delete from private.media_storage_seals",
          "truncate private.media_storage_seals",
          `select ${fn}('media','guess')`,
        ])
          await denied(db, sql, []);
        await db.query("reset role");
      }
      await db.query(`set local role ${reader}`);
      await denied(db, "select authorized_actor from private.media_storage_seals", []);
      await denied(db, "select original_filename from public.media_assets", []);
      await denied(db, "insert into private.media_storage_seals default values", []);
      await denied(db, "select * from storage.objects", []);
    });
  });

  it("enforces the cohort, one seal per Survey and append-only including TRUNCATE", async () => {
    await rollback(async (db) => {
      await fixture(db);
      for (const survey of [S0, randomUUID()])
        await rejected(
          db,
          `insert into private.media_storage_seals(survey_id,operation_id,authorized_actor,audit_reference) values($1,$2,$3,$4)`,
          [survey, randomUUID(), randomUUID(), randomUUID()],
          "23514",
        );
      await seal(db);
      await seal(db, S2);
      await rejected(
        db,
        `insert into private.media_storage_seals select * from private.media_storage_seals where survey_id=$1`,
        [S1],
        "23505",
      );
      for (const sql of [
        "update private.media_storage_seals set operation_id=operation_id",
        "delete from private.media_storage_seals",
        "truncate private.media_storage_seals",
      ])
        await denied(db, sql, []);
      expect(
        (await db.query("select count(*)::int n from private.media_storage_seals")).rows[0].n,
      ).toBe(2);
    });
  });

  it("classifies both cohorts' registered/unregistered originals and derivatives across v1/seal/v2", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      for (const registered of [false, true]) {
        if (registered)
          for (const item of f.items) {
            await register(db, item);
            await register(db, item, true);
          }
        for (const item of f.items) {
          for (const key of [item.original, item.derivative])
            expect(await classify(db, key)).toBe(true);
        }
        if (!registered) {
          await seal(db, S1);
          await seal(db, S2);
          for (const item of f.items.slice(0, 2))
            for (const key of [item.original, item.derivative])
              expect(await classify(db, key)).toBe(false);
          await trusted(db, "delete from private.media_storage_seals");
        }
      }
      await seal(db, S1);
      await seal(db, S2);
      for (const [i, item] of f.items.entries())
        for (const key of [item.original, item.derivative])
          expect(await classify(db, key)).toBe(i >= 2);
      // Independent v2 detection without any marker; all fixture changes rollback.
      await trusted(db, "delete from private.media_storage_seals");
      await trusted(
        db,
        "update public.surveys set authz_version=2,program_id=$1 where id=any($2::uuid[])",
        [f.program, [S1, S2]],
      );
      for (const [i, item] of f.items.entries())
        for (const key of [item.original, item.derivative])
          expect(await classify(db, key)).toBe(i >= 2);
      // Registry absence cannot bypass either protected state.
      await trusted(db, "delete from private.protected_media_object_keys");
      for (const item of f.items.slice(0, 2))
        for (const key of [item.original, item.derivative])
          expect(await classify(db, key)).toBe(false);
    });
  });

  it("keeps every registered old key and resolves the current Observation→Survey", async () => {
    await rollback(async (db) => {
      const f = await fixture(db),
        item = f.items[0];
      await register(db, item);
      await register(db, item, true);
      await trusted(
        db,
        "update public.media_assets set storage_path=storage_path||'.new' where id=$1",
        [item.media],
      );
      await trusted(
        db,
        "update public.media_derivatives set storage_path=storage_path||'.new' where media_asset_id=$1",
        [item.media],
      );
      await seal(db);
      for (const key of [
        item.original,
        item.derivative,
        `${item.original}.new`,
        `${item.derivative}.new`,
      ])
        expect(await classify(db, key)).toBe(false);
      await trusted(db, "update public.observations set survey_id=$1 where id=$2", [
        S0,
        item.observation,
      ]);
      for (const key of [
        item.original,
        item.derivative,
        `${item.original}.new`,
        `${item.derivative}.new`,
      ])
        expect(await classify(db, key)).toBe(true);
      await trusted(db, "update public.observations set survey_id=$1 where id=$2", [
        S1,
        item.observation,
      ]);
      expect(await classify(db, item.original)).toBe(false);
    });
  });

  it("denies original/derivative collisions and registry/live multiple attribution even in v1", async () => {
    await rollback(async (db) => {
      const f = await fixture(db),
        [a, b] = f.items;
      await register(db, a);
      await trusted(
        db,
        "update public.media_assets set storage_path=storage_path||'.new' where id=$1",
        [a.media],
      );
      await trusted(db, "update public.media_assets set storage_path=$1 where id=$2", [
        a.original,
        b.media,
      ]);
      expect(await classify(db, a.original)).toBe(false);
      // Same-media original/derivative is also a logical collision.
      await trusted(
        db,
        "update public.media_derivatives set storage_path=$1 where media_asset_id=$2",
        [`${a.original}.new`, a.media],
      );
      expect(await classify(db, `${a.original}.new`)).toBe(false);
    });
  });

  it("denies dangling registry/object/derivative/Media/Observation/Survey and inconsistent metadata", async () => {
    for (const fault of [
      "object",
      "media",
      "observation",
      "survey",
      "derivative",
      "shape",
      "bucket",
      "owner",
    ]) {
      await rollback(async (db) => {
        const f = await fixture(db),
          item = f.items[0];
        const object = await register(db, item, true);
        const statements: Record<string, [string, unknown[]]> = {
          object: ["delete from private.protected_media_objects where id=$1", [object]],
          media: ["delete from public.media_assets where id=$1", [item.media]],
          observation: ["delete from public.observations where id=$1", [item.observation]],
          survey: ["delete from public.surveys where id=$1", [S1]],
          derivative: [
            "delete from public.media_derivatives where media_asset_id=$1",
            [item.media],
          ],
          shape: [
            "update private.protected_media_objects set derivative_kind='thumbnail' where id=$1",
            [object],
          ],
          bucket: [
            "update private.protected_media_object_keys set storage_bucket='other' where protected_media_object_id=$1",
            [object],
          ],
          owner: [
            "update public.media_assets set owner_id=$1 where id=$2",
            [randomUUID(), item.media],
          ],
        };
        await trusted(db, ...statements[fault]);
        // A key registered in another bucket is absent in media; the live
        // derivative still belongs to healthy v1. All other faults deny.
        expect(await classify(db, item.derivative)).toBe(fault === "bucket");
        if (fault === "media") expect(await classify(db, item.original)).toBe(true); // now genuinely unknown
      });
    }
  });

  it("delegates unknown exact keys, rejects malformed input and leaves other buckets alone", async () => {
    await rollback(async (db) => {
      const f = await fixture(db),
        item = f.items[0];
      await seal(db);
      const unknown = `${f.owner}/unknown`;
      expect(await classify(db, unknown)).toBe(true);
      for (const key of [
        null,
        "",
        "root.jpg",
        f.owner,
        `${f.owner}/`,
        `${f.owner}/${"x".repeat(1024)}`,
      ])
        expect(await classify(db, key)).toBe(false);
      for (const bucket of [null, "", "x".repeat(1025)])
        expect(await classify(db, unknown, bucket)).toBe(false);
      for (const bucket of ["source-documents", "other", "MEDIA"])
        expect(await classify(db, item.original, bucket)).toBe(true);
      expect(await classify(db, item.original)).toBe(false);
      for (const key of [
        item.original.replace("%2F", "/"),
        item.original.replace("原本", "原本 "),
        `${item.original} `,
        item.original.replace(".jpg", ".JPG"),
      ])
        expect(await classify(db, key)).toBe(true);
      await subject(db, null);
      expect(await classify(db, unknown)).toBe(false);
      await db.query("select set_config('request.jwt.claims','{\"sub\":\"bad\"}',true)");
      for (const key of [item.original, unknown])
        await rejected(db, `select ${fn}('media',$1)`, [key], "22P02");
    });
  });

  it("temporarily grants the future SQL caller only USAGE/EXECUTE, with no cross-owner lookup/oracle", async () => {
    await rollback(async (db) => {
      const f = await fixture(db),
        item = f.items[0];
      await seal(db);
      await db.query("grant usage on schema media_containment to authenticated");
      await db.query(`grant execute on function ${signature} to authenticated`);
      // Evaluate through real RLS as the future SQL caller, on a disposable
      // probe relation only. No Storage policy is introduced, even in tests.
      await db.query(`create schema m5_policy_probe;
        create table m5_policy_probe.objects(bucket text, key text);
        alter table m5_policy_probe.objects enable row level security;
        grant usage on schema m5_policy_probe to authenticated;
        grant select on m5_policy_probe.objects to authenticated;
        create policy classifier_probe on m5_policy_probe.objects
          for select to authenticated using (${fn}(bucket,key))`);
      await db.query("insert into m5_policy_probe.objects values('media',$1),('media',$2)", [
        item.original,
        f.items[2].original,
      ]);
      await db.query("set local role authenticated");
      expect(await classify(db, item.original)).toBe(false);
      expect(await classify(db, f.items[2].original)).toBe(true);
      expect((await db.query("select key from m5_policy_probe.objects")).rows).toEqual([
        { key: f.items[2].original },
      ]);
      for (const sql of [
        "select * from private.protected_media_object_keys",
        "select * from private.media_storage_seals",
      ])
        await denied(db, sql, []);
      await subject(db, randomUUID());
      // Force a lookup failure: other-owner calls MUST still return before any
      // private/live query. This tests lookup independence, not timing by sleep.
      await db.query("reset role");
      await db.query(`revoke select (survey_id) on private.media_storage_seals from ${reader}`);
      await db.query("set local role authenticated");
      for (const key of [item.original, f.items[2].original, `${f.owner}/absent`])
        expect(await classify(db, key)).toBe(false);
      const rows = (
        await db.query(`select k from unnest($1::text[]) k where ${fn}('media',k)`, [
          [item.original, f.items[2].original, `${f.owner}/absent`],
        ])
      ).rows;
      expect(rows).toEqual([]);
      await subject(db, f.owner);
      await denied(db, `select ${fn}('media',$1)`, [item.original]); // no fallback on DB faults
    });
    expect(
      (
        await admin.query(
          "select has_schema_privilege('authenticated','media_containment','USAGE') u, has_function_privilege('authenticated',$1,'EXECUTE') e",
          [signature],
        )
      ).rows[0],
    ).toEqual({ u: false, e: false });
  });

  it("matches auth.uid() verified-request claim precedence without Auth schema privileges", async () => {
    await rollback(async (db) => {
      const f = await fixture(db),
        other = randomUUID();
      await db.query("grant usage on schema media_containment to authenticated");
      await db.query(`grant execute on function ${signature} to authenticated`);
      await db.query("set local role authenticated");
      for (const [legacy, json] of [
        ["", { sub: f.owner }],
        ["", { sub: other }],
        [f.owner, { sub: other }],
        [other, { sub: f.owner }],
        ["", {}],
      ] as const) {
        await db.query(
          "select set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claims',$2,true)",
          [legacy, JSON.stringify(json)],
        );
        const expected = (await db.query("select auth.uid() id")).rows[0].id === f.owner;
        expect(await classify(db, f.items[2].original)).toBe(expected);
        expect(await classify(db, `${f.owner}/unknown`)).toBe(expected);
      }
    });
  });

  it("is read-only under hostile search_path, including Registry and scientific provenance", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      for (const item of f.items) await register(db, item);
      await seal(db);
      const before = await dataSnapshot(db);
      // Invalidate PL/pgSQL's prior compilation before the hostile first call.
      // Empty search_path alone does not exclude pg_temp *types*. A hostile
      // domain CHECK could otherwise execute its own callback as the definer.
      const source = (await db.query("select pg_get_functiondef($1::regprocedure) d", [signature]))
        .rows[0].d;
      await db.query(
        "create schema m5_shadow; create table m5_shadow.media_storage_seals(survey_id uuid); create domain pg_temp.uuid as text check(false); set local search_path=m5_shadow,public",
      );
      await db.query(source);
      // Create these after replacement so pg_get_functiondef's header text
      // names retain their original type OIDs. Body casts must still avoid them.
      await db.query(
        "create domain pg_temp.text as pg_catalog.text check(false); create domain pg_temp.jsonb as pg_catalog.jsonb check(false)",
      );
      for (const [i, item] of f.items.entries())
        expect(await classify(db, item.original)).toBe(i !== 0);
      expect(await dataSnapshot(db)).toEqual(before);
      expect(source).not.toMatch(/\b(from|join)\s+storage\./i);
    });
  });

  it("reapplies the migration with an empty seal and no Storage policy/catalog/data change", async () => {
    await rollback(async (db) => {
      const policies = async () =>
        (
          await db.query(
            "select * from pg_policies where schemaname='storage' order by tablename,policyname",
          )
        ).rows;
      const beforePolicies = await policies(),
        beforeData = await dataSnapshot(db);
      await db.query(
        "drop schema media_containment cascade; drop table private.media_storage_seals",
      );
      for (const table of [
        "private.protected_media_object_keys",
        "private.protected_media_objects",
        "public.media_assets",
        "public.media_derivatives",
        "public.observations",
        "public.surveys",
      ])
        await db.query(`drop policy media_storage_classifier_read on ${table}`);
      const sql = await readFile(
        path.resolve(
          import.meta.dirname,
          "../../supabase/migrations/0040_media_storage_classification_foundation.sql",
        ),
        "utf8",
      );
      await db.query(sql.replace(/^begin;$/m, "").replace(/^commit;$/m, ""));
      expect(await policies()).toEqual(beforePolicies);
      expect(await dataSnapshot(db)).toEqual(beforeData);
      expect(
        beforePolicies
          .filter((p) => p.policyname.startsWith("private_buckets_"))
          .map((p) => p.policyname),
      ).toEqual([
        "private_buckets_insert_own_folder",
        "private_buckets_select_own_folder",
        "private_buckets_update_own_folder",
      ]);
    });
  });
});
