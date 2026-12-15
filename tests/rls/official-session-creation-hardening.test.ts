import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { admin, closeDb, createTestUser, deleteTestUsers, queryAs, type TestUser } from "./db";

const users: TestUser[] = [];
const participants = new Map<string, string>();
let administrator: TestUser;
let leaderViewer: TestUser;
let leaderSteward: TestUser;
let leaderOnly: TestUser;
let viewerOnly: TestUser;
let stewardOnly: TestUser;
let contributorOnly: TestUser;
let sessionViewerOnly: TestUser;
let otherProgramLeader: TestUser;
let globalOnly: TestUser;
let guest: TestUser;
let program: string;
let otherProgram: string;
let site: string;
let otherSite: string;
let location: string;
let otherLocation: string;

type CreateInput = {
  programId?: string;
  siteId?: string;
  locationId?: string | null;
  startedAt?: string | null;
  timeZone?: string | null;
  weather?: string | null;
  temperature?: number | null;
  notes?: string | null;
  operationId?: string | null;
};

const createSql = `select public.create_official_survey(
  $1,$2,$3,$4,$5,$6,$7,$8,$9
) id`;

function args(input: CreateInput = {}) {
  return [
    input.programId ?? program,
    input.siteId ?? site,
    input.locationId === undefined ? location : input.locationId,
    input.startedAt === undefined ? null : input.startedAt,
    input.timeZone === undefined ? "Asia/Tokyo" : input.timeZone,
    input.weather === undefined ? "晴れ" : input.weather,
    input.temperature === undefined ? 21.25 : input.temperature,
    input.notes === undefined ? "S2.5b-D" : input.notes,
    input.operationId === undefined ? randomUUID() : input.operationId,
  ];
}

async function create(user: TestUser, input: CreateInput = {}) {
  return (await queryAs<{ id: string }>(user, createSql, args(input))).rows[0].id;
}

async function rejected(user: TestUser, input: CreateInput = {}) {
  try {
    await queryAs(user, createSql, args(input));
    return { code: "allowed", message: "allowed" };
  } catch (error) {
    return error as { code: string; message: string };
  }
}

async function participantId(user: TestUser) {
  return (
    await admin.query<{ id: string }>(
      `select p.id from public.participants p
       join public.participant_auth_bindings b on b.participant_id=p.id
       where b.auth_subject=$1 and b.revoked_at is null`,
      [user.id],
    )
  ).rows[0].id;
}

async function createUnboundConfirmedUser(label: string): Promise<TestUser> {
  const user = { id: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@rls-test.local` };
  const client = await admin.connect();
  try {
    await client.query("begin");
    // A replacement credential must not auto-provision a different participant.
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `insert into auth.users (
         id, email, email_confirmed_at, is_anonymous,
         raw_user_meta_data, raw_app_meta_data, aud, role
       ) values (
         $1, $2, clock_timestamp(), false,
         '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
       )`,
      [user.id, user.email],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  users.push(user);
  return user;
}

async function beginAs(client: PoolClient, user: TestUser) {
  await client.query("begin");
  await client.query(`select set_config('request.jwt.claims',$1,true)`, [
    JSON.stringify({
      sub: user.id,
      role: "authenticated",
      aud: "authenticated",
      is_anonymous: false,
    }),
  ]);
  await client.query("set local role authenticated");
}

async function waitForLock(pid: number) {
  await expect
    .poll(async () => {
      const result = await admin.query<{ wait_event_type: string | null }>(
        `select wait_event_type from pg_stat_activity where pid=$1`,
        [pid],
      );
      return result.rows[0]?.wait_event_type;
    })
    .toBe("Lock");
}

async function grantLeader(
  target: TestUser,
  targetProgram = program,
  validUntil: string | null = null,
) {
  await queryAs(administrator, `select public.grant_program_leader($1,$2,$3,'S2.5b-D fixture')`, [
    targetProgram,
    participants.get(target.id),
    validUntil,
  ]);
}

async function grantSite(
  target: TestUser,
  role: "viewer" | "steward",
  targetSite = site,
  validUntil: string | null = null,
) {
  await queryAs(stewardOnly, `select public.grant_site_role($1,$2,$3,$4,'S2.5b-D fixture')`, [
    targetSite,
    participants.get(target.id),
    role,
    validUntil,
  ]);
}

beforeAll(async () => {
  [
    administrator,
    leaderViewer,
    leaderSteward,
    leaderOnly,
    viewerOnly,
    stewardOnly,
    contributorOnly,
    sessionViewerOnly,
    otherProgramLeader,
    globalOnly,
  ] = await Promise.all(
    [
      "administrator",
      "leader-viewer",
      "leader-steward",
      "leader-only",
      "viewer-only",
      "steward-only",
      "contributor-only",
      "session-viewer-only",
      "other-program-leader",
      "global-only",
    ].map((name) => createTestUser(`s25bd-${name}`)),
  );
  users.push(
    administrator,
    leaderViewer,
    leaderSteward,
    leaderOnly,
    viewerOnly,
    stewardOnly,
    contributorOnly,
    sessionViewerOnly,
    otherProgramLeader,
    globalOnly,
  );
  for (const user of users) participants.set(user.id, await participantId(user));

  guest = { id: randomUUID(), email: `s25bd-guest-${randomUUID().slice(0, 8)}@rls-test.local` };
  const guestParticipant = randomUUID();
  const guestSetup = await admin.connect();
  try {
    await guestSetup.query("begin");
    await guestSetup.query("set local session_replication_role='replica'");
    await guestSetup.query(
      `insert into auth.users(id,email,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
       values($1,$2,true,'{}'::jsonb,'{}'::jsonb,'authenticated','authenticated')`,
      [guest.id, guest.email],
    );
    await guestSetup.query(
      `insert into public.participants(id,origin_kind,current_kind,status)
       values($1,'guest','guest','active')`,
      [guestParticipant],
    );
    await guestSetup.query(
      `insert into public.participant_auth_bindings
       (auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch)
       values($1,$1,$2,'anonymous',1)`,
      [guest.id, guestParticipant],
    );
    await guestSetup.query("commit");
  } finally {
    guestSetup.release();
  }
  users.push(guest);
  participants.set(guest.id, guestParticipant);

  for (const user of [administrator, globalOnly]) {
    await admin.query(
      `insert into public.global_administrators(participant_id,grant_reason)
       values($1,'S2.5b-D fixture')`,
      [participants.get(user.id)],
    );
  }
  program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.5b-D primary','fixture') id`,
    )
  ).rows[0].id;
  otherProgram = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.5b-D other','fixture') id`,
    )
  ).rows[0].id;
  for (const user of [leaderViewer, leaderSteward, leaderOnly]) await grantLeader(user);
  await grantLeader(otherProgramLeader, otherProgram);
  await grantLeader(leaderViewer, otherProgram);

  site = (
    await queryAs<{ id: string }>(stewardOnly, `select public.create_site_v2('S2.5b-D Site') id`)
  ).rows[0].id;
  otherSite = (
    await queryAs<{ id: string }>(
      stewardOnly,
      `select public.create_site_v2('S2.5b-D Other Site') id`,
    )
  ).rows[0].id;
  location = (
    await queryAs<{ id: string }>(
      stewardOnly,
      `select public.create_location_v2($1,null,'area',null,'Primary') id`,
      [site],
    )
  ).rows[0].id;
  otherLocation = (
    await queryAs<{ id: string }>(
      stewardOnly,
      `select public.create_location_v2($1,null,'area',null,'Other') id`,
      [site],
    )
  ).rows[0].id;

  for (const target of [leaderViewer, viewerOnly, otherProgramLeader]) {
    await grantSite(target, "viewer");
  }
  await grantSite(leaderSteward, "steward");
  await grantSite(leaderViewer, "viewer", otherSite);

  const membershipSession = await create(leaderViewer);
  await queryAs(
    leaderViewer,
    `select public.grant_session_membership($1,$2,'contributor',null,null,'fixture')`,
    [membershipSession, participants.get(contributorOnly.id)],
  );
  await queryAs(
    leaderViewer,
    `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
    [membershipSession, participants.get(sessionViewerOnly.id)],
  );
}, 120_000);

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.5b-D official Session creation hardening", () => {
  it("preserves Program-leader plus Site viewer/steward authority and creates all atomic rows", async () => {
    for (const user of [leaderViewer, leaderSteward]) {
      const operationId = randomUUID();
      const surveyId = await create(user, { operationId });
      const result = await admin.query<{
        memberships: string;
        events: string;
        receipts: string;
        audits: string;
        gates: string;
      }>(
        `select
          (select count(*) from public.session_memberships where survey_id=$1)::text memberships,
          (select count(*) from public.session_membership_events where survey_id=$1)::text events,
          (select count(*) from private.official_survey_create_operations where survey_id=$1)::text receipts,
          (select count(*) from public.audit_events where target_id=$1 and action='official_survey_created')::text audits,
          (select count(*) from private.official_survey_create_gate where survey_id=$1)::text gates`,
        [surveyId],
      );
      expect(result.rows).toEqual([
        { memberships: "1", events: "1", receipts: "1", audits: "1", gates: "0" },
      ]);
    }
  });

  it("denies every incomplete authority composition with one non-enumerating error", async () => {
    for (const user of [
      leaderOnly,
      viewerOnly,
      stewardOnly,
      globalOnly,
      contributorOnly,
      sessionViewerOnly,
      otherProgramLeader,
    ]) {
      await expect(rejected(user)).resolves.toMatchObject({
        code: "42501",
        message: "official_session_creation_unavailable",
      });
    }
    const guestResult = await queryAs(guest, createSql, args(), { is_anonymous: true }).then(
      () => ({ code: "allowed", message: "allowed" }),
      (error: { code: string; message: string }) => error,
    );
    expect(guestResult).toMatchObject({
      code: "42501",
      message: "official_session_creation_unavailable",
    });
  });

  it("rejects unauthenticated execution and closes missing/null operation-ID paths", async () => {
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local role anon");
      await expect(client.query(createSql, args())).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback");
    } finally {
      client.release();
    }
    await expect(
      queryAs(
        leaderViewer,
        `select public.create_official_survey($1,$2,$3,$4,$5,$6,$7,$8)`,
        args().slice(0, 8),
      ),
    ).rejects.toMatchObject({ code: "42883" });
    await expect(rejected(leaderViewer, { operationId: null })).resolves.toMatchObject({
      code: "22023",
      message: "official_session_operation_id_required",
    });
  });

  it("implements server-time, unlimited explicit-past, and future rejection semantics", async () => {
    const before = Date.now();
    const serverSurvey = await create(leaderViewer, { startedAt: null });
    const serverStart = Date.parse(
      (
        await admin.query<{ started_at: string }>(
          `select started_at from public.surveys where id=$1`,
          [serverSurvey],
        )
      ).rows[0].started_at,
    );
    expect(serverStart).toBeGreaterThanOrEqual(before - 1_000);
    expect(serverStart).toBeLessThanOrEqual(Date.now() + 1_000);

    const oldStart = "1999-01-02T03:04:05.000Z";
    const oldSurvey = await create(leaderViewer, { startedAt: oldStart });
    expect(
      new Date(
        (
          await admin.query<{ started_at: string }>(
            `select started_at from public.surveys where id=$1`,
            [oldSurvey],
          )
        ).rows[0].started_at,
      ).toISOString(),
    ).toBe(new Date(oldStart).toISOString());
    await expect(
      rejected(leaderViewer, { startedAt: new Date(Date.now() + 60_000).toISOString() }),
    ).resolves.toMatchObject({ code: "22023", message: "official_session_start_in_future" });
  });

  it("validates an explicit start against the fresh post-lock wall clock", async () => {
    const blocker = await admin.connect();
    const creator = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(`select 1 from public.programs where id=$1 for update`, [program]);
      await beginAs(creator, leaderViewer);
      const startedAt = new Date(Date.now() + 1_000).toISOString();
      const pid = (await creator.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = creator.query<{ id: string }>(
        createSql,
        args({ operationId: randomUUID(), startedAt }),
      );
      await waitForLock(pid);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      await blocker.query("commit");
      await expect(pending).resolves.toMatchObject({ rowCount: 1 });
      await creator.query("commit");
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      await creator.query("rollback").catch(() => undefined);
      blocker.release();
      creator.release();
    }
  });

  it("replays server-time and explicit operations without duplicating domain or audit rows", async () => {
    for (const startedAt of [null, "2020-01-02T03:04:05.000Z"]) {
      const operationId = randomUUID();
      const first = await create(leaderViewer, { operationId, startedAt });
      const second = await create(leaderViewer, { operationId, startedAt });
      expect(second).toBe(first);
      const counts = await admin.query<{
        surveys: string;
        memberships: string;
        events: string;
        receipts: string;
        audits: string;
      }>(
        `select
          (select count(*) from public.surveys where client_sync_id=$1)::text surveys,
          (select count(*) from public.session_memberships where survey_id=$2)::text memberships,
          (select count(*) from public.session_membership_events where survey_id=$2)::text events,
          (select count(*) from private.official_survey_create_operations where operation_id=$1)::text receipts,
          (select count(*) from public.audit_events where correlation_id=$1 and action='official_survey_created')::text audits`,
        [operationId, first],
      );
      expect(counts.rows[0]).toEqual({
        surveys: "1",
        memberships: "1",
        events: "1",
        receipts: "1",
        audits: "1",
      });
    }
  });

  it("replays the original descriptor after authorized Survey edits and Location archive", async () => {
    const originalLocation = (
      await queryAs<{ id: string }>(
        stewardOnly,
        `select public.create_location_v2($1,null,'area',null,'Replay original') id`,
        [site],
      )
    ).rows[0].id;
    const operationId = randomUUID();
    const surveyId = await create(leaderViewer, {
      operationId,
      locationId: originalLocation,
    });
    await queryAs(
      leaderViewer,
      `select public.correct_survey_place($1,$2,$3,'D later correction')`,
      [surveyId, site, otherLocation],
    );
    await queryAs(leaderViewer, `update public.surveys set notes='later note' where id=$1`, [
      surveyId,
    ]);
    await admin.query(`update public.locations set archived_at=clock_timestamp() where id=$1`, [
      originalLocation,
    ]);
    expect(await create(leaderViewer, { operationId, locationId: originalLocation })).toBe(
      surveyId,
    );
  });

  it("requires authority on a corrected current Site before replay reveals the Survey ID", async () => {
    const operationId = randomUUID();
    const input = { operationId, locationId: null };
    const surveyId = await create(leaderViewer, input);
    await queryAs(
      leaderViewer,
      `select public.correct_survey_place($1,$2,null,'D cross-Site correction')`,
      [surveyId, otherSite],
    );
    expect(await create(leaderViewer, input)).toBe(surveyId);
    await queryAs(stewardOnly, `select public.revoke_site_role($1,$2,'D replay revoke')`, [
      otherSite,
      participants.get(leaderViewer.id),
    ]);
    try {
      const denial = await rejected(leaderViewer, input);
      expect(denial).toMatchObject({
        code: "42501",
        message: "official_session_creation_unavailable",
      });
      expect(JSON.stringify(denial)).not.toContain(surveyId);
    } finally {
      await grantSite(leaderViewer, "viewer", otherSite);
    }
  });

  it("canonically normalizes timezone and numeric values for replay", async () => {
    const operationId = randomUUID();
    const first = await create(leaderViewer, {
      operationId,
      timeZone: " Asia/Tokyo ",
      temperature: 12.345,
    });
    const replay = await create(leaderViewer, {
      operationId,
      timeZone: "Asia/Tokyo",
      temperature: 12.35,
    });
    expect(replay).toBe(first);
  });

  it("rejects every important descriptor mismatch without revealing the prior result", async () => {
    const explicit = "2020-01-02T03:04:05.000Z";
    const cases: Array<[string, CreateInput, CreateInput]> = [
      ["program", {}, { programId: otherProgram }],
      ["site", { locationId: null }, { siteId: otherSite, locationId: null }],
      ["location", {}, { locationId: otherLocation }],
      ["explicit start", { startedAt: explicit }, { startedAt: "2020-01-02T03:04:06.000Z" }],
      ["timezone", {}, { timeZone: "UTC" }],
      ["weather", {}, { weather: "雨" }],
      ["temperature", {}, { temperature: 22.25 }],
      ["notes", {}, { notes: "changed" }],
    ];
    for (const [name, firstInput, changedInput] of cases) {
      const operationId = randomUUID();
      const prior = await create(leaderViewer, { ...firstInput, operationId });
      const result = await rejected(leaderViewer, { ...changedInput, operationId });
      expect(result, name).toMatchObject({
        code: "22023",
        message: "official_session_idempotency_conflict",
      });
      expect(JSON.stringify(result)).not.toContain(prior);
    }

    const operationId = randomUUID();
    const surveyId = await create(leaderViewer, { operationId, startedAt: null });
    const persisted = (
      await admin.query<{ started_at: string }>(
        `select started_at from public.surveys where id=$1`,
        [surveyId],
      )
    ).rows[0].started_at;
    await expect(
      rejected(leaderViewer, { operationId, startedAt: persisted }),
    ).resolves.toMatchObject({ code: "22023", message: "official_session_idempotency_conflict" });
  });

  it("replays by canonical participant after a confirmed Auth binding replacement", async () => {
    const original = await createTestUser("s25bd-binding-original");
    users.push(original);
    const participant = await participantId(original);
    participants.set(original.id, participant);
    await grantLeader(original);
    await grantSite(original, "viewer");

    const operationId = randomUUID();
    const surveyId = await create(original, { operationId });
    const replacement = await createUnboundConfirmedUser("s25bd-binding-replacement");
    await admin.query(
      `update public.participant_auth_bindings
          set revoked_at=clock_timestamp(), revoke_reason='S2.5b-D replacement fixture'
        where auth_subject=$1 and participant_id=$2 and revoked_at is null`,
      [original.id, participant],
    );
    await admin.query(
      `insert into public.participant_auth_bindings
       (auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch)
       values($1,$1,$2,'permanent',2)`,
      [replacement.id, participant],
    );

    const identity = await queryAs<{
      participant_id: string;
      binding_epoch: string;
      auth_kind: string;
    }>(
      replacement,
      `select participant_id, binding_epoch, auth_kind from public.current_participant()`,
    );
    expect(identity.rows).toEqual([
      { participant_id: participant, binding_epoch: "2", auth_kind: "permanent" },
    ]);
    const authority = await admin.query<{ program_leader: boolean; site_role: boolean }>(
      `select private.is_active_program_leader_at($1,$3,clock_timestamp()) program_leader,
              private.has_active_site_role_at($2,$3,clock_timestamp()) site_role`,
      [program, site, participant],
    );
    expect(authority.rows[0]).toEqual({ program_leader: true, site_role: true });

    const countsSql = `select
      (select count(*) from public.surveys where id=$1)::text surveys,
      (select count(*) from public.session_memberships where survey_id=$1)::text memberships,
      (select count(*) from public.session_membership_events where survey_id=$1)::text events,
      (select count(*) from private.official_survey_create_operations where survey_id=$1)::text receipts,
      (select count(*) from public.audit_events where action='official_survey_created' and target_id=$1)::text audits`;
    const before = (await admin.query(countsSql, [surveyId])).rows[0];
    expect(before).toEqual({
      surveys: "1",
      memberships: "1",
      events: "1",
      receipts: "1",
      audits: "1",
    });

    expect(await create(replacement, { operationId })).toBe(surveyId);
    expect((await admin.query(countsSql, [surveyId])).rows[0]).toEqual(before);
    const owner = await admin.query<{ owner_id: string }>(
      `select owner_id from public.surveys where id=$1`,
      [surveyId],
    );
    expect(owner.rows[0].owner_id).toBe(original.id);
    expect(owner.rows[0].owner_id).not.toBe(replacement.id);
    await expect(rejected(original, { operationId })).resolves.toMatchObject({
      code: "42501",
      message: "official_session_creation_unavailable",
    });
  });

  it("scopes the same operation UUID to the canonical participant", async () => {
    const operationId = randomUUID();
    const [first, second] = await Promise.all([
      create(leaderViewer, { operationId }),
      create(leaderSteward, { operationId }),
    ]);
    expect(second).not.toBe(first);
    expect(
      (
        await admin.query<{ count: string }>(
          `select count(*) from private.official_survey_create_operations where operation_id=$1`,
          [operationId],
        )
      ).rows[0].count,
    ).toBe("2");
  });

  it("converges concurrent same-operation requests and conflicts concurrent changed content", async () => {
    const exactOperation = randomUUID();
    const exact = await Promise.all([
      create(leaderViewer, { operationId: exactOperation }),
      create(leaderViewer, { operationId: exactOperation }),
    ]);
    expect(new Set(exact).size).toBe(1);

    const conflictOperation = randomUUID();
    const conflict = await Promise.allSettled([
      create(leaderViewer, { operationId: conflictOperation, notes: "A" }),
      create(leaderViewer, { operationId: conflictOperation, notes: "B" }),
    ]);
    expect(conflict.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(conflict.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(
      (conflict.find((result) => result.status === "rejected") as PromiseRejectedResult).reason,
    ).toMatchObject({ code: "22023", message: "official_session_idempotency_conflict" });
    expect(
      (
        await admin.query<{ count: string }>(
          `select count(*) from private.official_survey_create_operations where operation_id=$1`,
          [conflictOperation],
        )
      ).rows[0].count,
    ).toBe("1");
  });

  it("allows different operation IDs in one Program and does not globally lock different Programs", async () => {
    const sameProgram = await Promise.all([
      create(leaderViewer, { operationId: randomUUID() }),
      create(leaderViewer, { operationId: randomUUID() }),
    ]);
    expect(new Set(sameProgram).size).toBe(2);

    const blocker = await admin.connect();
    const waiting = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(`select 1 from public.programs where id=$1 for update`, [program]);
      await beginAs(waiting, leaderViewer);
      const pid = (await waiting.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = waiting.query(createSql, args({ operationId: randomUUID() }));
      await waitForLock(pid);
      const other = await Promise.race([
        create(leaderViewer, { programId: otherProgram, operationId: randomUUID() }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("different Program was globally blocked")), 2_000),
        ),
      ]);
      expect(other).toBeTruthy();
      await blocker.query("commit");
      await pending;
      await waiting.query("commit");
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      await waiting.query("rollback").catch(() => undefined);
      blocker.release();
      waiting.release();
    }
  });

  it("reauthorizes replay and withholds the historical result after authority revocation", async () => {
    const target = await createTestUser("s25bd-replay-revoked");
    users.push(target);
    participants.set(target.id, await participantId(target));
    await grantLeader(target);
    await grantSite(target, "viewer");
    const operationId = randomUUID();
    const surveyId = await create(target, { operationId });
    await queryAs(stewardOnly, `select public.revoke_site_role($1,$2,'replay revoke')`, [
      site,
      participants.get(target.id),
    ]);
    const denial = await rejected(target, { operationId });
    expect(denial).toMatchObject({
      code: "42501",
      message: "official_session_creation_unavailable",
    });
    expect(JSON.stringify(denial)).not.toContain(surveyId);
  });

  it("fails closed when Program archive wins the creation lock race", async () => {
    const archiveProgram = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('S2.5b-D archive race','fixture') id`,
      )
    ).rows[0].id;
    await grantLeader(leaderViewer, archiveProgram);
    const archiver = await admin.connect();
    const creator = await admin.connect();
    try {
      await beginAs(archiver, administrator);
      await archiver.query(`select public.archive_program($1,'D race')`, [archiveProgram]);
      await beginAs(creator, leaderViewer);
      const pid = (await creator.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = creator
        .query(createSql, args({ programId: archiveProgram, operationId: randomUUID() }))
        .then(
          () => ({ code: "allowed", message: "allowed" }),
          (error: { code: string; message: string }) => error,
        );
      await waitForLock(pid);
      await archiver.query("commit");
      await expect(pending).resolves.toMatchObject({
        code: "42501",
        message: "official_session_creation_unavailable",
      });
    } finally {
      await archiver.query("rollback").catch(() => undefined);
      await creator.query("rollback").catch(() => undefined);
      archiver.release();
      creator.release();
    }
  });

  it.each(["program leader", "Site viewer"])(
    "uses a fresh post-lock wall clock when an expiring %s waits",
    async (authority) => {
      const target = await createTestUser(`s25bd-expiry-${authority.replace(" ", "-")}`);
      users.push(target);
      participants.set(target.id, await participantId(target));
      const validUntil = new Date(Date.now() + 1_500).toISOString();
      await grantLeader(target, program, authority === "program leader" ? validUntil : null);
      await grantSite(target, "viewer", site, authority === "Site viewer" ? validUntil : null);

      const blocker = await admin.connect();
      const creator = await admin.connect();
      try {
        await blocker.query("begin");
        await blocker.query(`select 1 from public.programs where id=$1 for update`, [program]);
        await beginAs(creator, target);
        const pid = (await creator.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
          .pid;
        const pending = creator.query(createSql, args({ operationId: randomUUID() })).then(
          () => ({ code: "allowed", message: "allowed" }),
          (error: { code: string; message: string }) => error,
        );
        await waitForLock(pid);
        await new Promise((resolve) => setTimeout(resolve, 1_700));
        await blocker.query("commit");
        await expect(pending).resolves.toMatchObject({
          code: "42501",
          message: "official_session_creation_unavailable",
        });
      } finally {
        await blocker.query("rollback").catch(() => undefined);
        await creator.query("rollback").catch(() => undefined);
        blocker.release();
        creator.release();
      }
    },
    15_000,
  );

  it("rolls back Survey, receipt, membership, event, and audit at every injected atomic step", async () => {
    const cases = [
      ["membership", "public.session_memberships", "survey_id"],
      ["event", "public.session_membership_events", "survey_id"],
      ["receipt", "private.official_survey_create_operations", "operation_id"],
      ["audit", "public.audit_events", "correlation_id"],
    ] as const;
    for (const [name, table, column] of cases) {
      const operationId = randomUUID();
      await admin.query(`
        create or replace function private.s25bd_fail_official_create()
        returns trigger language plpgsql set search_path='' as $fn$
        begin
          if ${
            column === "survey_id"
              ? `exists (select 1 from public.surveys s where s.id=new.survey_id and s.client_sync_id='${operationId}'::uuid)`
              : `new.${column}='${operationId}'::uuid`
          } then
            raise exception 's25bd_${name}_failure';
          end if;
          return new;
        end
        $fn$;
        create trigger s25bd_fail_official_create
          before insert on ${table}
          for each row execute function private.s25bd_fail_official_create();
      `);
      try {
        await expect(create(leaderViewer, { operationId })).rejects.toMatchObject({
          code: "P0001",
        });
      } finally {
        await admin.query(`drop trigger s25bd_fail_official_create on ${table}`);
        await admin.query(`drop function private.s25bd_fail_official_create()`);
      }
      const counts = await admin.query<{
        surveys: string;
        receipts: string;
        memberships: string;
        events: string;
        audits: string;
      }>(
        `select
          (select count(*) from public.surveys where client_sync_id=$1)::text surveys,
          (select count(*) from private.official_survey_create_operations where operation_id=$1)::text receipts,
          (select count(*) from public.session_memberships m join public.surveys s on s.id=m.survey_id where s.client_sync_id=$1)::text memberships,
          (select count(*) from public.session_membership_events e join public.surveys s on s.id=e.survey_id where s.client_sync_id=$1)::text events,
          (select count(*) from public.audit_events where correlation_id=$1)::text audits`,
        [operationId],
      );
      expect(counts.rows[0], name).toEqual({
        surveys: "0",
        receipts: "0",
        memberships: "0",
        events: "0",
        audits: "0",
      });
    }
  });

  it("requires the one-shot private gate and preserves the v1 insert route", async () => {
    const direct = await admin.connect();
    try {
      await beginAs(direct, leaderViewer);
      await direct.query(`select set_config('satoyama.official_session_create','on',true)`);
      await expect(
        direct.query(
          `insert into public.surveys(
             site_id,program_id,authz_version,client_sync_id
           ) values($1,$2,2,$3)`,
          [site, program, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "42501", message: "official_session_rpc_required" });
      await direct.query("rollback");
      await beginAs(direct, leaderViewer);
      const legacySite = (
        await direct.query<{ id: string }>(
          `insert into public.sites(name) values('D legacy') returning id`,
        )
      ).rows[0].id;
      const legacy = await direct.query<{ id: string }>(
        `insert into public.surveys(site_id) values($1) returning id`,
        [legacySite],
      );
      expect(legacy.rows[0].id).toBeTruthy();
      await direct.query("rollback");
    } finally {
      await direct.query("rollback").catch(() => undefined);
      direct.release();
    }
  });

  it("locks receipt/gate ACLs and exposes exactly one hardened RPC signature", async () => {
    const catalog = await admin.query<{
      owner: string;
      security_definer: boolean;
      volatility: string;
      defaults: number;
      search_path: string[] | null;
      public_execute: boolean;
      anon_execute: boolean;
      authenticated_execute: boolean;
      overloads: string;
    }>(`
      select r.rolname owner,
             p.prosecdef security_definer,
             p.provolatile volatility,
             p.pronargdefaults defaults,
             p.proconfig search_path,
             has_function_privilege('public','public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)','execute') public_execute,
             has_function_privilege('anon','public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)','execute') anon_execute,
             has_function_privilege('authenticated','public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)','execute') authenticated_execute,
             (select count(*)::text from pg_proc p2 join pg_namespace n2 on n2.oid=p2.pronamespace
               where n2.nspname='public' and p2.proname='create_official_survey') overloads
        from pg_proc p
        join pg_namespace n on n.oid=p.pronamespace
        join pg_roles r on r.oid=p.proowner
       where n.nspname='public' and p.proname='create_official_survey'
    `);
    expect(catalog.rows).toEqual([
      {
        owner: "postgres",
        security_definer: true,
        volatility: "v",
        defaults: 0,
        search_path: ['search_path=""'],
        public_execute: false,
        anon_execute: false,
        authenticated_execute: true,
        overloads: "1",
      },
    ]);

    const security = await admin.query<{
      receipt_auth: boolean;
      receipt_anon: boolean;
      gate_auth: boolean;
      gate_anon: boolean;
      gate_trigger: string;
      receipt_trigger: string;
      audit_constraint: string;
      program_helper_auth: boolean;
      site_helper_auth: boolean;
    }>(`
      select
        has_table_privilege('authenticated','private.official_survey_create_operations','select,insert,update,delete') receipt_auth,
        has_table_privilege('anon','private.official_survey_create_operations','select,insert,update,delete') receipt_anon,
        has_table_privilege('authenticated','private.official_survey_create_gate','select,insert,update,delete') gate_auth,
        has_table_privilege('anon','private.official_survey_create_gate','select,insert,update,delete') gate_anon,
        pg_get_triggerdef((select oid from pg_trigger where tgname='surveys_00_guard_authorization')) gate_trigger,
        pg_get_triggerdef((select oid from pg_trigger where tgname='official_survey_create_operations_immutable')) receipt_trigger,
        pg_get_constraintdef((select oid from pg_constraint where conname='audit_events_action_target_match')) audit_constraint,
        has_function_privilege('authenticated','private.is_active_program_leader_at(uuid,uuid,timestamptz)','execute') program_helper_auth,
        has_function_privilege('authenticated','private.has_active_site_role_at(uuid,uuid,timestamptz)','execute') site_helper_auth
    `);
    expect(security.rows[0]).toMatchObject({
      receipt_auth: false,
      receipt_anon: false,
      gate_auth: false,
      gate_anon: false,
      program_helper_auth: false,
      site_helper_auth: false,
    });
    expect(security.rows[0].gate_trigger).toContain("guard_survey_mutation");
    expect(security.rows[0].receipt_trigger).toContain(
      "reject_official_survey_create_operation_mutation",
    );
    expect(security.rows[0].audit_constraint).toContain("official_survey_created");
  });
});
