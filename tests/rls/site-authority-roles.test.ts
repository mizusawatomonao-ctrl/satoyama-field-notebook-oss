import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

let administrator: TestUser;
let siteOwner: TestUser;
let viewer: TestUser;
let secondSteward: TestUser;
let outsider: TestUser;
let programLeader: TestUser;
let sessionMember: TestUser;
let changeTarget: TestUser;
let revokedTarget: TestUser;
let expiringTarget: TestUser;
let raceTarget: TestUser;
let disabledTarget: TestUser;
let guest: TestUser;

let administratorParticipant: string;
let siteOwnerParticipant: string;
let viewerParticipant: string;
let secondStewardParticipant: string;
let outsiderParticipant: string;
let programLeaderParticipant: string;
let sessionMemberParticipant: string;
let changeTargetParticipant: string;
let revokedTargetParticipant: string;
let expiringTargetParticipant: string;
let raceTargetParticipant: string;
let disabledTargetParticipant: string;
let guestParticipant: string;

let v1SiteId: string;
let v1LocationId: string;
let v2SiteId: string;
let v2LocationId: string;
let ownerFallbackSiteId: string;
let archivedV2SiteId: string;
let attachedLegacySurveyId: string;
let unrelatedV2SurveyId: string;
let initialViewerGeneration: number;
let initialStewardGeneration: number;

const allUsers: TestUser[] = [];

async function participantId(user: TestUser): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `select id from public.participants where legacy_profile_id = $1`,
    [user.id],
  );
  return rows[0].id;
}

async function createAnonymousGuest(): Promise<{ user: TestUser; participantId: string }> {
  const user: TestUser = {
    id: randomUUID(),
    email: `site-role-guest-${randomUUID().slice(0, 8)}@rls-test.local`,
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
    const participant = await client.query<{ id: string }>(
      `insert into public.participants (origin_kind, current_kind, status)
       values ('guest', 'guest', 'active') returning id`,
    );
    await client.query(
      `insert into public.participant_auth_bindings (
         auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
       ) values ($1, $1, $2, 'anonymous', 1)`,
      [user.id, participant.rows[0].id],
    );
    await client.query("commit");
    allUsers.push(user);
    return { user, participantId: participant.rows[0].id };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function createSite(user: TestUser, name: string, archived = false): Promise<string> {
  const { rows } = await queryAs<{ id: string }>(
    user,
    `insert into public.sites (name, archived_at)
     values ($1, case when $2 then now() else null end) returning id`,
    [name, archived],
  );
  return rows[0].id;
}

async function makeV2Fixture(siteId: string, initialStewardParticipantId: string): Promise<void> {
  const client = await admin.connect();
  const correlationId = randomUUID();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(`update public.sites set authz_version = 2 where id = $1`, [siteId]);
    await client.query("set local session_replication_role = 'origin'");
    await client.query(
      `insert into public.site_roles (
         site_id, participant_id, role, status, generation,
         granted_by_participant_id, grant_reason
       ) values ($1, $2, 'steward', 'active', 1, $2, 'controlled_v2_test_fixture')`,
      [siteId, initialStewardParticipantId],
    );
    await client.query(
      `insert into public.site_role_events (
         site_id, participant_id, action, role_after, status_after,
         valid_from, generation, actor_participant_id, reason, correlation_id
       ) select site_id, participant_id, 'granted', role, status,
                valid_from, generation, $2, 'controlled_v2_test_fixture', $3
           from public.site_roles
          where site_id = $1 and participant_id = $2`,
      [siteId, initialStewardParticipantId, correlationId],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function grantSiteRole(
  actor: TestUser,
  siteId: string,
  targetParticipantId: string,
  role: "viewer" | "steward",
  validUntil: string | null = null,
  reason = "site role test grant",
  correlationId: string | null = null,
): Promise<number> {
  const { rows } = await queryAs<{ generation: string }>(
    actor,
    `select public.grant_site_role($1, $2, $3, $4, $5, $6) as generation`,
    [siteId, targetParticipantId, role, validUntil, reason, correlationId],
  );
  return Number(rows[0].generation);
}

async function revokeSiteRole(
  actor: TestUser,
  siteId: string,
  targetParticipantId: string,
  reason = "site role test revoke",
  correlationId: string | null = null,
): Promise<number> {
  const { rows } = await queryAs<{ generation: string }>(
    actor,
    `select public.revoke_site_role($1, $2, $3, $4) as generation`,
    [siteId, targetParticipantId, reason, correlationId],
  );
  return Number(rows[0].generation);
}

async function hasActiveSiteRole(siteId: string, participantIdValue: string): Promise<boolean> {
  const { rows } = await admin.query<{ active: boolean }>(
    `select private.has_active_site_role($1, $2) as active`,
    [siteId, participantIdValue],
  );
  return rows[0].active;
}

async function isActiveSiteSteward(siteId: string, participantIdValue: string): Promise<boolean> {
  const { rows } = await admin.query<{ active: boolean }>(
    `select private.is_active_site_steward($1, $2) as active`,
    [siteId, participantIdValue],
  );
  return rows[0].active;
}

async function beginAsUser(client: PoolClient, user: TestUser): Promise<void> {
  await client.query("begin");
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [
    JSON.stringify({
      sub: user.id,
      role: "authenticated",
      aud: "authenticated",
      is_anonymous: false,
    }),
  ]);
  await client.query("set local role authenticated");
}

beforeAll(async () => {
  administrator = await createTestUser("site-role-administrator");
  siteOwner = await createTestUser("site-role-owner");
  viewer = await createTestUser("site-role-viewer");
  secondSteward = await createTestUser("site-role-second-steward");
  outsider = await createTestUser("site-role-outsider");
  programLeader = await createTestUser("site-role-program-leader");
  sessionMember = await createTestUser("site-role-session-member");
  changeTarget = await createTestUser("site-role-change-target");
  revokedTarget = await createTestUser("site-role-revoked-target");
  expiringTarget = await createTestUser("site-role-expiring-target");
  raceTarget = await createTestUser("site-role-race-target");
  disabledTarget = await createTestUser("site-role-disabled-target");
  allUsers.push(
    administrator,
    siteOwner,
    viewer,
    secondSteward,
    outsider,
    programLeader,
    sessionMember,
    changeTarget,
    revokedTarget,
    expiringTarget,
    raceTarget,
    disabledTarget,
  );
  ({ user: guest, participantId: guestParticipant } = await createAnonymousGuest());

  [
    administratorParticipant,
    siteOwnerParticipant,
    viewerParticipant,
    secondStewardParticipant,
    outsiderParticipant,
    programLeaderParticipant,
    sessionMemberParticipant,
    changeTargetParticipant,
    revokedTargetParticipant,
    expiringTargetParticipant,
    raceTargetParticipant,
    disabledTargetParticipant,
  ] = await Promise.all(
    [
      administrator,
      siteOwner,
      viewer,
      secondSteward,
      outsider,
      programLeader,
      sessionMember,
      changeTarget,
      revokedTarget,
      expiringTarget,
      raceTarget,
      disabledTarget,
    ].map(participantId),
  );

  await admin.query(`select private.bootstrap_global_administrator($1, $2)`, [
    administratorParticipant,
    "S1.2 test bootstrap",
  ]);
  await admin.query(`update public.participants set status = 'disabled' where id = $1`, [
    disabledTargetParticipant,
  ]);

  v1SiteId = await createSite(siteOwner, "S1.2 v1 Site");
  v1LocationId = (
    await queryAs<{ id: string }>(
      siteOwner,
      `insert into public.locations (site_id, name) values ($1, 'S1.2 v1 Location') returning id`,
      [v1SiteId],
    )
  ).rows[0].id;
  await admin.query(
    `insert into public.site_roles (
       site_id, participant_id, role, status, generation,
       granted_by_participant_id, grant_reason
     ) values ($1, $2, 'viewer', 'active', 1, $3, 'v1_non_authorizing_fixture')`,
    [v1SiteId, outsiderParticipant, siteOwnerParticipant],
  );
  await admin.query(
    `insert into public.site_role_events (
       site_id, participant_id, action, role_after, status_after,
       valid_from, generation, actor_participant_id, reason, correlation_id
     ) select site_id, participant_id, 'granted', role, status,
              valid_from, generation, $3, 'v1_non_authorizing_fixture', $4
         from public.site_roles where site_id = $1 and participant_id = $2`,
    [v1SiteId, outsiderParticipant, siteOwnerParticipant, randomUUID()],
  );

  v2SiteId = await createSite(siteOwner, "S1.2 controlled v2 Site");
  v2LocationId = (
    await queryAs<{ id: string }>(
      siteOwner,
      `insert into public.locations (site_id, name) values ($1, 'S1.2 controlled v2 Location') returning id`,
      [v2SiteId],
    )
  ).rows[0].id;
  attachedLegacySurveyId = (
    await queryAs<{ id: string }>(
      siteOwner,
      `insert into public.surveys (site_id) values ($1) returning id`,
      [v2SiteId],
    )
  ).rows[0].id;
  await makeV2Fixture(v2SiteId, siteOwnerParticipant);

  ownerFallbackSiteId = await createSite(outsider, "S1.2 owner fallback denial Site");
  await makeV2Fixture(ownerFallbackSiteId, siteOwnerParticipant);

  archivedV2SiteId = await createSite(siteOwner, "S1.2 archived v2 Site", true);
  await makeV2Fixture(archivedV2SiteId, siteOwnerParticipant);
  await admin.query(
    `insert into public.site_roles (
       site_id, participant_id, role, status, generation,
       granted_by_participant_id, grant_reason
     ) values ($1, $2, 'steward', 'active', 1, $2, 'archived multi-steward fixture')`,
    [archivedV2SiteId, secondStewardParticipant],
  );
  await admin.query(
    `insert into public.site_role_events (
       site_id, participant_id, action, role_after, status_after,
       valid_from, generation, actor_participant_id, reason, correlation_id
     ) select site_id, participant_id, 'granted', role, status,
              valid_from, generation, $2, 'archived multi-steward fixture', $3
         from public.site_roles
        where site_id = $1 and participant_id = $2`,
    [archivedV2SiteId, secondStewardParticipant, randomUUID()],
  );

  initialViewerGeneration = await grantSiteRole(siteOwner, v2SiteId, viewerParticipant, "viewer");
  initialStewardGeneration = await grantSiteRole(
    siteOwner,
    v2SiteId,
    secondStewardParticipant,
    "steward",
  );

  const programId = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S1.2 separation', 'S1.2 separation fixture') as id`,
    )
  ).rows[0].id;
  await queryAs(
    administrator,
    `select public.grant_program_leader($1, $2, null, 'S1.2 program leader fixture')`,
    [programId, programLeaderParticipant],
  );
  const sessionSiteId = (
    await queryAs<{ id: string }>(
      programLeader,
      `select public.create_site_v2('S1.2 unrelated Session Site') as id`,
    )
  ).rows[0].id;
  unrelatedV2SurveyId = (
    await queryAs<{ id: string }>(
      programLeader,
      `select public.create_official_survey(
         $1, $2, null, now(), 'Asia/Tokyo', null, null, null, gen_random_uuid()
       ) as id`,
      [programId, sessionSiteId],
    )
  ).rows[0].id;
  await grantSiteRole(programLeader, sessionSiteId, siteOwnerParticipant, "steward");
  await revokeSiteRole(siteOwner, sessionSiteId, programLeaderParticipant);
  await queryAs(
    programLeader,
    `select public.grant_session_membership($1, $2, 'viewer', null, null, 'S1.2 member')`,
    [unrelatedV2SurveyId, sessionMemberParticipant],
  );
}, 120_000);

afterAll(async () => {
  await deleteTestUsers(allUsers);
  await closeDb();
});

describe("v1 Site regression", () => {
  it("keeps v1 Site access legacy-owner-only even when another participant has a Site role", async () => {
    expect(
      (await queryAs(siteOwner, `select id from public.sites where id = $1`, [v1SiteId])).rowCount,
    ).toBe(1);
    expect(
      (await queryAs(outsider, `select id from public.sites where id = $1`, [v1SiteId])).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(guest, `select id from public.sites where id = $1`, [v1SiteId], {
          is_anonymous: true,
        })
      ).rowCount,
    ).toBe(0);
    expect(await hasActiveSiteRole(v1SiteId, outsiderParticipant)).toBe(false);
    const safeCatalog = await queryAs<{ site: { id: string } }>(
      outsider,
      `select public.list_accessible_sites_safe() as site`,
    );
    expect(safeCatalog.rows.some(({ site }) => site.id === v1SiteId)).toBe(false);
  });

  it("preserves v1 Location owner-derived behavior", async () => {
    expect(
      (await queryAs(siteOwner, `select id from public.locations where id = $1`, [v1LocationId]))
        .rowCount,
    ).toBe(1);
    expect(
      (await queryAs(outsider, `select id from public.locations where id = $1`, [v1LocationId]))
        .rowCount,
    ).toBe(0);
  });
});

describe("v2 base-table fail-closed boundary", () => {
  it("does not fall back to owner_id for a v2 Site", async () => {
    expect(
      (await queryAs(outsider, `select id from public.sites where id = $1`, [ownerFallbackSiteId]))
        .rowCount,
    ).toBe(0);
    expect(await hasActiveSiteRole(ownerFallbackSiteId, outsiderParticipant)).toBe(false);
  });

  it("does not expose v2 Site or Location base rows to viewer or steward roles", async () => {
    for (const actor of [viewer, siteOwner, secondSteward]) {
      expect(
        (await queryAs(actor, `select id from public.sites where id = $1`, [v2SiteId])).rowCount,
      ).toBe(0);
      expect(
        (await queryAs(actor, `select id from public.locations where id = $1`, [v2LocationId]))
          .rowCount,
      ).toBe(0);
    }
    expect(await hasActiveSiteRole(v2SiteId, viewerParticipant)).toBe(true);
    expect(await isActiveSiteSteward(v2SiteId, siteOwnerParticipant)).toBe(true);
    expect(await isActiveSiteSteward(v2SiteId, secondStewardParticipant)).toBe(true);
  });

  it("denies v2 base rows to no-role, Program, Session, and global-admin authority", async () => {
    for (const actor of [outsider, programLeader, sessionMember, administrator]) {
      expect(
        (await queryAs(actor, `select id from public.sites where id = $1`, [v2SiteId])).rowCount,
      ).toBe(0);
      expect(
        (await queryAs(actor, `select id from public.locations where id = $1`, [v2LocationId]))
          .rowCount,
      ).toBe(0);
    }
    expect(await hasActiveSiteRole(v2SiteId, programLeaderParticipant)).toBe(false);
    expect(await hasActiveSiteRole(v2SiteId, sessionMemberParticipant)).toBe(false);
    expect(await hasActiveSiteRole(v2SiteId, administratorParticipant)).toBe(false);
  });

  it("does not allow role holders to mutate v2 base rows directly", async () => {
    expect(
      (
        await queryAs(viewer, `update public.sites set name = 'viewer write' where id = $1`, [
          v2SiteId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(
          secondSteward,
          `update public.sites set name = 'steward write' where id = $1`,
          [v2SiteId],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      await expectRejected(
        secondSteward,
        `insert into public.locations (site_id, name) values ($1, 'blocked')`,
        [v2SiteId],
      ),
    ).toBe("42501");
  });
});

describe("Site role administration", () => {
  it("lets an active steward grant viewer and steward roles", async () => {
    expect(initialViewerGeneration).toBe(1);
    expect(initialStewardGeneration).toBe(1);
    const { rows } = await admin.query<{
      participant_id: string;
      role: string;
      status: string;
      generation: string;
    }>(
      `select participant_id, role, status, generation
         from public.site_roles
        where site_id = $1 and participant_id = any($2::uuid[])
        order by participant_id`,
      [v2SiteId, [viewerParticipant, secondStewardParticipant]],
    );
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          participant_id: viewerParticipant,
          role: "viewer",
          status: "active",
          generation: "1",
        },
        {
          participant_id: secondStewardParticipant,
          role: "steward",
          status: "active",
          generation: "1",
        },
      ]),
    );
  });

  it("denies administration by viewer, no-role, Program, Session, and global-admin actors", async () => {
    for (const actor of [viewer, outsider, programLeader, sessionMember, administrator]) {
      expect(
        await expectRejected(
          actor,
          `select public.grant_site_role($1, $2, 'viewer', null, 'forged grant')`,
          [v2SiteId, changeTargetParticipant],
        ),
      ).toBe("42501");
    }
  });

  it("rejects Guest and inactive Account targets", async () => {
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'viewer', null, 'guest target')`,
        [v2SiteId, guestParticipant],
      ),
    ).toBe("22023");
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'viewer', null, 'disabled target')`,
        [v2SiteId, disabledTargetParticipant],
      ),
    ).toBe("22023");
  });

  it("requires reason and enforces steward/viewer expiry rules", async () => {
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'viewer', null, '   ')`,
        [v2SiteId, changeTargetParticipant],
      ),
    ).toBe("22023");
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'steward', now() + interval '1 hour', 'bad expiry')`,
        [v2SiteId, changeTargetParticipant],
      ),
    ).toBe("22023");
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'viewer', now() - interval '1 second', 'past expiry')`,
        [v2SiteId, changeTargetParticipant],
      ),
    ).toBe("22023");
  });

  it("accepts future viewer expiry and denies it immediately after server-time expiry", async () => {
    const expiry = new Date(Date.now() + 1_500).toISOString();
    expect(
      await grantSiteRole(
        siteOwner,
        v2SiteId,
        expiringTargetParticipant,
        "viewer",
        expiry,
        "short viewer grant",
      ),
    ).toBe(1);
    expect(await hasActiveSiteRole(v2SiteId, expiringTargetParticipant)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_700));
    expect(await hasActiveSiteRole(v2SiteId, expiringTargetParticipant)).toBe(false);
  });

  it("revokes viewer authority immediately and rejects an already-revoked retry", async () => {
    expect(await grantSiteRole(siteOwner, v2SiteId, revokedTargetParticipant, "viewer")).toBe(1);
    expect(await hasActiveSiteRole(v2SiteId, revokedTargetParticipant)).toBe(true);
    expect(await revokeSiteRole(siteOwner, v2SiteId, revokedTargetParticipant)).toBe(2);
    expect(await hasActiveSiteRole(v2SiteId, revokedTargetParticipant)).toBe(false);
    expect(
      await expectRejected(
        siteOwner,
        `select public.revoke_site_role($1, $2, 'retry revoked role')`,
        [v2SiteId, revokedTargetParticipant],
      ),
    ).toBe("P0002");
  });

  it("increments generation monotonically and writes one unique event per generation", async () => {
    expect(await grantSiteRole(siteOwner, v2SiteId, changeTargetParticipant, "viewer")).toBe(1);
    expect(await grantSiteRole(siteOwner, v2SiteId, changeTargetParticipant, "steward")).toBe(2);
    expect(await revokeSiteRole(siteOwner, v2SiteId, changeTargetParticipant)).toBe(3);

    const { rows } = await admin.query<{ generation: string; action: string }>(
      `select generation, action
         from public.site_role_events
        where site_id = $1 and participant_id = $2
        order by generation`,
      [v2SiteId, changeTargetParticipant],
    );
    expect(rows).toEqual([
      { generation: "1", action: "granted" },
      { generation: "2", action: "role_changed" },
      { generation: "3", action: "revoked" },
    ]);

    await expect(
      admin.query(
        `insert into public.site_role_events (
           site_id, participant_id, action, role_after, status_after,
           valid_from, generation, actor_participant_id, reason, correlation_id
         ) values ($1, $2, 'granted', 'viewer', 'active', now(), 3, $3, 'duplicate', $4)`,
        [v2SiteId, changeTargetParticipant, siteOwnerParticipant, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("rejects new grants on archived v2 Sites", async () => {
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'viewer', null, 'archived grant')`,
        [archivedV2SiteId, outsiderParticipant],
      ),
    ).toBe("23514");
  });

  it("allows archived multi-steward revocation but preserves the last-steward invariant", async () => {
    expect(await isActiveSiteSteward(archivedV2SiteId, siteOwnerParticipant)).toBe(true);
    expect(await isActiveSiteSteward(archivedV2SiteId, secondStewardParticipant)).toBe(true);

    expect(
      await revokeSiteRole(
        secondSteward,
        archivedV2SiteId,
        siteOwnerParticipant,
        "archive revoke one steward",
      ),
    ).toBe(2);
    expect(await isActiveSiteSteward(archivedV2SiteId, siteOwnerParticipant)).toBe(false);
    expect(await isActiveSiteSteward(archivedV2SiteId, secondStewardParticipant)).toBe(true);

    expect(
      await expectRejected(
        secondSteward,
        `select public.revoke_site_role($1, $2, 'archive self revoke last steward')`,
        [archivedV2SiteId, secondStewardParticipant],
      ),
    ).toBe("23514");
  });

  it("prevents steward role change or self-revoke from removing the last active steward", async () => {
    expect(
      await expectRejected(
        siteOwner,
        `select public.grant_site_role($1, $2, 'viewer', null, 'remove only steward')`,
        [ownerFallbackSiteId, siteOwnerParticipant],
      ),
    ).toBe("23514");

    expect(await revokeSiteRole(siteOwner, v2SiteId, secondStewardParticipant)).toBe(2);
    expect(
      await expectRejected(
        siteOwner,
        `select public.revoke_site_role($1, $2, 'self remove last steward')`,
        [v2SiteId, siteOwnerParticipant],
      ),
    ).toBe("23514");

    expect(await grantSiteRole(siteOwner, v2SiteId, secondStewardParticipant, "steward")).toBe(3);
  });

  it("keeps event history append-only and authority tables closed to direct client DML", async () => {
    const event = await admin.query<{ id: string }>(
      `select id from public.site_role_events where site_id = $1 limit 1`,
      [v2SiteId],
    );
    await expect(
      admin.query(`update public.site_role_events set reason = 'rewrite' where id = $1`, [
        event.rows[0].id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });

    const statements: Array<[string, unknown[]]> = [
      [`select * from public.site_roles`, []],
      [
        `insert into public.site_roles (
           site_id, participant_id, role, generation, granted_by_participant_id, grant_reason
         ) values ($1, $2, 'viewer', 1, $3, 'forged')`,
        [v2SiteId, raceTargetParticipant, viewerParticipant],
      ],
      [
        `update public.site_roles set role = 'steward'
          where site_id = $1 and participant_id = $2`,
        [v2SiteId, viewerParticipant],
      ],
      [`delete from public.site_roles where site_id = $1`, [v2SiteId]],
      [`select * from public.site_role_events`, []],
      [
        `insert into public.site_role_events (
           site_id, participant_id, action, role_after, status_after,
           valid_from, generation, actor_participant_id, reason, correlation_id
         ) values ($1, $2, 'granted', 'viewer', 'active', now(), 99, $3, 'forged', $4)`,
        [v2SiteId, raceTargetParticipant, viewerParticipant, randomUUID()],
      ],
      [`update public.site_role_events set reason = 'forged' where id = $1`, [event.rows[0].id]],
      [`delete from public.site_role_events where id = $1`, [event.rows[0].id]],
    ];
    for (const [statement, params] of statements) {
      expect(await expectRejected(viewer, statement, params)).toBe("42501");
    }
    expect(await expectRejected(null, `select * from public.site_roles`)).toBe("42501");
    expect(await expectRejected(null, `select * from public.site_role_events`)).toBe("42501");
  });
});

describe("authority-domain separation", () => {
  it("does not let Site viewer or steward roles read an attached legacy Survey", async () => {
    expect(
      (
        await queryAs(viewer, `select id from public.surveys where id = $1`, [
          attachedLegacySurveyId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(secondSteward, `select id from public.surveys where id = $1`, [
          attachedLegacySurveyId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("does not derive Site roles from Program, Session, or global administration", async () => {
    expect(
      (
        await queryAs(sessionMember, `select id from public.surveys where id = $1`, [
          unrelatedV2SurveyId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(sessionMember, `select public.get_session_viewer_safe($1)`, [
          unrelatedV2SurveyId,
        ])
      ).rowCount,
    ).toBe(1);
    expect(await hasActiveSiteRole(v2SiteId, programLeaderParticipant)).toBe(false);
    expect(await hasActiveSiteRole(v2SiteId, sessionMemberParticipant)).toBe(false);
    expect(await hasActiveSiteRole(v2SiteId, administratorParticipant)).toBe(false);
    for (const actor of [programLeader, sessionMember, administrator]) {
      const catalog = await queryAs(actor, `select public.list_accessible_sites_safe()`);
      expect(catalog.rowCount).toBe(0);
      expect(
        await expectRejected(actor, `select public.get_site_safe_catalog($1)`, [v2SiteId]),
      ).toBe("42501");
    }
  });

  it("does not open S1.1 protected storage to Site roles", async () => {
    for (const actor of [viewer, secondSteward]) {
      expect(await expectRejected(actor, `select * from private.site_sensitive_details`)).toBe(
        "42501",
      );
      expect(await expectRejected(actor, `select * from private.location_sensitive_details`)).toBe(
        "42501",
      );
    }
  });
});

describe("Site authority concurrency", () => {
  it("rechecks steward authority after the Site lock and rejects a stale grant", async () => {
    const revoker = await admin.connect();
    const staleActor = await admin.connect();
    try {
      await beginAsUser(revoker, secondSteward);
      await revoker.query(`select public.revoke_site_role($1, $2, 'concurrent revoke')`, [
        v2SiteId,
        siteOwnerParticipant,
      ]);

      await beginAsUser(staleActor, siteOwner);
      let staleGrantSettled = false;
      const staleGrant = staleActor
        .query(`select public.grant_site_role($1, $2, 'viewer', null, 'stale concurrent grant')`, [
          v2SiteId,
          raceTargetParticipant,
        ])
        .then(
          () => {
            staleGrantSettled = true;
            return { ok: true as const };
          },
          (error: { code?: string }) => {
            staleGrantSettled = true;
            return { ok: false as const, code: error.code };
          },
        );

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(staleGrantSettled).toBe(false);
      await revoker.query("commit");
      await expect(staleGrant).resolves.toEqual({ ok: false, code: "42501" });
      await staleActor.query("rollback");

      expect(await hasActiveSiteRole(v2SiteId, raceTargetParticipant)).toBe(false);
      expect(await isActiveSiteSteward(v2SiteId, siteOwnerParticipant)).toBe(false);
      expect(await isActiveSiteSteward(v2SiteId, secondStewardParticipant)).toBe(true);
    } finally {
      await revoker.query("rollback").catch(() => undefined);
      await staleActor.query("rollback").catch(() => undefined);
      revoker.release();
      staleActor.release();
    }
  });
});
