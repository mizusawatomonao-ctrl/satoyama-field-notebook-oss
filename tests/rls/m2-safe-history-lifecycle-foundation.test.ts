import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  sessionLifecycleProvenanceSchema,
  surveyCorrectionHistorySchema,
} from "../../src/lib/field/safe-history-lifecycle-contract";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

let administrator: TestUser, owner: TestUser, viewer: TestUser, contributor: TestUser;
let siteOnly: TestUser,
  outsider: TestUser,
  expired: TestUser,
  revoked: TestUser,
  scheduled: TestUser;
const users: TestUser[] = [];
const participants = new Map<string, string>();
let program: string,
  site: string,
  source: string,
  target: string,
  observation: string,
  rawEvent: string;
const privateReason = "M2_PRIVATE_SOURCE_REASON";
const rpcNames = [
  "get_session_survey_correction_history_safe",
  "get_observation_survey_correction_history_safe",
  "get_session_lifecycle_provenance_safe",
];
const helperNames = [
  "survey_correction_history_safe_json",
  "session_lifecycle_provenance_safe_json",
];

async function read(user: TestUser, rpc: string, id: string) {
  return (await queryAs(user, `select public.${rpc}($1) payload`, [id])).rows[0].payload;
}
async function grant(user: TestUser, session: string, role = "viewer") {
  await queryAs(owner, `select public.grant_session_membership($1,$2,$3,null,null,'fixture')`, [
    session,
    participants.get(user.id),
    role,
  ]);
}
async function nativeSession() {
  const id = (
    await queryAs(
      owner,
      `select public.create_official_survey($1,$2,null,'2026-09-01T00:00:00Z','Asia/Tokyo',null,null,null,$3) id`,
      [program, site, randomUUID()],
    )
  ).rows[0].id as string;
  await grant(viewer, id);
  return id;
}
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
async function claims(db: PoolClient, user: TestUser) {
  await db.query(`select set_config('request.jwt.claims',$1,true)`, [
    JSON.stringify({ sub: user.id, role: "authenticated", is_anonymous: false }),
  ]);
}
async function rejected(db: PoolClient, sql: string, params: unknown[]) {
  await db.query("savepoint denial");
  await expect(db.query(sql, params)).rejects.toMatchObject({ code: "42501" });
  await db.query("rollback to savepoint denial");
}

beforeAll(async () => {
  [administrator, owner, viewer, contributor, siteOnly, outsider, expired, revoked, scheduled] =
    await Promise.all(
      [
        "admin",
        "owner",
        "viewer",
        "contributor",
        "site",
        "outsider",
        "expired",
        "revoked",
        "scheduled",
      ].map((label) => createTestUser(`m2-${label}`)),
    );
  users.push(
    administrator,
    owner,
    viewer,
    contributor,
    siteOnly,
    outsider,
    expired,
    revoked,
    scheduled,
  );
  for (const user of users)
    participants.set(
      user.id,
      (
        await admin.query(`select id from public.participants where legacy_profile_id=$1`, [
          user.id,
        ])
      ).rows[0].id,
    );
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [participants.get(administrator.id)],
  );
  program = (
    await queryAs(administrator, `select public.create_program('M2 Program','fixture') id`)
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    program,
    participants.get(owner.id),
  ]);
  site = (await queryAs(owner, `select public.create_site_v2('M2 Field') id`)).rows[0].id;
  await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
    site,
    participants.get(siteOnly.id),
  ]);
  source = (
    await queryAs(
      owner,
      `insert into public.surveys(site_id,started_at,notes) values($1,'2026-09-01T00:00:00Z','S0_PRIVATE_SOURCE_NAME') returning id`,
      [site],
    )
  ).rows[0].id;
  target = (
    await queryAs(
      owner,
      `insert into public.surveys(site_id,started_at) values($1,'2026-09-01T00:00:00Z') returning id`,
      [site],
    )
  ).rows[0].id;
  observation = (
    await queryAs(
      owner,
      `insert into public.observations(survey_id,observed_at) values($1,'2026-09-01T01:00:00Z') returning id`,
      [source],
    )
  ).rows[0].id;
  rawEvent = (
    await queryAs(owner, `select public.correct_observation_survey_v1($1,$2,$3,$4,$5) id`, [
      observation,
      source,
      target,
      privateReason,
      randomUUID(),
    ])
  ).rows[0].id;
  await queryAs(owner, `select public.upgrade_survey_authorization($1,$2,'media-free fixture')`, [
    target,
    program,
  ]);
  for (const user of [viewer, expired, revoked, scheduled]) await grant(user, target);
  await grant(contributor, target, "contributor");
  await queryAs(owner, `select public.revoke_session_membership($1,$2,'fixture')`, [
    target,
    participants.get(revoked.id),
  ]);
  // Trusted validity fixtures; the actual reader uses the existing exact predicate.
  await admin.query(
    `update public.session_memberships set valid_from='2000-01-01', valid_until='2000-01-02' where survey_id=$1 and participant_id=$2`,
    [target, participants.get(expired.id)],
  );
  await admin.query(
    `update public.session_memberships set valid_from='2099-01-01' where survey_id=$1 and participant_id=$2`,
    [target, participants.get(scheduled.id)],
  );
});
afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("M2 catalog and authority", () => {
  it("has postgres ownership, exact security modes, empty search_path and closed external ACLs", async () => {
    const { rows } = await admin.query(
      `select n.nspname,p.proname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,
      has_function_privilege('anon',p.oid,'EXECUTE') anon,
      has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
      exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') public
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname=any($1::text[])`,
      [[...rpcNames, ...helperNames]],
    );
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.owner).toBe("postgres");
      expect(row.proconfig).toEqual(['search_path=""']);
      expect(row.anon).toBe(false);
      expect(row.public).toBe(false);
      expect(row.authenticated).toBe(row.nspname === "public");
      expect(row.prosecdef).toBe(row.nspname === "public");
    }
  });
  it.each(["viewer", "contributor"])(
    "allows effective %s with only the minimal marker",
    async (label) => {
      const user = label === "viewer" ? viewer : contributor;
      const session = surveyCorrectionHistorySchema.parse(await read(user, rpcNames[0], target));
      const detail = surveyCorrectionHistorySchema.parse(
        await read(user, rpcNames[1], observation),
      );
      expect(session).toEqual(detail);
      expect(detail).toHaveLength(1);
      expect(detail[0]).toMatchObject({ observation_id: observation, kind: "survey_reassigned" });
      const text = JSON.stringify(detail);
      for (const forbidden of [
        rawEvent,
        source,
        target,
        site,
        program,
        owner.id,
        privateReason,
        "S0_PRIVATE_SOURCE_NAME",
        "old_survey_id",
        "new_survey_id",
        "changed_by",
        "reason",
        "request_id",
        "actor",
        "owner_id",
      ])
        expect(text).not.toContain(forbidden);
      expect(Object.keys(detail[0]).sort()).toEqual(["changed_at", "kind", "observation_id"]);
      expect(
        (
          await admin.query(`select id from public.observation_survey_change_events where id=$1`, [
            rawEvent,
          ])
        ).rows,
      ).toHaveLength(1);
    },
  );
  it("denies unrelated, Program management/leader, Site role, admin and ineffective memberships", async () => {
    expect(
      (
        await queryAs(owner, `select public.get_official_session_management_context($1) allowed`, [
          target,
        ])
      ).rows[0].allowed,
    ).toBeTruthy();
    for (const user of [outsider, owner, siteOnly, administrator, expired, revoked, scheduled]) {
      // owner has contributor bootstrap on target: revoke it to isolate leader/management.
      if (user === owner)
        await queryAs(
          owner,
          `select public.revoke_session_membership($1,$2,'isolate management')`,
          [target, participants.get(owner.id)],
        );
      for (const [rpc, id] of [
        [rpcNames[0], target],
        [rpcNames[1], observation],
        [rpcNames[2], target],
      ])
        expect(await expectRejected(user, `select public.${rpc}($1)`, [id])).toBe("42501");
    }
    for (const rpc of rpcNames)
      expect(await expectRejected(null, `select public.${rpc}($1)`, [randomUUID()])).toBe("42501");
    expect(
      await expectRejected(viewer, `select public.get_session_lifecycle_provenance_safe($1)`, [
        source,
      ]),
    ).toBe("42501");
    expect(
      await expectRejected(
        viewer,
        `select public.get_observation_survey_correction_history_safe($1)`,
        [randomUUID()],
      ),
    ).toBe("42501");
  });
  it("binds history to current non-archived parent, never the previous Session", async () => {
    await rollback(async (db) => {
      await db.query("set local session_replication_role='replica'");
      await db.query(`update public.observations set survey_id=$1 where id=$2`, [
        source,
        observation,
      ]);
      await claims(db, viewer);
      await db.query("set local role authenticated");
      expect(
        (await db.query(`select public.get_session_survey_correction_history_safe($1) p`, [target]))
          .rows[0].p,
      ).toEqual([]);
      await rejected(db, `select public.get_observation_survey_correction_history_safe($1)`, [
        observation,
      ]);
    });
    await rollback(async (db) => {
      await db.query("set local session_replication_role='replica'");
      await db.query(`update public.observations set archived_at=clock_timestamp() where id=$1`, [
        observation,
      ]);
      await claims(db, viewer);
      await db.query("set local role authenticated");
      expect(
        (await db.query(`select public.get_session_survey_correction_history_safe($1) p`, [target]))
          .rows[0].p,
      ).toEqual([]);
      await rejected(db, `select public.get_observation_survey_correction_history_safe($1)`, [
        observation,
      ]);
    });
  });
});

describe("M2 native lifecycle", () => {
  it("projects open, known/unknown end, corrected finish, and retained archive truthfully", async () => {
    for (const mode of ["known", "unknown"] as const) {
      const id = await nativeSession();
      expect(await read(viewer, rpcNames[2], id)).toEqual({
        survey_id: id,
        lifecycle_origin: "native_v2",
        recorded_end_at: null,
        actual_field_finish: null,
        authorization_closed_at: null,
      });
      const finish = "2026-09-01T02:00:00Z";
      await queryAs(
        owner,
        `select public.end_official_survey($1,$2,$3,$4,'PRIVATE_LIFECYCLE_REASON',$5)`,
        [
          id,
          mode,
          mode === "known" ? finish : null,
          mode === "unknown" ? "PRIVATE_UNKNOWN_REASON" : null,
          randomUUID(),
        ],
      );
      const ended = sessionLifecycleProvenanceSchema.parse(await read(viewer, rpcNames[2], id));
      expect(ended.lifecycle_origin).toBe("native_v2");
      expect(ended.authorization_closed_at).toBe(ended.recorded_end_at);
      expect(ended.actual_field_finish?.mode).toBe(mode);
      if (ended.actual_field_finish?.mode === "known")
        expect(Date.parse(ended.actual_field_finish.at)).toBe(Date.parse(finish));
      await queryAs(
        owner,
        `select public.correct_official_survey_field_end($1,1,$2,'PRIVATE_EVIDENCE','PRIVATE_CORRECTION_REASON',$3)`,
        [id, "2026-09-01T03:00:00Z", randomUUID()],
      );
      const corrected = sessionLifecycleProvenanceSchema.parse(await read(viewer, rpcNames[2], id));
      expect(corrected.recorded_end_at).toBe(ended.recorded_end_at);
      expect(corrected.actual_field_finish?.mode).toBe("known");
      expect(Date.parse(corrected.actual_field_finish!.at!)).toBe(
        Date.parse("2026-09-01T03:00:00Z"),
      );
      await queryAs(owner, `update public.surveys set archived_at=clock_timestamp() where id=$1`, [
        id,
      ]);
      expect(await read(viewer, rpcNames[2], id)).toEqual(corrected);
      expect(JSON.stringify(corrected)).not.toMatch(/PRIVATE_|actor|reason|event_id|operation_id/);
    }
  });
});

// M1 provenance exists only in trusted rolled-back fixtures, never production.
async function importedFixture(db: PoolClient, known = false) {
  await claims(db, owner);
  const id = (
    await db.query(
      `insert into public.surveys(site_id,started_at,ended_at) values($1,'2026-09-01T00:00:00Z','2026-09-01T02:00:00Z') returning id`,
      [site],
    )
  ).rows[0].id as string;
  await db.query(`select public.upgrade_survey_authorization($1,$2,'synthetic media-free')`, [
    id,
    program,
  ]);
  await db.query(`select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`, [
    id,
    participants.get(viewer.id),
  ]);
  const digest = "ab".repeat(32);
  const readiness = (
    await db.query(
      `insert into private.cutover_readiness_artifacts(survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at) values($1,$2,1,1,$3,clock_timestamp()) returning id`,
      [id, program, digest],
    )
  ).rows[0].id as string;
  if (known) {
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `update public.surveys set field_ended_at='2026-09-01T01:00:00Z',field_end_version=1 where id=$1`,
      [id],
    );
    await db.query("set local session_replication_role='origin'");
  }
  const operation = randomUUID(),
    correlation = randomUUID();
  await db.query(
    `insert into private.legacy_survey_cutover_completions(survey_id,operation_id,correlation_id,readiness_id,program_id,manifest_digest_sha256,actor_participant_id,recorded_creator_participant_id,creator_membership_generation,cutover_at,from_authz_version,to_authz_version,legacy_started_at,legacy_ended_at,legacy_field_ended_at,legacy_field_end_version,actual_field_finish_known)
    values($1,$2,$3,$4,$5,$6,$7,$7,1,'2026-09-02T00:00:00Z',1,2,'2026-09-01T00:00:00Z','2026-09-01T02:00:00Z',$8,$9,$10)`,
    [
      id,
      operation,
      correlation,
      readiness,
      program,
      digest,
      participants.get(owner.id),
      known ? "2026-09-01T01:00:00Z" : null,
      known ? 1 : 0,
      known,
    ],
  );
  return { id, readiness, operation, correlation, digest };
}

describe("M2 imported lifecycle", () => {
  it.each([false, true])(
    "preserves legacy end and separate cutover closure; known finish = %s",
    async (known) => {
      await rollback(async (db) => {
        const f = await importedFixture(db, known);
        await claims(db, viewer);
        await db.query("set local role authenticated");
        const p = sessionLifecycleProvenanceSchema.parse(
          (await db.query(`select public.get_session_lifecycle_provenance_safe($1) p`, [f.id]))
            .rows[0].p,
        );
        expect(p.lifecycle_origin).toBe("imported_legacy");
        expect(Date.parse(p.recorded_end_at!)).toBe(Date.parse("2026-09-01T02:00:00Z"));
        expect(Date.parse(p.authorization_closed_at!)).toBe(Date.parse("2026-09-02T00:00:00Z"));
        expect(p.actual_field_finish?.mode).toBe(known ? "known" : "unknown");
        if (!known) expect(p.actual_field_finish).toEqual({ mode: "unknown", at: null });
        const text = JSON.stringify(p);
        for (const value of [
          f.readiness,
          f.operation,
          f.correlation,
          f.digest,
          program,
          participants.get(owner.id)!,
          owner.id,
          "readiness_id",
          "manifest",
          "actor",
          "creator",
          "generation",
        ])
          expect(text).not.toContain(value);
        expect(Object.keys(p).sort()).toEqual([
          "actual_field_finish",
          "authorization_closed_at",
          "lifecycle_origin",
          "recorded_end_at",
          "survey_id",
        ]);
      });
    },
  );
  it.each([
    "authz_version=1",
    "started_at='2026-08-31'",
    "ended_at='2026-09-01T03:00:00Z'",
    "field_ended_at='2026-09-01T01:00:00Z',field_end_version=1",
    "started_at='-infinity'",
    "archived_at='2026-09-01T03:00:00Z'",
  ])("fails closed on preservation/projection conflict: %s", async (mutation) => {
    await rollback(async (db) => {
      const f = await importedFixture(db);
      await db.query("set local session_replication_role='replica'");
      await db.query(`update public.surveys set ${mutation} where id=$1`, [f.id]);
      await db.query("set local session_replication_role='origin'");
      await claims(db, viewer);
      await db.query("set local role authenticated");
      await rejected(db, `select public.get_session_lifecycle_provenance_safe($1)`, [f.id]);
    });
  });
});

describe("M2 unchanged boundaries", () => {
  it("does not change existing functions, grants, policies, or existing viewer outputs when applied", async () => {
    await rollback(async (db) => {
      for (const rpc of rpcNames) await db.query(`drop function public.${rpc}(uuid)`);
      await db.query(`drop function private.survey_correction_history_safe_json(uuid,uuid)`);
      await db.query(
        `drop function private.session_lifecycle_provenance_safe_json(public.surveys)`,
      );
      const snapshot = async () =>
        (
          await db.query(
            `select jsonb_build_object(
        'functions',(select jsonb_agg(jsonb_build_array(n.nspname,p.proname,pg_get_functiondef(p.oid),p.proacl) order by p.oid) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private') and p.prokind='f' and not(p.proname=any($1::text[]))),
        'tables',(select jsonb_agg(jsonb_build_array(c.oid,c.relacl,c.relrowsecurity) order by c.oid) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private','storage') and c.relkind='r'),
        'policies',(select jsonb_agg(to_jsonb(p) order by p.oid) from pg_policy p)
      ) snapshot`,
            [[...rpcNames, ...helperNames]],
          )
        ).rows[0].snapshot;
      const before = await snapshot();
      await claims(db, viewer);
      const outputs = (
        await db.query(
          `select public.get_session_viewer_safe($1) session,public.get_observation_viewer_safe($2) observation`,
          [target, observation],
        )
      ).rows;
      const migration = await readFile(
        "supabase/migrations/0033_media_cutover_safe_history_lifecycle_foundation.sql",
        "utf8",
      );
      await db.query(migration.replace(/^begin;\s*$/m, "").replace(/^commit;\s*$/m, ""));
      expect(await snapshot()).toEqual(before);
      expect(
        (
          await db.query(
            `select public.get_session_viewer_safe($1) session,public.get_observation_viewer_safe($2) observation`,
            [target, observation],
          )
        ).rows,
      ).toEqual(outputs);
    });
  });
  it("keeps raw correction history and v2 media unreadable and the cutover guard closed", async () => {
    for (const user of [viewer, contributor]) {
      expect(
        (
          await queryAs(
            user,
            `select * from public.observation_survey_change_events where observation_id=$1`,
            [observation],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await queryAs(user, `select * from public.media_assets where observation_id=$1`, [
            observation,
          ])
        ).rows,
      ).toEqual([]);
    }
    const { rows } = await admin.query(
      `select pg_get_functiondef('public.upgrade_survey_authorization(uuid,uuid,text,uuid)'::regprocedure) def`,
    );
    expect(rows[0].def).toContain("cutover_media_requires_pr6");
    await rollback(async (db) => {
      await db.query("set local session_replication_role='replica'");
      await db.query(
        `insert into public.media_assets(owner_id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes) values($1,$2,$3,'image','M2_PRIVATE_PATH','image/jpeg',100)`,
        [owner.id, observation, randomUUID()],
      );
      await claims(db, viewer);
      await db.query("set local role authenticated");
      expect(
        (await db.query(`select * from public.media_assets where observation_id=$1`, [observation]))
          .rows,
      ).toEqual([]);
    });
  });
});
