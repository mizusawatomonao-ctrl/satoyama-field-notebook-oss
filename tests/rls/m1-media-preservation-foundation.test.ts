import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "./db";

const tables = [
  "media_creator_attributions",
  "protected_media_objects",
  "protected_media_object_keys",
  "cutover_readiness_artifacts",
  "legacy_survey_cutover_completions",
] as const;
const helpers = [
  "reject_preservation_mutation",
  "validate_media_creator_attribution",
  "validate_protected_media_object_key",
] as const;
const digest = "ab".repeat(32);

// All preservation facts and their synthetic parents live in rolled-back
// transactions. No RESTRICT evidence survives into deleteTestUsers teardown.
async function rollback(run: (db: PoolClient) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}

async function rejected(db: PoolClient, sql: string, params: unknown[], code: string) {
  await db.query("savepoint rejected_statement");
  try {
    await expect(db.query(sql, params)).rejects.toMatchObject({ code });
  } finally {
    await db.query("rollback to savepoint rejected_statement");
  }
}

async function fixture(db: PoolClient) {
  const owner = randomUUID();
  await db.query(
    `insert into auth.users (id,email,email_confirmed_at,is_anonymous,
       raw_user_meta_data,raw_app_meta_data,aud,role)
     values ($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
    [owner, `m1-${owner}@rls-test.local`],
  );
  await db.query(`select set_config('request.jwt.claims',$1,true)`, [
    JSON.stringify({ sub: owner, role: "authenticated", is_anonymous: false }),
  ]);
  const participant = (
    await db.query(`select id from public.participants where legacy_profile_id=$1`, [owner])
  ).rows[0].id as string;
  const otherParticipant = (
    await db.query(`insert into public.participants (origin_kind,current_kind)
      values ('account','account') returning id`)
  ).rows[0].id as string;
  const site = (
    await db.query(`insert into public.sites (name) values ('M1 synthetic') returning id`)
  ).rows[0].id as string;
  const surveys: string[] = [];
  for (let i = 0; i < 2; i++) {
    surveys.push(
      (await db.query(`insert into public.surveys (site_id) values ($1) returning id`, [site]))
        .rows[0].id,
    );
  }
  const observation = (
    await db.query(`insert into public.observations (survey_id) values ($1) returning id`, [
      surveys[0],
    ])
  ).rows[0].id as string;
  const originalPath = `${owner}/observations/${observation}/${randomUUID()}.jpg`;
  const media = (
    await db.query(
      `insert into public.media_assets
       (observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes)
       values ($1,$2,'image',$3,'image/jpeg',100) returning id`,
      [observation, randomUUID(), originalPath],
    )
  ).rows[0].id as string;
  const derivativePath = `${owner}/observations/${observation}/derived/${media}/v1/preview.webp`;
  await db.query(
    `insert into public.media_derivatives
     (media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
     values ($1,'preview',1,$2,'image/webp',10,10,50)`,
    [media, derivativePath],
  );
  const programs: string[] = [];
  for (let i = 0; i < 2; i++) {
    programs.push(
      (
        await db.query(
          `insert into public.programs (name,created_by_participant_id)
          values ('M1 synthetic',$1) returning id`,
          [participant],
        )
      ).rows[0].id,
    );
  }
  return {
    owner,
    participant,
    otherParticipant,
    surveys,
    observation,
    media,
    originalPath,
    derivativePath,
    programs,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function attribution(db: PoolClient, f: Fixture, patch: Record<string, unknown> = {}) {
  return db.query(
    `insert into private.media_creator_attributions
    (media_asset_id,participant_id,source_kind,source_legacy_owner_id)
    values ($1,$2,$3,$4)`,
    [
      patch.media ?? f.media,
      patch.participant ?? f.participant,
      patch.sourceKind ?? "legacy_owner_mapping",
      patch.owner ?? f.owner,
    ],
  );
}
async function objects(db: PoolClient, f: Fixture) {
  const original = (
    await db.query(
      `insert into private.protected_media_objects
    (media_asset_id,object_class) values ($1,'original') returning id`,
      [f.media],
    )
  ).rows[0].id as string;
  const derivative = (
    await db.query(
      `insert into private.protected_media_objects
    (media_asset_id,object_class,derivative_kind,profile_version)
    values ($1,'derivative','preview',1) returning id`,
      [f.media],
    )
  ).rows[0].id as string;
  return { original, derivative };
}
async function readiness(db: PoolClient, f: Fixture, index = 0) {
  return (
    await db.query(
      `insert into private.cutover_readiness_artifacts
    (survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
    values ($1,$2,1,1,$3,clock_timestamp()) returning id`,
      [f.surveys[index], f.programs[0], digest],
    )
  ).rows[0].id as string;
}
function completionSql() {
  return `insert into private.legacy_survey_cutover_completions
    (survey_id,operation_id,correlation_id,readiness_id,program_id,manifest_digest_sha256,
     actor_participant_id,recorded_creator_participant_id,creator_membership_generation,
     cutover_at,from_authz_version,to_authz_version,legacy_started_at,legacy_ended_at,
     legacy_field_ended_at,legacy_field_end_version,actual_field_finish_known)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp(),$10,$11,
     '2020-01-01Z','2020-01-02Z',$12,$13,$14)`;
}
function completionParams(f: Fixture, ready: string, index = 0): unknown[] {
  return [
    f.surveys[index],
    randomUUID(),
    randomUUID(),
    ready,
    f.programs[0],
    digest,
    f.participant,
    f.participant,
    1,
    1,
    2,
    null,
    0,
    false,
  ];
}

afterAll(closeDb);

describe("M1 closed private preservation foundation", () => {
  it("has five empty postgres-owned RLS tables with no client policies or privileges", async () => {
    const catalog = await admin.query(
      `select c.relname,c.relrowsecurity,r.rolname,
      (select count(*)::int from pg_policy p where p.polrelid=c.oid
        and p.polroles && array['anon'::regrole::oid,'authenticated'::regrole::oid,0::oid]) as policies,
      exists (select 1 from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
        where a.grantee=0 or a.grantee in (select oid from pg_roles
          where rolname in ('anon','authenticated'))) as client_acl
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      join pg_roles r on r.oid=c.relowner
      where n.nspname='private' and c.relname=any($1::text[]) order by c.relname`,
      [tables],
    );
    expect(catalog.rows).toHaveLength(5);
    for (const row of catalog.rows) {
      expect(row).toMatchObject({
        relrowsecurity: true,
        rolname: "postgres",
        policies: 0,
        client_acl: false,
      });
      expect(
        (await admin.query(`select count(*)::int as count from private.${row.relname}`)).rows[0]
          .count,
      ).toBe(0);
      for (const role of ["anon", "authenticated"]) {
        expect(
          (
            await admin.query(
              `select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as allowed`,
              [role, `private.${row.relname}`],
            )
          ).rows[0].allowed,
        ).toBe(false);
      }
    }
    const constraints = (
      await admin.query(
        `select c.conrelid::regclass::text as relation,
      c.conname,c.contype,c.confdeltype,pg_get_constraintdef(c.oid) as definition
      from pg_constraint c where c.conrelid=any($1::regclass[])`,
        [tables.map((t) => `private.${t}`)],
      )
    ).rows;
    for (const table of tables)
      expect(
        constraints.filter((c) => c.relation === `private.${table}` && c.contype === "p"),
      ).toHaveLength(1);
    const fks = constraints.filter((c) => c.contype === "f");
    // R3-U1 adds one native-intent FK; the original twelve legacy/preservation
    // references retain their exact restrictive boundary.
    const native = fks.filter(
      (c) => c.conname === "media_creator_attributions_source_reservation_id_fkey",
    );
    expect(native).toHaveLength(1);
    expect(native[0].definition).toContain("private.media_upload_reservations");
    expect(fks.filter((c) => !native.includes(c))).toHaveLength(12);
    expect(fks.every((c) => c.confdeltype === "r")).toBe(true);
    expect(fks.every((c) => !/auth\.|profiles|bindings/.test(c.definition))).toBe(true);
    for (const name of [
      "protected_media_objects_shape",
      "protected_media_objects_derivative_fk",
      "protected_media_objects_derivative_key",
      "protected_media_object_keys_exact_key",
      "cutover_readiness_artifacts_revision_key",
      "cutover_readiness_artifacts_completion_key",
      "legacy_survey_cutover_completions_readiness_fk",
      "legacy_survey_cutover_completions_lifecycle_shape",
      "legacy_survey_cutover_completions_operation_id_key",
      "legacy_survey_cutover_completions_readiness_id_key",
    ])
      expect(constraints.some((c) => c.conname === name)).toBe(true);
    const columns = (
      await admin.query(
        `select table_name,column_name from information_schema.columns
      where table_schema='private' and table_name=any($1::text[])`,
        [tables],
      )
    ).rows;
    expect(
      columns.some((c) =>
        ["current", "active", "stale", "consumed", "state", "binding_id"].includes(c.column_name),
      ),
    ).toBe(false);
    expect(
      columns.some(
        (c) => c.table_name === "protected_media_objects" && c.column_name === "survey_id",
      ),
    ).toBe(false);
  });

  it("closes invoker helper EXECUTE and attaches immutable guards to every table", async () => {
    const functions = (
      await admin.query(
        `select p.proname,p.prosecdef,p.proconfig,r.rolname,
      exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where a.grantee=0 or a.grantee in(select oid from pg_roles where rolname in('anon','authenticated'))) as client_acl
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_roles r on r.oid=p.proowner
      where n.nspname='private' and p.proname=any($1::text[])`,
        [helpers],
      )
    ).rows;
    expect(functions).toHaveLength(3);
    for (const fn of functions)
      expect(fn).toMatchObject({
        prosecdef: false,
        proconfig: ['search_path=""'],
        rolname: "postgres",
        client_acl: false,
      });
    const triggers = (
      await admin.query(
        `select c.relname,t.tgtype,p.proname from pg_trigger t
      join pg_class c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid
      where c.oid=any($1::regclass[]) and not t.tgisinternal`,
        [tables.map((t) => `private.${t}`)],
      )
    ).rows;
    for (const table of tables)
      expect(triggers).toContainEqual({
        relname: table,
        tgtype: 27,
        proname: "reject_preservation_mutation",
      });
    expect(triggers).toHaveLength(7);
  });

  it("denies SELECT/INSERT/UPDATE/DELETE and helper calls to anon and authenticated", async () => {
    await rollback(async (db) => {
      for (const role of ["anon", "authenticated"]) {
        await db.query(`set local role ${role}`);
        for (const table of tables) {
          for (const sql of [
            `select * from private.${table}`,
            `insert into private.${table} default values`,
            `update private.${table} set ${table === "media_creator_attributions" ? "media_asset_id" : table === "legacy_survey_cutover_completions" ? "survey_id" : "id"}=null`,
            `delete from private.${table}`,
          ])
            await rejected(db, sql, [], "42501");
        }
        for (const fn of helpers) await rejected(db, `select private.${fn}()`, [], "42501");
        await db.query("reset role");
      }
    });
  });

  it("validates the media owner, canonical legacy mapping and retained owner snapshot", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      const sql = `insert into private.media_creator_attributions
        (media_asset_id,participant_id,source_kind,source_legacy_owner_id) values ($1,$2,$3,$4)`;
      for (const params of [
        [f.media, f.participant, "legacy_owner_mapping", randomUUID()],
        [f.media, f.otherParticipant, "legacy_owner_mapping", f.owner],
        [randomUUID(), f.participant, "legacy_owner_mapping", f.owner],
        [f.media, f.participant, "invented", f.owner],
      ])
        await rejected(db, sql, params, "23514");
      await attribution(db, f);
      await rejected(db, sql, [f.media, f.participant, "legacy_owner_mapping", f.owner], "23505");
      expect(
        (
          await db.query(
            `select source_legacy_owner_id from private.media_creator_attributions
        where media_asset_id=$1`,
            [f.media],
          )
        ).rows[0].source_legacy_owner_id,
      ).toBe(f.owner);
    });
  });

  it("enforces logical original uniqueness, derivative identity/version and object shape", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      await objects(db, f);
      const sql = `insert into private.protected_media_objects
        (media_asset_id,object_class,derivative_kind,profile_version) values ($1,$2,$3,$4)`;
      for (const params of [
        [f.media, "original", null, null],
        [f.media, "derivative", "preview", 1],
      ])
        await rejected(db, sql, params, "23505");
      await rejected(db, sql, [f.media, "derivative", "thumbnail", 1], "23503");
      await rejected(db, sql, [f.media, "derivative", "preview", 2], "23503");
      for (const params of [
        [f.media, "invalid", null, null],
        [f.media, "original", "preview", 1],
        [f.media, "derivative", null, 1],
        [f.media, "derivative", "preview", null],
        [f.media, "derivative", "preview", 0],
      ])
        await rejected(db, sql, params, "23514");
    });
  });

  it("matches exact original and derivative keys using the parent's evidenced bucket", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      const o = await objects(db, f);
      const sql = `insert into private.protected_media_object_keys
        (protected_media_object_id,storage_bucket,storage_path) values ($1,$2,$3)`;
      for (const [id, key] of [
        [o.original, f.originalPath],
        [o.derivative, f.derivativePath],
      ]) {
        await rejected(db, sql, [id, "other-bucket", key], "23514");
        await rejected(db, sql, [id, "media", `${key}.wrong`], "23514");
        await db.query(sql, [id, "media", key]);
        await rejected(db, sql, [id, "media", key], "23505");
      }
      await rejected(db, sql, [o.original, "media", f.derivativePath], "23514");
      await rejected(db, sql, [o.derivative, "media", f.originalPath], "23514");
      await rejected(db, sql, [randomUUID(), "media", f.originalPath], "23503");
      // Catalog registration succeeds without any Storage object/binary present.
      expect(
        (
          await db.query(
            `select count(*)::int as count from storage.objects
        where bucket_id='media' and name=any($1::text[])`,
            [[f.originalPath, f.derivativePath]],
          )
        ).rows[0].count,
      ).toBe(0);
    });
  });

  it("requires positive immutable revisions/formats and canonical SHA-256 digests", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      const sql = `insert into private.cutover_readiness_artifacts
        (survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
        values ($1,$2,$3,$4,$5,now())`;
      for (const params of [
        [f.surveys[0], f.programs[0], 0, 1, digest],
        [f.surveys[0], f.programs[0], 1, 0, digest],
        ...["", "a".repeat(63), "g".repeat(64), digest.toUpperCase()].map((d) => [
          f.surveys[0],
          f.programs[0],
          1,
          1,
          d,
        ]),
      ])
        await rejected(db, sql, params, "23514");
      await readiness(db, f);
      await rejected(db, sql, [f.surveys[0], f.programs[0], 1, 1, digest], "23505");
      await db.query(sql, [f.surveys[0], f.programs[0], 2, 1, digest]);
    });
  });

  it("binds successful completions to one Survey, operation and exact readiness identity", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      const ready = await readiness(db, f);
      const params = completionParams(f, ready);
      for (const [index, value] of [
        [0, f.surveys[1]],
        [4, f.programs[1]],
        [5, "cd".repeat(32)],
        [3, randomUUID()],
      ] as const) {
        const invalid = [...params];
        invalid[index] = value;
        await rejected(db, completionSql(), invalid, "23503");
      }
      for (const [index, value] of [
        [8, 2],
        [9, 2],
        [10, 1],
        [12, -1],
        [13, true],
        [11, "2020-01-02Z"],
      ] as const) {
        const invalid = [...params];
        invalid[index] = value;
        await rejected(db, completionSql(), invalid, "23514");
      }
      await db.query(completionSql(), params);
      const result = (
        await db.query(
          `select legacy_started_at::text,legacy_ended_at::text,
        legacy_field_ended_at,legacy_field_end_version,actual_field_finish_known
        from private.legacy_survey_cutover_completions where survey_id=$1`,
          [f.surveys[0]],
        )
      ).rows[0];
      expect(result).toMatchObject({
        legacy_field_ended_at: null,
        legacy_field_end_version: "0",
        actual_field_finish_known: false,
      });
      expect(result.legacy_started_at).toContain("2020-01-01");
      expect(result.legacy_ended_at).toContain("2020-01-02");
      await rejected(db, completionSql(), completionParams(f, ready), "23505");
      const secondReady = await readiness(db, f, 1);
      const second = completionParams(f, secondReady, 1);
      second[1] = params[1];
      await rejected(db, completionSql(), second, "23505");
      // A second revision cannot produce a second successful receipt for a Survey.
      const revision2 = (
        await db.query(
          `insert into private.cutover_readiness_artifacts
        (survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
        values ($1,$2,2,1,$3,now()) returning id`,
          [f.surveys[0], f.programs[0], digest],
        )
      ).rows[0].id;
      await rejected(db, completionSql(), completionParams(f, revision2), "23505");
    });
  });

  it("rejects trusted UPDATE/DELETE on every preservation table and RESTRICTs parent deletion", async () => {
    await rollback(async (db) => {
      const f = await fixture(db);
      await attribution(db, f);
      const o = await objects(db, f);
      await db.query(
        `insert into private.protected_media_object_keys
        (protected_media_object_id,storage_bucket,storage_path) values ($1,'media',$2)`,
        [o.original, f.originalPath],
      );
      const ready = await readiness(db, f);
      await db.query(completionSql(), completionParams(f, ready));
      for (const table of tables) {
        const key =
          table === "media_creator_attributions"
            ? "media_asset_id"
            : table === "legacy_survey_cutover_completions"
              ? "survey_id"
              : "id";
        await rejected(db, `update private.${table} set ${key}=${key}`, [], "42501");
        await rejected(db, `delete from private.${table}`, [], "42501");
      }
      await rejected(
        db,
        `delete from public.media_derivatives where media_asset_id=$1`,
        [f.media],
        "23503",
      );
      await rejected(db, `delete from public.media_assets where id=$1`, [f.media], "23503");
      await rejected(db, `delete from public.programs where id=$1`, [f.programs[0]], "23503");
    });
  });

  it("reapplying only 0032 leaves all public/Storage definitions, grants and data unchanged", async () => {
    await rollback(async (db) => {
      const snapshot = async () =>
        (
          await db.query(`select
        (select jsonb_agg(row_to_json(x) order by x.oid) from
          (select p.oid,pg_get_functiondef(p.oid) as definition,p.proacl,p.proowner from pg_proc p
            join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','storage') and p.prokind='f') x) as functions,
        (select jsonb_agg(row_to_json(x) order by x.oid) from
          (select p.* from pg_policy p join pg_class c on c.oid=p.polrelid
            join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','storage')) x) as policies,
        (select jsonb_agg(row_to_json(x) order by x.oid) from
          (select c.oid,c.relacl,c.relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace
            where n.nspname in ('public','storage') and c.relkind='r') x) as tables,
        (select jsonb_agg(to_jsonb(s) order by id) from public.surveys s) as surveys,
        (select jsonb_agg(to_jsonb(m) order by survey_id,participant_id) from public.session_memberships m) as memberships,
        (select jsonb_agg(to_jsonb(m) order by id) from public.media_assets m) as media,
        (select jsonb_agg(to_jsonb(o) order by id) from public.observations o) as observations,
        (select jsonb_agg(to_jsonb(m) order by media_asset_id,kind,profile_version) from public.media_derivatives m) as derivatives,
        (select jsonb_agg(to_jsonb(m) order by id) from public.media_metadata_extractions m) as extractions,
        (select jsonb_agg(to_jsonb(e) order by id) from public.observation_survey_change_events e) as corrections,
        (select jsonb_agg(to_jsonb(b) order by id) from storage.buckets b) as buckets`)
        ).rows[0];
      // M4's audit FK/immutability triggers depend on M1. Remove that dependent
      // private table only inside this rollback transaction when rewinding to
      // pre-0032; retain every existing public/Storage snapshot assertion.
      // U2 receipts reference protected originals/keys; remove only inside this rewind.
      await db.query("drop table private.media_upload_receipts");
      await db.query("drop table private.media_original_release_events");
      // M5-I1 reuses the same immutable guard; rewind only in this rollback.
      await db.query("drop table private.media_storage_seals");
      for (const table of [...tables].reverse()) await db.query(`drop table private.${table}`);
      for (const fn of helpers) await db.query(`drop function private.${fn}()`);
      const baseline = await snapshot();
      const migration = await readFile(
        path.resolve(
          import.meta.dirname,
          "../../supabase/migrations/0032_media_cutover_preservation_foundation.sql",
        ),
        "utf8",
      );
      await db.query(migration.replace(/^begin;$/m, "").replace(/^commit;$/m, ""));
      expect(await snapshot()).toEqual(baseline);
      for (const table of tables)
        expect(
          (await db.query(`select count(*)::int as count from private.${table}`)).rows[0].count,
        ).toBe(0);
      expect(
        (
          await db.query(
            `select pg_get_functiondef('public.upgrade_survey_authorization(uuid,uuid,text,uuid)'::regprocedure) as definition`,
          )
        ).rows[0].definition,
      ).toContain("cutover_media_requires_pr6");
    });
  });
});
