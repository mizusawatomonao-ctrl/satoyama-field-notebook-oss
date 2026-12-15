import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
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

const users: TestUser[] = [];
let owner: TestUser;
let viewer: TestUser;
let outsider: TestUser;
let programLeader: TestUser;
let sessionMember: TestUser;
let globalAdministrator: TestUser;
let guest: TestUser;
let ownerParticipant: string;
let viewerParticipant: string;
let programLeaderParticipant: string;
let sessionMemberParticipant: string;
let programLeaderSite: string;
let officialSurvey: string;
let program: string;

const archive = "select public.archive_site_v2($1,$2,$3)";

async function participantId(user: TestUser) {
  return (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [user.id],
    )
  ).rows[0].id;
}

async function createSite(user = owner, name = "Archive Site") {
  return (await queryAs<{ id: string }>(user, `select public.create_site_v2($1) id`, [name]))
    .rows[0].id;
}

async function beginAs(client: PoolClient, user = owner) {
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
  [owner, viewer, outsider, programLeader, sessionMember, globalAdministrator] = await Promise.all(
    ["owner", "viewer", "outsider", "leader", "member", "administrator"].map((label) =>
      createTestUser(`s15-${label}`),
    ),
  );
  users.push(owner, viewer, outsider, programLeader, sessionMember, globalAdministrator);
  [ownerParticipant, viewerParticipant, programLeaderParticipant, sessionMemberParticipant] =
    await Promise.all([owner, viewer, programLeader, sessionMember].map(participantId));

  guest = { id: randomUUID(), email: `s15-guest-${randomUUID().slice(0, 8)}@rls-test.local` };
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role='replica'");
    await client.query(
      `insert into auth.users (id,email,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
       values ($1,$2,true,'{}'::jsonb,'{}'::jsonb,'authenticated','authenticated')`,
      [guest.id, guest.email],
    );
    const participant = await client.query<{ id: string }>(
      `insert into public.participants(origin_kind,current_kind,status)
       values ('guest','guest','active') returning id`,
    );
    await client.query(
      `insert into public.participant_auth_bindings
       (auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch)
       values ($1,$1,$2,'anonymous',1)`,
      [guest.id, participant.rows[0].id],
    );
    await client.query("commit");
    users.push(guest);
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const administratorParticipant = await participantId(globalAdministrator);
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason)
     values($1,'S1.5 independent authority fixture')`,
    [administratorParticipant],
  );
  program = (
    await queryAs<{ id: string }>(
      globalAdministrator,
      `select public.create_program('S1.5 Program','fixture') id`,
    )
  ).rows[0].id;
  await queryAs(globalAdministrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    program,
    programLeaderParticipant,
  ]);
  programLeaderSite = await createSite(programLeader, "Leader Site");
  officialSurvey = (
    await queryAs<{ id: string }>(
      programLeader,
      `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid()) id`,
      [program, programLeaderSite],
    )
  ).rows[0].id;
  await queryAs(
    programLeader,
    `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
    [officialSurvey, sessionMemberParticipant],
  );
});

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S1.5 Site archive authority and audit", () => {
  it("requires an eligible active steward and reason, then writes a contextual typed audit", async () => {
    const site = await createSite();
    const legacySite = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.sites(name) values('Legacy archive RPC target') returning id`,
      )
    ).rows[0].id;
    expect(await expectRejected(owner, archive, [legacySite, "v1 unavailable", randomUUID()])).toBe(
      "42501",
    );
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
      site,
      viewerParticipant,
    ]);
    for (const actor of [viewer, outsider, programLeader, sessionMember, globalAdministrator]) {
      expect(await expectRejected(actor, archive, [site, "not steward", randomUUID()])).toBe(
        "42501",
      );
    }
    expect(
      await expectRejected(guest, archive, [site, "guest", randomUUID()], {
        is_anonymous: true,
      }),
    ).toBe("42501");
    expect(await expectRejected(null, archive, [site, "anon", randomUUID()])).toBe("42501");
    expect(await expectRejected(owner, archive, [site, "  ", randomUUID()])).toBe("22023");

    const correlation = randomUUID();
    await queryAs(owner, archive, [site, "  completed review  ", correlation]);
    const audit = (
      await admin.query(
        `select a.action, a.target_type, a.target_id, a.actor_participant_id,
          a.actor_auth_subject, a.actor_binding_id, a.actor_binding_epoch,
          a.reason, a.correlation_id, b.id expected_binding_id, b.binding_epoch expected_epoch
         from public.audit_events a join public.participant_auth_bindings b
           on b.auth_subject=$2 and b.revoked_at is null
         where a.target_id=$1 and a.action='site_archived'`,
        [site, owner.id],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "site_archived",
      target_type: "site",
      target_id: site,
      actor_participant_id: ownerParticipant,
      actor_auth_subject: owner.id,
      actor_binding_id: audit[0].expected_binding_id,
      actor_binding_epoch: audit[0].expected_epoch,
      reason: "completed review",
      correlation_id: correlation,
    });
  });

  it("rolls the archive back if its audit insert fails", async () => {
    const site = await createSite();
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query(`create function private.s15_fail_archive_audit() returns trigger
        language plpgsql security definer set search_path='' as $test$
        begin
          if new.action='site_archived' then raise exception 'forced_archive_audit_failure'; end if;
          return new;
        end $test$`);
      await client.query(`create trigger audit_events_99_s15_failure before insert on public.audit_events
        for each row execute function private.s15_fail_archive_audit()`);
      await client.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
      ]);
      await client.query("set local role authenticated");
      await expect(
        client.query(archive, [site, "audit must commit", randomUUID()]),
      ).rejects.toMatchObject({ message: "forced_archive_audit_failure" });
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(
      (await admin.query(`select archived_at from public.sites where id=$1`, [site])).rows[0],
    ).toEqual({ archived_at: null });
    expect(
      (
        await admin.query(
          `select count(*)::int n from public.audit_events where target_id=$1 and action='site_archived'`,
          [site],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});

describe("S1.5 lifecycle", () => {
  it("keeps history and safe reads, permits revoke, and denies all new authority or safe mutation", async () => {
    const site = await createSite();
    const location = (
      await queryAs<{ id: string }>(
        owner,
        `select public.create_location_v2($1,null,'area','A','Safe Location') id`,
        [site],
      )
    ).rows[0].id;
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
      site,
      viewerParticipant,
    ]);
    const before = (
      await admin.query(`select count(*)::int n from public.site_role_events where site_id=$1`, [
        site,
      ])
    ).rows[0].n;
    await queryAs(owner, archive, [site, "close Site", randomUUID()]);
    expect(await expectRejected(owner, archive, [site, "again", randomUUID()])).toBe("23514");
    expect(
      await expectRejected(owner, `select public.update_site_safe($1,'No',null,'{}')`, [site]),
    ).toBe("23514");
    expect(
      await expectRejected(owner, `select public.create_location_v2($1,null,'area',null,'No')`, [
        site,
      ]),
    ).toBe("23514");
    expect(
      await expectRejected(owner, `select public.update_location_safe($1,null,'area',null,'No')`, [
        location,
      ]),
    ).toBe("23514");
    expect(
      await expectRejected(owner, `select public.grant_site_role($1,$2,'viewer',null,'No')`, [
        site,
        await participantId(outsider),
      ]),
    ).toBe("23514");
    expect(
      (
        await queryAs<{ catalog: { site: { archived_at: string | null } } }>(
          viewer,
          `select public.get_site_safe_catalog($1) catalog`,
          [site],
        )
      ).rows[0].catalog.site.archived_at,
    ).not.toBeNull();
    await queryAs(owner, `select public.revoke_site_role($1,$2,'retained history')`, [
      site,
      viewerParticipant,
    ]);
    expect(
      await expectRejected(owner, `select public.revoke_site_role($1,$2,'last steward')`, [
        site,
        ownerParticipant,
      ]),
    ).toBe("23514");
    expect(
      (
        await admin.query(`select count(*)::int n from public.site_role_events where site_id=$1`, [
          site,
        ])
      ).rows[0].n,
    ).toBe(before + 1);
    await expect(
      admin.query(`update public.sites set archived_at=null where id=$1`, [site]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("preserves archived v1 Site state across cutover and forbids v1 unarchive", async () => {
    const site = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.sites(name,archived_at) values('Old Site',now()) returning id`,
      )
    ).rows[0].id;
    expect(
      await expectRejected(owner, `update public.sites set archived_at=null where id=$1`, [site]),
    ).toBe("23514");
    const review = (
      await admin.query(
        `select jsonb_build_object('reviewed',true,'name','Reviewed Old Site',
          'description',null,'habitat_types',array[]::text[],'updated_at',updated_at) review
         from public.sites where id=$1`,
        [site],
      )
    ).rows[0].review;
    await queryAs(
      owner,
      `select public.upgrade_site_authorization($1,$2::jsonb,'[]'::jsonb,'preserve archive')`,
      [site, JSON.stringify(review)],
    );
    expect(
      (
        await admin.query(
          `select authz_version,archived_at is not null archived from public.sites where id=$1`,
          [site],
        )
      ).rows[0],
    ).toEqual({ authz_version: 2, archived: true });
  });
});

describe("S1.5 Survey lifecycle gate", () => {
  it("blocks open Surveys, permits ended/archived history, and rejects new or reopened composition", async () => {
    const openSite = await createSite();
    const survey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [openSite],
      )
    ).rows[0].id;
    expect(await expectRejected(owner, archive, [openSite, "open", randomUUID()])).toBe("23514");
    await queryAs(owner, `update public.surveys set ended_at=now() where id=$1`, [survey]);
    await queryAs(owner, archive, [openSite, "ended", randomUUID()]);
    expect(
      (await queryAs(owner, `select id from public.surveys where id=$1`, [survey])).rowCount,
    ).toBe(1);
    expect(
      await expectRejected(owner, `insert into public.surveys(site_id) values($1)`, [openSite]),
    ).toBe("23514");
    for (const hiddenSite of [openSite, randomUUID()])
      expect(
        await expectRejected(outsider, `insert into public.surveys(site_id) values($1)`, [
          hiddenSite,
        ]),
      ).toBe("23503");
    expect(
      await expectRejected(owner, `update public.surveys set ended_at=null where id=$1`, [survey]),
    ).toBe("23514");

    const archivedSurveySite = await createSite();
    const archivedSurvey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [archivedSurveySite],
      )
    ).rows[0].id;
    await queryAs(owner, `select public.archive_survey_v1($1,'test archive',gen_random_uuid())`, [
      archivedSurvey,
    ]);
    await queryAs(owner, archive, [archivedSurveySite, "archived Survey", randomUUID()]);
    expect(
      await expectRejected(
        owner,
        `select public.restore_survey_v1($1,'test restore',gen_random_uuid())`,
        [archivedSurvey],
      ),
    ).toBe("23514");

    const sourceSite = await createSite();
    const sourceSurvey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [sourceSite],
      )
    ).rows[0].id;
    expect(
      await expectRejected(owner, `update public.surveys set site_id=$2 where id=$1`, [
        sourceSurvey,
        openSite,
      ]),
    ).toBe("23514");

    expect(
      await expectRejected(programLeader, archive, [
        programLeaderSite,
        "open official",
        randomUUID(),
      ]),
    ).toBe("23514");
    await endOfficialSession(programLeader, officialSurvey);
    await queryAs(programLeader, archive, [programLeaderSite, "ended official", randomUUID()]);
    expect(
      await expectRejected(
        programLeader,
        `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid())`,
        [program, programLeaderSite],
      ),
    ).toBe("42501");
  });

  it("serializes an archive winner before a legacy Survey INSERT", async () => {
    const site = await createSite();
    const archiver = await admin.connect();
    const creator = await admin.connect();
    try {
      await beginAs(archiver);
      await archiver.query(archive, [site, "archive first", randomUUID()]);
      await beginAs(creator);
      const pid = (await creator.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = creator.query(`insert into public.surveys(site_id) values($1)`, [site]).then(
        () => "allowed",
        (error: { code: string }) => error.code,
      );
      await waitForLock(pid);
      await archiver.query("commit");
      expect(await pending).toBe("23514");
      await creator.query("rollback");
      expect(
        (await admin.query(`select count(*)::int n from public.surveys where site_id=$1`, [site]))
          .rows[0].n,
      ).toBe(0);
    } finally {
      await archiver.query("rollback").catch(() => undefined);
      await creator.query("rollback").catch(() => undefined);
      archiver.release();
      creator.release();
    }
  });

  it("serializes a Survey INSERT winner before archive", async () => {
    const site = await createSite();
    const creator = await admin.connect();
    const archiver = await admin.connect();
    try {
      await beginAs(creator);
      await creator.query(`insert into public.surveys(site_id) values($1)`, [site]);
      await beginAs(archiver);
      const pid = (await archiver.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
        .pid;
      const pending = archiver.query(archive, [site, "survey first", randomUUID()]).then(
        () => "allowed",
        (error: { code: string }) => error.code,
      );
      await waitForLock(pid);
      await creator.query("commit");
      expect(await pending).toBe("23514");
      await archiver.query("rollback");
      expect(
        (await admin.query(`select archived_at from public.sites where id=$1`, [site])).rows[0],
      ).toEqual({ archived_at: null });
      expect(
        (
          await admin.query(
            `select count(*)::int n from public.surveys where site_id=$1 and ended_at is null`,
            [site],
          )
        ).rows[0].n,
      ).toBe(1);
    } finally {
      await creator.query("rollback").catch(() => undefined);
      await archiver.query("rollback").catch(() => undefined);
      creator.release();
      archiver.release();
    }
  });
});

describe("S1 exit: Account A grants Account B safe Site access only", () => {
  it("shares the safe catalog, never science or protected rows, and revokes immediately", async () => {
    const accountB = await createTestUser("s15-exit-b");
    users.push(accountB);
    const accountBParticipant = await participantId(accountB);
    const site = await createSite(owner, "Reviewed Site");
    const location = (
      await queryAs<{ id: string }>(
        owner,
        `select public.create_location_v2($1,null,'area','A','Reviewed Location') id`,
        [site],
      )
    ).rows[0].id;
    await admin.query(
      `insert into private.site_sensitive_details(site_id,reference_latitude,reference_longitude,protected_label)
       values($1,35.123456,139.123456,'PRIVATE SITE')`,
      [site],
    );
    await admin.query(
      `insert into private.location_sensitive_details(location_id,geometry_note,protected_label)
       values($1,'PRIVATE GEOMETRY','PRIVATE LOCATION')`,
      [location],
    );
    const survey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id,location_id) values($1,$2) returning id`,
        [site, location],
      )
    ).rows[0].id;
    const observation = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.observations(survey_id,location_id) values($1,$2) returning id`,
        [survey, location],
      )
    ).rows[0].id;

    expect((await queryAs(accountB, `select public.list_accessible_sites_safe()`)).rowCount).toBe(
      0,
    );
    expect(await expectRejected(accountB, `select public.get_site_safe_catalog($1)`, [site])).toBe(
      "42501",
    );
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'S1 exit')`, [
      site,
      accountBParticipant,
    ]);
    const catalog = (
      await queryAs<{ catalog: { site: { name: string }; locations: { name: string }[] } }>(
        accountB,
        `select public.get_site_safe_catalog($1) catalog`,
        [site],
      )
    ).rows[0].catalog;
    expect(catalog.site.name).toBe("Reviewed Site");
    expect(catalog.locations.map((row) => row.name)).toEqual(["Reviewed Location"]);
    expect(
      (
        await queryAs<{ site: { id: string } }>(
          accountB,
          `select public.list_accessible_sites_safe() site`,
        )
      ).rows.map((row) => row.site.id),
    ).toEqual([site]);
    expect(JSON.stringify(catalog)).not.toMatch(
      /PRIVATE|35\.123456|139\.123456|geometry_note|protected_label/,
    );
    expect(
      (await queryAs(accountB, `select * from public.sites where id=$1`, [site])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(accountB, `select * from public.locations where id=$1`, [location])).rowCount,
    ).toBe(0);
    for (const table of ["site_sensitive_details", "location_sensitive_details"])
      expect(await expectRejected(accountB, `select * from private.${table}`)).toBe("42501");
    expect(
      (await queryAs(accountB, `select * from public.surveys where id=$1`, [survey])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(accountB, `select * from public.observations where id=$1`, [observation]))
        .rowCount,
    ).toBe(0);
    expect(
      await expectRejected(accountB, `select public.update_site_safe($1,'No',null,'{}')`, [site]),
    ).toBe("42501");
    expect(
      await expectRejected(
        accountB,
        `select public.update_location_safe($1,null,'area',null,'No')`,
        [location],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(accountB, `select public.create_location_v2($1,null,'area',null,'No')`, [
        site,
      ]),
    ).toBe("42501");
    for (const actor of [programLeader, globalAdministrator])
      expect(await expectRejected(actor, `select public.get_site_safe_catalog($1)`, [site])).toBe(
        "42501",
      );
    expect(
      (await queryAs(programLeader, `select * from public.surveys where id=$1`, [survey])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(globalAdministrator, `select * from public.surveys where id=$1`, [survey]))
        .rowCount,
    ).toBe(0);
    await queryAs(owner, `select public.revoke_site_role($1,$2,'S1 exit revoke')`, [
      site,
      accountBParticipant,
    ]);
    expect(await expectRejected(accountB, `select public.get_site_safe_catalog($1)`, [site])).toBe(
      "42501",
    );
    expect((await queryAs(accountB, `select public.list_accessible_sites_safe()`)).rowCount).toBe(
      0,
    );
  });
});
