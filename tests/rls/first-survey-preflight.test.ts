import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "./db";
import { DATABASE_URL } from "./config";

const signature =
  "private.inspect_m6_approval_actor_target(uuid,uuid,uuid,bigint,uuid,uuid,timestamptz,uuid,uuid,uuid,timestamptz,bigint)";
const testDatabase = new URL(DATABASE_URL);
if (
  !/^(127\.0\.0\.1|localhost)$/.test(testDatabase.hostname) ||
  !testDatabase.pathname.endsWith("_test")
)
  throw new Error("first Survey tests require a disposable loopback _test database");
afterAll(closeDb);

async function fixture(db: PoolClient) {
  const owner = randomUUID();
  const viewer = randomUUID();
  for (const id of [owner, viewer])
    await db.query(
      `insert into auth.users(id,email,email_confirmed_at,is_anonymous,
      raw_user_meta_data,raw_app_meta_data,aud,role)
      values($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
      [id, `first-survey-${id}@test.local`],
    );
  await db.query("select set_config('request.jwt.claims',$1,true)", [
    JSON.stringify({ sub: owner, role: "authenticated", is_anonymous: false }),
  ]);
  const actor = (
    await db.query("select * from public.ensure_device_installation_context($1)", [randomUUID()])
  ).rows[0];
  const site = randomUUID(),
    survey = randomUUID(),
    historicalSurvey = randomUUID(),
    program = randomUUID();
  const observations = [randomUUID(), randomUUID(), randomUUID()];
  const media = Array.from({ length: 4 }, () => randomUUID());
  // Disposable test-administrator setup only. No genuine operator authentication
  // or successful cutover is simulated. Restore guards before every assertion.
  await db.query("set local session_replication_role='replica'");
  await db.query(
    "insert into public.sites(id,owner_id,name,authz_version,creator_participant_id) values($1,$2,'synthetic October 1',2,$3)",
    [site, owner, actor.participant_id],
  );
  await db.query(
    "insert into public.programs(id,name,created_by_participant_id) values($1,'synthetic target',$2)",
    [program, actor.participant_id],
  );
  await db.query(
    `insert into public.program_roles(program_id,participant_id,granted_by_participant_id,grant_reason)
    values($1,$2,$2,'synthetic fixture')`,
    [program, actor.participant_id],
  );
  await db.query(
    `insert into public.site_roles(site_id,participant_id,role,generation,granted_by_participant_id,grant_reason)
    values($1,$2,'steward',2,$2,'synthetic fixture')`,
    [site, actor.participant_id],
  );
  for (const id of [survey, historicalSurvey])
    await db.query(
      `insert into public.surveys(id,owner_id,site_id,creator_participant_id,started_at,ended_at,updated_at)
      values($1,$2,$3,$4,'2026-10-01T00:00:00Z','2026-10-01T01:00:00Z','2026-10-01T01:00:00.123456Z')`,
      [id, owner, site, actor.participant_id],
    );
  for (const [i, id] of observations.entries())
    await db.query(
      `insert into public.observations(id,owner_id,survey_id,creator_participant_id,observed_at,notes,archived_at)
      values($1,$2,$3,$4,'2026-10-01T00:10:00Z','synthetic retained note', $5)`,
      [id, owner, survey, actor.participant_id, i === 2 ? "2026-10-01T01:00:00Z" : null],
    );
  for (const [i, id] of media.entries()) {
    const bytes = Buffer.from(`synthetic-original-${i}`);
    await db.query(
      `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,
      storage_bucket,storage_path,mime_type,file_size_bytes,checksum_sha256,upload_status,uploaded_at)
      values($1,$2,$3,$4,'image','media',$5,'image/jpeg',$6,$7,'uploaded','2026-10-01T00:30:00Z')`,
      [
        id,
        owner,
        observations[i % 3],
        randomUUID(),
        `${owner}/合成 原本 e\u0301 %2F/${id}.jpg`,
        bytes.length,
        createHash("sha256").update(bytes).digest("hex"),
      ],
    );
  }
  await db.query(
    `insert into public.observation_survey_change_events
    (observation_id,owner_id,old_survey_id,new_survey_id,changed_by,reason,request_id)
    values($1,$2,$3,$4,$2,'synthetic historical correction',$5)`,
    [observations[0], owner, historicalSurvey, survey, randomUUID()],
  );
  await db.query(
    `insert into public.v1_archive_state_events
    (entity_kind,survey_id,observation_id,old_archived_at,new_archived_at,changed_by,reason,request_id)
    values('observation',$1,$2,null,'2026-10-01T01:00:00Z',$3,'synthetic archive',$4)`,
    [survey, observations[2], owner, randomUUID()],
  );
  await db.query("set local session_replication_role='origin'");
  return { owner, viewer, actor, site, survey, program, observations, media };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function rollback(run: (db: PoolClient, f: Fixture) => Promise<void>) {
  const url = new URL(DATABASE_URL);
  if (!/^(127\.0\.0\.1|localhost)$/.test(url.hostname) || !url.pathname.endsWith("_test"))
    throw new Error("first Survey fixture requires a disposable loopback _test database");
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await fixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
function args(f: Fixture): unknown[] {
  return [
    f.owner,
    f.actor.participant_id,
    f.actor.binding_id,
    f.actor.binding_epoch,
    f.actor.installation_id,
    f.actor.auth_context_id,
    "2099-01-01T00:00:00Z",
    f.survey,
    f.program,
    f.site,
    "2026-10-01T01:00:00.123456Z",
    2,
  ];
}
async function inspect(db: PoolClient, values: unknown[]) {
  return (
    await db.query(
      `select private.inspect_m6_approval_actor_target(${values.map((_, i) => `$${i + 1}`).join(",")}) ok`,
      values,
    )
  ).rows[0].ok;
}
async function denied(db: PoolClient, sql: string, values: unknown[] = []) {
  await db.query("savepoint denied");
  try {
    await expect(db.query(sql, values)).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.query("rollback to savepoint denied");
  }
}
async function snapshot(db: PoolClient) {
  const tables = [
    "public.surveys",
    "public.observations",
    "public.media_assets",
    "public.observation_survey_change_events",
    "public.v1_archive_state_events",
    "private.cutover_readiness_artifacts",
    "private.media_cutover_target_registrations",
    "private.media_storage_seals",
    "private.legacy_survey_cutover_completions",
  ];
  const result = [];
  for (const table of tables)
    result.push(
      (await db.query(`select to_jsonb(t) row from ${table} t order by to_jsonb(t)::text`)).rows,
    );
  return result;
}

describe("first October 1 Survey: D1 snapshot succeeds, operational cutover stays closed", () => {
  it("rejects both simultaneous cutover attempts; does not claim successful-operation deduplication", async () => {
    const operation = [randomUUID(), randomUUID(), "synthetic simultaneous request", randomUUID()];
    const attempts = await Promise.allSettled(
      [0, 1].map(() =>
        admin.query("select public.upgrade_survey_authorization($1,$2,$3,$4)", operation),
      ),
    );
    for (const attempt of attempts) {
      expect(attempt.status).toBe("rejected");
      if (attempt.status === "rejected") expect(attempt.reason).toMatchObject({ code: "42501" });
    }
  });
  it("checks the synthetic actor/target without changing any science, IDs, exact keys or histories", () =>
    rollback(async (db, f) => {
      const before = await snapshot(db);
      expect(f.observations).toHaveLength(3);
      expect(f.media).toHaveLength(4);
      expect(await inspect(db, args(f))).toBe(true);
      expect(await snapshot(db)).toEqual(before);
      const counts = (
        await db.query(
          "select (select count(*) from public.observations where survey_id=$1)::int observations,(select count(*) from public.media_assets where observation_id=any($2::uuid[]))::int media",
          [f.survey, f.observations],
        )
      ).rows[0];
      expect(counts).toEqual({ observations: 3, media: 4 });
    }));
  it("rejects a different owner/binding/epoch/context/target, stale microsecond, generation or expiry", () =>
    rollback(async (db, f) => {
      for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
        const values = args(f);
        values[index] =
          index === 3 || index === 11
            ? 999
            : index === 6
              ? "2000-01-01Z"
              : index === 10
                ? "2026-10-01T01:00:00.123455Z"
                : randomUUID();
        expect(await inspect(db, values), `argument ${index}`).toBe(false);
      }
    }));
  it("rechecks live Auth, binding, installation, Program and Site state on every call", () =>
    rollback(async (db, f) => {
      for (const [sql, values] of [
        ["update auth.users set deleted_at=now() where id=$1", [f.owner]],
        ["update public.participants set status='disabled' where id=$1", [f.actor.participant_id]],
        [
          "update public.participant_auth_bindings set revoked_at=now(),revoke_reason='synthetic revoke' where id=$1",
          [f.actor.binding_id],
        ],
        [
          "update public.device_installations set state='revoked',revoked_at=now() where auth_context_id=$1",
          [f.actor.auth_context_id],
        ],
        [
          "update public.programs set state='archived',archived_at=now(),archived_by_participant_id=$2,archive_reason='synthetic archive' where id=$1",
          [f.program, f.actor.participant_id],
        ],
        [
          "update public.program_roles set valid_from=now()-interval '2 days',valid_until=now()-interval '1 day' where program_id=$1",
          [f.program],
        ],
        ["update public.sites set archived_at=now() where id=$1", [f.site]],
        ["update public.site_roles set role='viewer' where site_id=$1", [f.site]],
      ] as [string, unknown[]][]) {
        await db.query("savepoint changed_state");
        // Test-only state perturbation. Re-enable before calling the diagnostic.
        await db.query("set local session_replication_role='replica'");
        await db.query(sql, values);
        await db.query("set local session_replication_role='origin'");
        expect(await inspect(db, args(f)), sql).toBe(false);
        await db.query("rollback to savepoint changed_state");
        expect(await inspect(db, args(f))).toBe(true);
      }
    }));
  it("does not turn a successful snapshot or forged GUC into approval, readiness, seal or cutover", () =>
    rollback(async (db, f) => {
      const before = await snapshot(db);
      expect(await inspect(db, args(f))).toBe(true);
      await db.query("select set_config('satoyama.authz_cutover','on',true)");
      await denied(
        db,
        "select public.upgrade_survey_authorization($1,$2,'synthetic request',null)",
        [f.survey, f.program],
      );
      await denied(db, "update public.surveys set authz_version=2,program_id=$2 where id=$1", [
        f.survey,
        f.program,
      ]);
      await denied(
        db,
        "insert into private.media_cutover_target_registrations select * from private.media_cutover_target_registrations where false",
      );
      expect(await snapshot(db)).toEqual(before);
    }));
  it("keeps diagnostic and ledger/readiness DML closed to anon, authenticated and service_role", () =>
    rollback(async (db) => {
      for (const role of ["anon", "authenticated", "service_role"]) {
        expect(
          (await db.query("select has_function_privilege($1,$2,'EXECUTE') ok", [role, signature]))
            .rows[0].ok,
        ).toBe(false);
        for (const table of [
          "private.media_cutover_target_registrations",
          "private.cutover_readiness_artifacts",
        ])
          for (const permission of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"])
            expect(
              (await db.query("select has_table_privilege($1,$2,$3) ok", [role, table, permission]))
                .rows[0].ok,
            ).toBe(false);
      }
      const proc = (
        await db.query("select prosecdef,proconfig from pg_proc where oid=$1::regprocedure", [
          signature,
        ])
      ).rows[0];
      expect(proc.prosecdef).toBe(false);
      expect(proc.proconfig).toContain('search_path=""');
      expect(
        (
          await db.query(
            `select a.grantee from pg_proc p,
        lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where p.oid=$1::regprocedure and a.grantee=0`,
            [signature],
          )
        ).rows,
      ).toEqual([]);
      for (const role of ["anon", "authenticated", "service_role"]) {
        await db.query(`set local role ${role}`);
        for (const table of [
          "private.media_cutover_target_registrations",
          "private.cutover_readiness_artifacts",
        ]) {
          await denied(db, `insert into ${table} select * from ${table} where false`);
          await denied(db, `delete from ${table} where false`);
          await denied(db, `truncate ${table}`);
        }
        await db.query("reset role");
      }
    }));
  it("reveals no raw Media or private history to another authenticated viewer", () =>
    rollback(async (db, f) => {
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: f.viewer, role: "authenticated", is_anonymous: false }),
      ]);
      await db.query("set local role authenticated");
      expect(
        (await db.query("select id from public.media_assets where id=any($1::uuid[])", [f.media]))
          .rows,
      ).toEqual([]);
      expect(
        (
          await db.query(
            "select id from public.observation_survey_change_events where observation_id=any($1::uuid[])",
            [f.observations],
          )
        ).rows,
      ).toEqual([]);
      await denied(
        db,
        `select ${signature.split("(")[0]}(${args(f)
          .map((_, i) => `$${i + 1}`)
          .join(",")})`,
        args(f),
      );
    }));
});
