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

const users: TestUser[] = [];
let administrator: TestUser;
let owner: TestUser;
let leaderViewer: TestUser;
let leaderSteward: TestUser;
let leaderOnly: TestUser;
let viewerOnly: TestUser;
let contributor: TestUser;
let outsider: TestUser;
let guest: TestUser;
let program: string;
let site: string;
let location: string;
let secondLocation: string;
let foreignLocation: string;
let archivedLocation: string;
let v1Site: string;
let archivedSite: string;
let session: string;
const participant = new Map<string, string>();

const createOfficial =
  "select public.create_official_survey($1,$2,$3,null,null,null,null,null,gen_random_uuid()) id";

async function participantId(user: TestUser) {
  return (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [user.id],
    )
  ).rows[0].id;
}

async function createSite(user: TestUser, name: string) {
  return (await queryAs<{ id: string }>(user, `select public.create_site_v2($1) id`, [name]))
    .rows[0].id;
}

async function createLocation(siteId: string, name: string) {
  return (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,null,'area',null,$2) id`,
      [siteId, name],
    )
  ).rows[0].id;
}

async function grantSiteRole(user: TestUser, siteId: string, role: "viewer" | "steward") {
  await queryAs(owner, `select public.grant_site_role($1,$2,$3,null,'S2.1 fixture')`, [
    siteId,
    participant.get(user.id),
    role,
  ]);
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

beforeAll(async () => {
  [
    administrator,
    owner,
    leaderViewer,
    leaderSteward,
    leaderOnly,
    viewerOnly,
    contributor,
    outsider,
  ] = await Promise.all(
    [
      "admin",
      "owner",
      "leader-viewer",
      "leader-steward",
      "leader-only",
      "viewer-only",
      "contributor",
      "outsider",
    ].map((name) => createTestUser(`s21-${name}`)),
  );
  users.push(
    administrator,
    owner,
    leaderViewer,
    leaderSteward,
    leaderOnly,
    viewerOnly,
    contributor,
    outsider,
  );
  for (const user of users) participant.set(user.id, await participantId(user));
  guest = { id: randomUUID(), email: `s21-guest-${randomUUID().slice(0, 8)}@rls-test.local` };
  const setup = await admin.connect();
  try {
    await setup.query("begin");
    await setup.query("set local session_replication_role='replica'");
    await setup.query(
      `insert into auth.users(id,email,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
       values($1,$2,true,'{}'::jsonb,'{}'::jsonb,'authenticated','authenticated')`,
      [guest.id, guest.email],
    );
    const guestParticipant = (
      await setup.query<{ id: string }>(
        `insert into public.participants(origin_kind,current_kind,status)
         values('guest','guest','active') returning id`,
      )
    ).rows[0].id;
    await setup.query(
      `insert into public.participant_auth_bindings
       (auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch)
       values($1,$1,$2,'anonymous',1)`,
      [guest.id, guestParticipant],
    );
    await setup.query("commit");
    users.push(guest);
  } catch (error) {
    await setup.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    setup.release();
  }
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason)
     values($1,'S2.1 fixture')`,
    [participant.get(administrator.id)],
  );
  program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.1','fixture') id`,
    )
  ).rows[0].id;
  for (const user of [owner, leaderViewer, leaderSteward, leaderOnly]) {
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'S2.1 fixture')`, [
      program,
      participant.get(user.id),
    ]);
  }
  site = await createSite(owner, "S2.1 shared Site");
  location = await createLocation(site, "A");
  secondLocation = await createLocation(site, "B");
  archivedLocation = await createLocation(site, "Archived");
  await admin.query(`update public.locations set archived_at=now() where id=$1`, [
    archivedLocation,
  ]);
  const foreignSite = await createSite(owner, "Other Site");
  foreignLocation = await createLocation(foreignSite, "Other Location");
  archivedSite = await createSite(owner, "Archived Site");
  v1Site = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.sites(name) values('Legacy') returning id`,
    )
  ).rows[0].id;
  await grantSiteRole(leaderViewer, site, "viewer");
  await grantSiteRole(leaderSteward, site, "steward");
  await grantSiteRole(viewerOnly, site, "viewer");
  await queryAs(owner, `select public.archive_site_v2($1,'fixture')`, [archivedSite]);
  session = (await queryAs<{ id: string }>(leaderViewer, createOfficial, [program, site, location]))
    .rows[0].id;
  await queryAs(
    leaderViewer,
    `select public.grant_session_membership($1,$2,'contributor',null,null,'S2.1 fixture')`,
    [session, participant.get(contributor.id)],
  );
}, 120_000);

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.1 Program and Site composition", () => {
  it("requires both grants and a permanent Account", async () => {
    for (const user of [leaderOnly, viewerOnly, outsider, administrator, guest]) {
      expect(
        await expectRejected(
          user,
          createOfficial,
          [program, site, location],
          user === guest ? { is_anonymous: true } : {},
        ),
      ).toBe("42501");
    }
  });

  it("creates on another Account's v2 Site for viewer or steward with atomic contributor membership", async () => {
    for (const user of [leaderViewer, leaderSteward]) {
      const created = (
        await queryAs<{ id: string }>(user, createOfficial, [program, site, location])
      ).rows[0].id;
      const result = await admin.query<{
        owner_id: string;
        creator_participant_id: string;
        authz_version: number;
        role: string;
        events: string;
      }>(
        `select s.owner_id,s.creator_participant_id,s.authz_version,m.role,
                count(e.id)::text events
           from public.surveys s
           join public.session_memberships m on m.survey_id=s.id
           join public.session_membership_events e on e.survey_id=s.id
          where s.id=$1 group by s.id,m.role`,
        [created],
      );
      expect(result.rows).toEqual([
        {
          owner_id: user.id,
          creator_participant_id: participant.get(user.id),
          authz_version: 2,
          role: "contributor",
          events: "1",
        },
      ]);
      expect(result.rows[0].owner_id).not.toBe(owner.id);
    }
  });

  it("denies v1 and archived Sites and unavailable Location IDs without disclosing a foreign Site", async () => {
    expect(await expectRejected(owner, createOfficial, [program, v1Site, null])).toBe("42501");
    expect(await expectRejected(owner, createOfficial, [program, archivedSite, null])).toBe(
      "42501",
    );
    for (const id of [foreignLocation, archivedLocation, randomUUID()]) {
      expect(await expectRejected(leaderViewer, createOfficial, [program, site, id])).toBe("22023");
    }
    expect(await expectRejected(leaderViewer, createOfficial, [program, randomUUID(), null])).toBe(
      "42501",
    );
  });

  it("allows a contributor without a Site role to record only same-Site Locations", async () => {
    expect(
      (await queryAs(contributor, `select id from public.locations where id=$1`, [location]))
        .rowCount,
    ).toBe(0);
    const observation = (
      await queryAs<{ id: string }>(
        contributor,
        `insert into public.observations(survey_id,location_id) values($1,$2) returning id`,
        [session, location],
      )
    ).rows[0].id;
    expect(observation).toBeTruthy();
    for (const id of [foreignLocation, randomUUID()]) {
      expect(
        await expectRejected(
          contributor,
          `insert into public.observations(survey_id,location_id) values($1,$2)`,
          [session, id],
        ),
      ).toBe("23503");
    }
    for (const user of [viewerOnly, leaderSteward, owner]) {
      expect(
        (await queryAs(user, `select id from public.surveys where id=$1`, [session])).rowCount,
      ).toBe(0);
      expect(
        (await queryAs(user, `select id from public.observations where id=$1`, [observation]))
          .rowCount,
      ).toBe(0);
    }
  });

  it("keeps Site v2 + Survey v1 owner-only and blocks v1 Site cutover", async () => {
    const legacy = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id,location_id) values($1,$2) returning id`,
        [site, location],
      )
    ).rows[0].id;
    await queryAs(owner, `insert into public.observations(survey_id,location_id) values($1,$2)`, [
      legacy,
      location,
    ]);
    await queryAs(owner, `select public.correct_survey_place($1,$2,$3,'same Site')`, [
      legacy,
      site,
      secondLocation,
    ]);
    expect(
      (await queryAs(owner, `select id from public.surveys where id=$1`, [legacy])).rowCount,
    ).toBe(1);
    for (const user of [leaderViewer, viewerOnly]) {
      expect(
        (await queryAs(user, `select id from public.surveys where id=$1`, [legacy])).rowCount,
      ).toBe(0);
    }
    const oldSiteSurvey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [v1Site],
      )
    ).rows[0].id;
    expect(
      await expectRejected(owner, `select public.upgrade_survey_authorization($1,$2,'v1 Site')`, [
        oldSiteSurvey,
        program,
      ]),
    ).toBe("42501");
    const direct = await admin.connect();
    try {
      await beginAs(direct, owner);
      await direct.query(`select set_config('satoyama.authz_cutover','on',true)`);
      const result = await direct
        .query(`update public.surveys set authz_version=2,program_id=$2 where id=$1`, [
          oldSiteSurvey,
          program,
        ])
        .then(
          () => "allowed",
          (error: { code: string }) => error.code,
        );
      expect(result).toBe("23503");
      await direct.query("rollback");
      await beginAs(direct, owner);
      await direct.query(`select set_config('satoyama.authz_cutover','on',true)`);
      const combined = await direct
        .query(`update public.surveys set authz_version=2,program_id=$2,site_id=$3 where id=$1`, [
          oldSiteSurvey,
          program,
          site,
        ])
        .then(
          () => "allowed",
          (error: { code: string }) => error.code,
        );
      expect(combined).toBe("42501");
    } finally {
      await direct.query("rollback").catch(() => undefined);
      direct.release();
    }
    await queryAs(owner, `select public.upgrade_survey_authorization($1,$2,'v2 Site')`, [
      legacy,
      program,
    ]);
    expect(
      (await admin.query(`select authz_version from public.surveys where id=$1`, [legacy])).rows,
    ).toEqual([{ authz_version: 2 }]);
  });

  it("denies v1 to v2 cutover without an active Site role", async () => {
    const cutoverSite = await createSite(owner, "Cutover role Site");
    const legacy = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [cutoverSite],
      )
    ).rows[0].id;
    await grantSiteRole(leaderSteward, cutoverSite, "steward");
    await queryAs(owner, `select public.revoke_site_role($1,$2,'cutover test')`, [
      cutoverSite,
      participant.get(owner.id),
    ]);
    await queryAs(
      owner,
      `update public.surveys set notes='legacy owner remains authorized' where id=$1`,
      [legacy],
    );
    await queryAs(owner, `insert into public.observations(survey_id) values($1)`, [legacy]);
    expect(
      (await queryAs(leaderSteward, `select id from public.surveys where id=$1`, [legacy]))
        .rowCount,
    ).toBe(0);
    expect(
      await expectRejected(
        owner,
        `select public.upgrade_survey_authorization($1,$2,'no Site role')`,
        [legacy, program],
      ),
    ).toBe("42501");
    const direct = await admin.connect();
    try {
      await beginAs(direct, owner);
      await direct.query(`select set_config('satoyama.authz_cutover','on',true)`);
      const result = await direct
        .query(`update public.surveys set authz_version=2,program_id=$2 where id=$1`, [
          legacy,
          program,
        ])
        .then(
          () => "allowed",
          (error: { code: string }) => error.code,
        );
      expect(result).not.toBe("allowed");
      await direct.query("rollback");
    } finally {
      await direct.query("rollback").catch(() => undefined);
      direct.release();
    }
  });

  it("allows authorized RPC cross-Site moves but blocks direct UPDATE", async () => {
    await queryAs(leaderViewer, `select public.correct_survey_place($1,$2,$3,'same Site')`, [
      session,
      site,
      secondLocation,
    ]);
    const otherSite = await createSite(owner, "Correction destination");
    await grantSiteRole(leaderViewer, otherSite, "viewer");
    const movable = (
      await queryAs<{ id: string }>(leaderViewer, createOfficial, [program, site, null])
    ).rows[0].id;
    expect(
      await expectRejected(
        leaderViewer,
        `update public.surveys set site_id=$2,location_id=null where id=$1`,
        [movable, otherSite],
      ),
    ).toBe("42501");
    await queryAs(leaderViewer, `select public.correct_survey_place($1,$2,null,'cross Site')`, [
      movable,
      otherSite,
    ]);
    expect(
      (await admin.query(`select site_id from public.surveys where id=$1`, [movable])).rows,
    ).toEqual([{ site_id: otherSite }]);
    expect(
      (await admin.query(`select site_id,location_id from public.surveys where id=$1`, [session]))
        .rows,
    ).toEqual([{ site_id: site, location_id: secondLocation }]);
  });

  it.each(["site role", "program leader", "Site archive"])(
    "rechecks authority after a concurrent %s wins",
    async (caseName) => {
      let targetSite = site;
      if (caseName === "Site archive") {
        targetSite = await createSite(owner, "Archive race");
        await grantSiteRole(leaderViewer, targetSite, "viewer");
      }
      const revoker = await admin.connect();
      const creator = await admin.connect();
      try {
        await beginAs(revoker, caseName === "program leader" ? administrator : owner);
        if (caseName === "site role") {
          await revoker.query(`select public.revoke_site_role($1,$2,'race')`, [
            site,
            participant.get(leaderViewer.id),
          ]);
        } else if (caseName === "program leader") {
          await revoker.query(`select public.revoke_program_leader($1,$2,'race')`, [
            program,
            participant.get(leaderViewer.id),
          ]);
        } else {
          await revoker.query(`select public.archive_site_v2($1,'race')`, [targetSite]);
        }
        await beginAs(creator, leaderViewer);
        const pid = (await creator.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
          .pid;
        const pending = creator.query(createOfficial, [program, targetSite, null]).then(
          () => "allowed",
          (error: { code: string }) => error.code,
        );
        await waitForLock(pid);
        await revoker.query("commit");
        expect(await pending).toBe("42501");
        await creator.query("rollback");
      } finally {
        await revoker.query("rollback").catch(() => undefined);
        await creator.query("rollback").catch(() => undefined);
        revoker.release();
        creator.release();
      }
      if (caseName === "site role") await grantSiteRole(leaderViewer, site, "viewer");
      if (caseName === "program leader") {
        await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'restore')`, [
          program,
          participant.get(leaderViewer.id),
        ]);
      }
    },
  );

  it("lets a committed Session creation win before Site archive", async () => {
    const targetSite = await createSite(owner, "Create wins archive race");
    await grantSiteRole(leaderViewer, targetSite, "viewer");
    const creator = await admin.connect();
    const archiver = await admin.connect();
    try {
      await beginAs(creator, leaderViewer);
      const created = (
        await creator.query<{ id: string }>(createOfficial, [program, targetSite, null])
      ).rows[0].id;
      await beginAs(archiver, owner);
      const pid = (await archiver.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
        .pid;
      const pending = archiver.query(`select public.archive_site_v2($1,'race')`, [targetSite]).then(
        () => "allowed",
        (error: { code: string }) => error.code,
      );
      await waitForLock(pid);
      await creator.query("commit");
      expect(await pending).toBe("23514");
      await archiver.query("rollback");
      expect(
        (await admin.query(`select id from public.surveys where id=$1`, [created])).rowCount,
      ).toBe(1);
      expect(
        (
          await admin.query(
            `select participant_id from public.session_memberships where survey_id=$1`,
            [created],
          )
        ).rows,
      ).toEqual([{ participant_id: participant.get(leaderViewer.id) }]);
    } finally {
      await creator.query("rollback").catch(() => undefined);
      await archiver.query("rollback").catch(() => undefined);
      creator.release();
      archiver.release();
    }
  });
});
