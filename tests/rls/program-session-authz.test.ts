import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  endOfficialSession,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

let administrator: TestUser;
let leader: TestUser;
let viewer: TestUser;
let contributor: TestUser;
let outsider: TestUser;
const extraUsers: TestUser[] = [];
let leaderParticipant: string;
let viewerParticipant: string;
let contributorParticipant: string;
let outsiderParticipant: string;
let programId: string;
let siteId: string;
let v2SurveyId: string;
let v2ObservationId: string;

async function participantId(user: TestUser): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `select p.id
       from public.participants p
       join public.participant_auth_bindings b on b.participant_id = p.id
      where b.auth_subject = $1 and b.revoked_at is null`,
    [user.id],
  );
  if (rows.length !== 1) throw new Error("participant mapping missing");
  return rows[0].id;
}

async function bootstrapAdministrator(user: TestUser): Promise<string> {
  const participant = await participantId(user);
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.global_administrators (participant_id, grant_reason)
     values ($1, 'program_session_test_bootstrap') returning id`,
    [participant],
  );
  await admin.query(
    `insert into public.audit_events (
       action, actor_kind, target_type, target_id, reason, correlation_id
     ) values (
       'global_admin_granted', 'system', 'global_administrator', $1,
       'program_session_test_bootstrap', $2
     )`,
    [rows[0].id, randomUUID()],
  );
  return participant;
}

async function createAnonymousGuest(): Promise<{ user: TestUser; participantId: string }> {
  const user: TestUser = {
    id: randomUUID(),
    email: `guest-${randomUUID().slice(0, 8)}@rls-test.local`,
  };
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `insert into auth.users (
         id, email, is_anonymous, raw_user_meta_data, raw_app_meta_data, aud, role
       ) values ($1, $2, true, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')`,
      [user.id, user.email],
    );
    const { rows } = await client.query<{ id: string }>(
      `insert into public.participants (origin_kind, current_kind, status)
       values ('guest', 'guest', 'active') returning id`,
    );
    await client.query(
      `insert into public.participant_auth_bindings (
         auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
       ) values ($1, $1, $2, 'anonymous', 1)`,
      [user.id, rows[0].id],
    );
    await client.query("commit");
    extraUsers.push(user);
    return { user, participantId: rows[0].id };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function grantMembership(
  participant: string,
  role: "viewer" | "contributor",
  validFrom: string | null = null,
  validUntil: string | null = null,
): Promise<void> {
  await queryAs(
    leader,
    `select public.grant_session_membership($1, $2, $3, $4, $5, 'rls membership grant')`,
    [v2SurveyId, participant, role, validFrom, validUntil],
  );
}

beforeAll(async () => {
  [administrator, leader, viewer, contributor, outsider] = await Promise.all([
    createTestUser("program-admin"),
    createTestUser("program-leader"),
    createTestUser("session-viewer"),
    createTestUser("session-contributor"),
    createTestUser("session-outsider"),
  ]);
  await bootstrapAdministrator(administrator);
  [leaderParticipant, viewerParticipant, contributorParticipant, outsiderParticipant] =
    await Promise.all([
      participantId(leader),
      participantId(viewer),
      participantId(contributor),
      participantId(outsider),
    ]);

  const program = await queryAs<{ id: string }>(
    administrator,
    `select public.create_program('里山定点調査', 'rls test program') as id`,
  );
  programId = program.rows[0].id;
  await queryAs(
    administrator,
    `select public.grant_program_leader($1, $2, null, 'initial leader')`,
    [programId, leaderParticipant],
  );
  siteId = (await queryAs<{ id: string }>(leader, `select public.create_site_v2('v2 field') as id`))
    .rows[0].id;
  v2SurveyId = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey(
         $1, $2, null, now(), 'Asia/Tokyo', null, null, 'official v2', gen_random_uuid()
       ) as id`,
      [programId, siteId],
    )
  ).rows[0].id;
  await grantMembership(viewerParticipant, "viewer");
  await grantMembership(contributorParticipant, "contributor");
  v2ObservationId = (
    await queryAs<{ id: string }>(
      contributor,
      `insert into public.observations (survey_id, current_vernacular_name)
       values ($1, 'アカネ') returning id`,
      [v2SurveyId],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([administrator, leader, viewer, contributor, outsider, ...extraUsers]);
  await closeDb();
});

describe("Program authority", () => {
  it("allows only an eligible global operational administrator to create Programs", async () => {
    expect(programId).toBeTruthy();
    expect(["42501", "23514"]).toContain(
      await expectRejected(
        outsider,
        `select public.create_program('forged', 'unauthorized create')`,
      ),
    );
    const audit = await admin.query<{ action: string }>(
      `select action from public.audit_events
        where target_type = 'program' and target_id = $1`,
      [programId],
    );
    expect(audit.rows.map((row) => row.action)).toContain("program_created");
  });

  it("grants leader only to an active verified permanent Account participant", async () => {
    const guest = await createAnonymousGuest();
    expect(
      await expectRejected(
        administrator,
        `select public.grant_program_leader($1, $2, null, 'guest escalation')`,
        [programId, guest.participantId],
      ),
    ).toBe("22023");
    await admin.query(`update public.participants set status = 'claimed' where id = $1`, [
      guest.participantId,
    ]);
    expect(
      await expectRejected(
        administrator,
        `select public.grant_program_leader($1, $2, null, 'claimed escalation')`,
        [programId, guest.participantId],
      ),
    ).toBe("22023");

    const disabled = await createTestUser("disabled-leader");
    extraUsers.push(disabled);
    const disabledParticipant = await participantId(disabled);
    await admin.query(`update public.participants set status = 'disabled' where id = $1`, [
      disabledParticipant,
    ]);
    expect(
      await expectRejected(
        administrator,
        `select public.grant_program_leader($1, $2, null, 'disabled escalation')`,
        [programId, disabledParticipant],
      ),
    ).toBe("22023");

    const revoked = await createTestUser("revoked-leader");
    extraUsers.push(revoked);
    const revokedParticipant = await participantId(revoked);
    await admin.query(
      `update public.participant_auth_bindings
          set revoked_at = now(), revoke_reason = 'leader eligibility test'
        where participant_id = $1 and revoked_at is null`,
      [revokedParticipant],
    );
    expect(
      await expectRejected(
        administrator,
        `select public.grant_program_leader($1, $2, null, 'revoked escalation')`,
        [programId, revokedParticipant],
      ),
    ).toBe("22023");
  });

  it("forbids direct Program role DML and unauthorized role mutation", async () => {
    expect(
      await expectRejected(
        outsider,
        `insert into public.program_roles (
           program_id, participant_id, grant_reason, granted_by_participant_id
         ) values ($1, $2, 'escalate', $2)`,
        [programId, outsiderParticipant],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        outsider,
        `select public.grant_program_leader($1, $2, null, 'escalate')`,
        [programId, outsiderParticipant],
      ),
    ).toBe("42501");
  });

  it("archives without deleting Sessions and denies later leader grants or Session creation", async () => {
    const archivedProgram = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('archive test', 'create archive target') as id`,
      )
    ).rows[0].id;
    await queryAs(
      administrator,
      `select public.grant_program_leader($1, $2, null, 'archive test leader')`,
      [archivedProgram, leaderParticipant],
    );
    const retainedSession = (
      await queryAs<{ id: string }>(
        leader,
        `select public.create_official_survey(
           $1, $2, null, now(), 'Asia/Tokyo', null, null, 'retained after archive', gen_random_uuid()
         ) as id`,
        [archivedProgram, siteId],
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.archive_program($1, 'retired program')`, [
      archivedProgram,
    ]);
    const retained = await admin.query<{ ended_at: string | null }>(
      `select ended_at from public.surveys where id = $1`,
      [retainedSession],
    );
    expect(retained.rows).toEqual([{ ended_at: null }]);
    await endOfficialSession(leader, retainedSession);
    expect(
      await expectRejected(
        administrator,
        `select public.grant_program_leader($1, $2, null, 'late leader')`,
        [archivedProgram, outsiderParticipant],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        leader,
        `select public.create_official_survey(
           $1, $2, null, now(), 'Asia/Tokyo', null, null, null, gen_random_uuid()
         )`,
        [archivedProgram, siteId],
      ),
    ).toBe("42501");
  });

  it("does not let global-admin status substitute for leader or scientific membership", async () => {
    const read = await queryAs(administrator, `select id from public.surveys where id = $1`, [
      v2SurveyId,
    ]);
    expect(read.rowCount).toBe(0);
    expect(
      await expectRejected(
        administrator,
        `select public.create_official_survey(
           $1, $2, null, now(), 'Asia/Tokyo', null, null, null, gen_random_uuid()
         )`,
        [programId, siteId],
      ),
    ).toBe("42501");
  });
});

describe("official v2 Session and membership", () => {
  it("creates v2 only through an active leader and derives creator from current participant", async () => {
    const { rows } = await admin.query<{
      authz_version: number;
      program_id: string;
      creator_participant_id: string;
    }>(
      `select authz_version, program_id, creator_participant_id
         from public.surveys where id = $1`,
      [v2SurveyId],
    );
    expect(rows).toEqual([
      {
        authz_version: 2,
        program_id: programId,
        creator_participant_id: leaderParticipant,
      },
    ]);
    expect(
      await expectRejected(
        outsider,
        `select public.create_official_survey(
           $1, $2, null, now(), 'Asia/Tokyo', null, null, null, gen_random_uuid()
         )`,
        [programId, siteId],
      ),
    ).toBe("42501");
  });

  it("denies viewer raw read and writes while permitting the safe Observation RPC", async () => {
    const visible = await queryAs<{ id: string }>(
      viewer,
      `select id from public.observations where id = $1`,
      [v2ObservationId],
    );
    expect(visible.rows).toEqual([]);
    expect(
      (await queryAs(viewer, `select public.get_observation_viewer_safe($1)`, [v2ObservationId]))
        .rowCount,
    ).toBe(1);
    expect(
      await expectRejected(viewer, `insert into public.observations (survey_id) values ($1)`, [
        v2SurveyId,
      ]),
    ).toBe("42501");
  });

  it("allows contributor writes and forces the scientific creator to current participant", async () => {
    const { rows } = await queryAs<{ creator_participant_id: string }>(
      contributor,
      `insert into public.observations (survey_id, creator_participant_id)
       values ($1, $2) returning creator_participant_id`,
      [v2SurveyId, outsiderParticipant],
    );
    expect(rows).toEqual([{ creator_participant_id: contributorParticipant }]);
    expect(
      await expectRejected(
        contributor,
        `update public.observations set creator_participant_id = $2 where id = $1`,
        [v2ObservationId, outsiderParticipant],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        contributor,
        `update public.observations set survey_id = $2 where id = $1`,
        [v2ObservationId, randomUUID()],
      ),
    ).toBe("23514");
  });

  it("denies future, expired, and revoked membership using server time", async () => {
    const futureUser = await createTestUser("future-member");
    const expiredUser = await createTestUser("expired-member");
    const revokedUser = await createTestUser("revoked-member");
    extraUsers.push(futureUser, expiredUser, revokedUser);
    const [futureId, expiredId, revokedId] = await Promise.all([
      participantId(futureUser),
      participantId(expiredUser),
      participantId(revokedUser),
    ]);
    await grantMembership(
      futureId,
      "viewer",
      new Date(Date.now() + 60_000).toISOString(),
      new Date(Date.now() + 120_000).toISOString(),
    );
    await grantMembership(
      expiredId,
      "viewer",
      new Date(Date.now() - 120_000).toISOString(),
      new Date(Date.now() - 60_000).toISOString(),
    );
    await grantMembership(revokedId, "viewer");
    await queryAs(leader, `select public.revoke_session_membership($1, $2, 'access revoked')`, [
      v2SurveyId,
      revokedId,
    ]);
    for (const user of [futureUser, expiredUser, revokedUser]) {
      const result = await queryAs(user, `select id from public.surveys where id = $1`, [
        v2SurveyId,
      ]);
      expect(result.rowCount).toBe(0);
    }
  });

  it("closes membership tables to client DML and keeps event history append-only", async () => {
    expect(
      await expectRejected(
        contributor,
        `update public.session_memberships set role = 'viewer'
          where survey_id = $1 and participant_id = $2`,
        [v2SurveyId, contributorParticipant],
      ),
    ).toBe("42501");
    const event = await admin.query<{ id: string }>(
      `select id from public.session_membership_events where survey_id = $1 limit 1`,
      [v2SurveyId],
    );
    expect(
      await expectRejected(
        contributor,
        `update public.session_membership_events set reason = 'rewrite' where id = $1`,
        [event.rows[0].id],
      ),
    ).toBe("42501");
  });

  it("serializes concurrent membership changes into unique monotonic generations", async () => {
    const target = await createTestUser("membership-race");
    extraUsers.push(target);
    const targetId = await participantId(target);
    const results = await Promise.allSettled([
      grantMembership(targetId, "viewer"),
      grantMembership(targetId, "contributor"),
    ]);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    const { rows } = await admin.query<{ generation: string }>(
      `select generation from public.session_membership_events
        where survey_id = $1 and participant_id = $2 order by generation`,
      [v2SurveyId, targetId],
    );
    expect(rows.map((row) => Number(row.generation))).toEqual([1, 2]);
  });

  it("denies new writes and membership grants after Session end while retaining reads", async () => {
    const endedSurvey = (
      await queryAs<{ id: string }>(
        leader,
        `select public.create_official_survey(
           $1, $2, null, now(), 'Asia/Tokyo', null, null, 'ended', gen_random_uuid()
         ) as id`,
        [programId, siteId],
      )
    ).rows[0].id;
    await endOfficialSession(leader, endedSurvey);
    expect(
      await expectRejected(leader, `insert into public.observations (survey_id) values ($1)`, [
        endedSurvey,
      ]),
    ).toBe("42501");
    expect(
      await expectRejected(
        leader,
        `select public.grant_session_membership($1, $2, 'contributor', null, null, 'late')`,
        [endedSurvey, outsiderParticipant],
      ),
    ).toBe("23514");
    expect(
      (await queryAs(leader, `select id from public.surveys where id = $1`, [endedSurvey]))
        .rowCount,
    ).toBe(1);
    expect(
      await expectRejected(leader, `update public.surveys set ended_at = null where id = $1`, [
        endedSurvey,
      ]),
    ).toBe("23514");
  });
});

describe("version-exclusive RLS and cutover", () => {
  it("keeps direct-created Surveys on v1 with legacy owner access", async () => {
    const legacySite = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.sites (name) values ('legacy') returning id`,
      )
    ).rows[0].id;
    const legacy = await queryAs<{
      id: string;
      authz_version: number;
      creator_participant_id: string;
    }>(
      leader,
      `insert into public.surveys (site_id)
       values ($1) returning id, authz_version, creator_participant_id`,
      [legacySite],
    );
    expect(legacy.rows[0]).toMatchObject({
      authz_version: 1,
      creator_participant_id: leaderParticipant,
    });
    expect(
      (await queryAs(leader, `select id from public.surveys where id = $1`, [legacy.rows[0].id]))
        .rowCount,
    ).toBe(1);
  });

  it("prevents direct authz changes, unknown versions, and v2 downgrade", async () => {
    expect(["42501", "23514"]).toContain(
      await expectRejected(leader, `update public.surveys set authz_version = 1 where id = $1`, [
        v2SurveyId,
      ]),
    );
    const unknown = await admin
      .query(`update public.surveys set authz_version = 3 where id = $1`, [v2SurveyId])
      .then(() => "not-rejected")
      .catch((error: { code?: string }) => error.code);
    expect(["42501", "23514"]).toContain(unknown);
    expect(["23503", "23514"]).toContain(
      await expectRejected(leader, `update public.surveys set program_id = $2 where id = $1`, [
        v2SurveyId,
        randomUUID(),
      ]),
    );
  });

  it("has no legacy-owner OR bypass after an owner membership is revoked", async () => {
    const isolatedProgram = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('owner bypass', 'owner bypass test') as id`,
      )
    ).rows[0].id;
    await queryAs(
      administrator,
      `select public.grant_program_leader($1, $2, null, 'owner bypass leader')`,
      [isolatedProgram, outsiderParticipant],
    );
    const isolatedSite = (
      await queryAs<{ id: string }>(outsider, `select public.create_site_v2('owner bypass') as id`)
    ).rows[0].id;
    const survey = (
      await queryAs<{ id: string }>(
        outsider,
        `select public.create_official_survey(
           $1, $2, null, now(), 'Asia/Tokyo', null, null, null, gen_random_uuid()
         ) as id`,
        [isolatedProgram, isolatedSite],
      )
    ).rows[0].id;
    await queryAs(
      outsider,
      `select public.revoke_session_membership($1, $2, 'remove creator membership')`,
      [survey, outsiderParticipant],
    );
    expect(
      (await queryAs(outsider, `select id from public.surveys where id = $1`, [survey])).rowCount,
    ).toBe(0);
    expect(
      await expectRejected(outsider, `insert into public.observations (survey_id) values ($1)`, [
        survey,
      ]),
    ).toBe("42501");
  });

  it("does not let membership on another Survey authorize direct child access", async () => {
    expect(
      (await queryAs(viewer, `select id from public.observations where id = $1`, [v2ObservationId]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(contributor, `select id from public.observations where id=$1`, [
          v2ObservationId,
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await queryAs(outsider, `select id from public.observations where id = $1`, [
          v2ObservationId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("performs an authorized one-way v1 to v2 cutover and rejects repeat/unauthorized attempts", async () => {
    const cutoverSite = (
      await queryAs<{ id: string }>(leader, `select public.create_site_v2('cutover') as id`)
    ).rows[0].id;
    const survey = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [cutoverSite],
      )
    ).rows[0].id;
    await queryAs(leader, `insert into public.observations (survey_id) values ($1)`, [survey]);
    expect(
      await expectRejected(
        outsider,
        `select public.upgrade_survey_authorization($1, $2, 'unauthorized')`,
        [survey, programId],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        leader,
        `select public.upgrade_survey_authorization($1, $2, 'missing program')`,
        [survey, randomUUID()],
      ),
    ).toBe("23514");
    await queryAs(
      leader,
      `select public.upgrade_survey_authorization($1, $2, 'authorized cutover')`,
      [survey, programId],
    );
    const state = await admin.query<{ authz_version: number; program_id: string }>(
      `select authz_version, program_id from public.surveys where id = $1`,
      [survey],
    );
    expect(state.rows).toEqual([{ authz_version: 2, program_id: programId }]);
    expect(
      await expectRejected(leader, `select public.upgrade_survey_authorization($1, $2, 'repeat')`, [
        survey,
        programId,
      ]),
    ).toBe("23514");
  });

  it("serializes cutover against a v1 write and rechecks the post-lock version", async () => {
    const raceSite = (
      await queryAs<{ id: string }>(leader, `select public.create_site_v2('race') as id`)
    ).rows[0].id;
    const survey = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [raceSite],
      )
    ).rows[0].id;
    const cutover = await admin.connect();
    const writer = await admin.connect();
    try {
      await cutover.query("begin");
      await cutover.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({
          sub: leader.id,
          role: "authenticated",
          aud: "authenticated",
          is_anonymous: false,
        }),
      ]);
      await cutover.query("set local role authenticated");
      await cutover.query(`select public.upgrade_survey_authorization($1, $2, 'race cutover')`, [
        survey,
        programId,
      ]);
      await cutover.query(
        `select public.revoke_session_membership($1, $2, 'prove post-lock recheck')`,
        [survey, leaderParticipant],
      );

      await writer.query("begin");
      await writer.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({
          sub: leader.id,
          role: "authenticated",
          aud: "authenticated",
          is_anonymous: false,
        }),
      ]);
      await writer.query("set local role authenticated");
      let pendingWriteSettled = false;
      const pendingWriteResult = writer
        .query(`insert into public.observations (survey_id, notes) values ($1, 'started as v1')`, [
          survey,
        ])
        .then(
          () => {
            pendingWriteSettled = true;
            return { ok: true as const };
          },
          (error: { code?: string }) => {
            pendingWriteSettled = true;
            return { ok: false as const, code: error.code };
          },
        );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(pendingWriteSettled).toBe(false);
      await cutover.query("commit");
      await expect(pendingWriteResult).resolves.toEqual({ ok: false, code: "42501" });
      await writer.query("rollback");
    } finally {
      await cutover.query("rollback").catch(() => undefined);
      await writer.query("rollback").catch(() => undefined);
      cutover.release();
      writer.release();
    }
  });
});

describe("v2 media containment and identity fail-closed", () => {
  it("preserves v1 media but denies v2 relational media access and creation", async () => {
    expect(
      await expectRejected(
        contributor,
        `insert into public.media_assets (
           observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes
         ) values ($1, $2, 'image', $3, 'image/jpeg', 10)`,
        [
          v2ObservationId,
          randomUUID(),
          `${contributor.id}/observations/${v2ObservationId}/blocked.jpg`,
        ],
      ),
    ).toBe("42501");
    expect(
      (
        await queryAs(contributor, `select id from public.media_assets where observation_id = $1`, [
          v2ObservationId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("rejects cutover when any legacy media exists", async () => {
    const mediaSite = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.sites (name) values ('media cutover') returning id`,
      )
    ).rows[0].id;
    const survey = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [mediaSite],
      )
    ).rows[0].id;
    const observation = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.observations (survey_id) values ($1) returning id`,
        [survey],
      )
    ).rows[0].id;
    await queryAs(
      leader,
      `insert into public.media_assets (
         observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes
       ) values ($1, $2, 'image', $3, 'image/jpeg', 10)`,
      [observation, randomUUID(), `${leader.id}/observations/${observation}/legacy.jpg`],
    );
    expect(
      await expectRejected(
        leader,
        `select public.upgrade_survey_authorization($1, $2, 'unsafe media')`,
        [survey, programId],
      ),
    ).toBe("23514");
  });

  it("denies RLS after binding revocation without relying on JWT membership claims", async () => {
    const revoked = await createTestUser("binding-revoked-member");
    extraUsers.push(revoked);
    const participant = await participantId(revoked);
    await grantMembership(participant, "viewer");
    await admin.query(
      `update public.participant_auth_bindings
          set revoked_at = now(), revoke_reason = 'test revocation'
        where participant_id = $1 and revoked_at is null`,
      [participant],
    );
    const result = await queryAs(
      revoked,
      `select id from public.surveys where id = $1`,
      [v2SurveyId],
      { session_membership_role: "contributor" },
    );
    expect(result.rowCount).toBe(0);
  });

  it("uses one version-exclusive client policy per command and removes legacy owner policy names", async () => {
    const { rows } = await admin.query<{ tablename: string; policyname: string; cmd: string }>(
      `select tablename, policyname, cmd
         from pg_policies
        where schemaname = 'public'
          and tablename = any($1::text[])
          and roles && array['public','anon','authenticated']::name[]
        order by tablename, cmd, policyname`,
      [
        [
          "surveys",
          "observations",
          "media_assets",
          "media_metadata_extractions",
          "media_derivatives",
          "place_change_events",
          "observation_time_change_events",
        ],
      ],
    );
    expect(rows.some((row) => row.policyname.endsWith("_own"))).toBe(false);
    const perCommand = new Map<string, number>();
    for (const row of rows) {
      const key = `${row.tablename}:${row.cmd}`;
      perCommand.set(key, (perCommand.get(key) ?? 0) + 1);
    }
    expect([...perCommand.values()].every((count) => count === 1)).toBe(true);
  });
});
