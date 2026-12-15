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

type Place = {
  field_id: string;
  survey_location_id: string | null;
  fields: { id: string; name: string }[];
  locations: {
    id: string;
    site_id: string;
    parent_location_id: string | null;
    location_type: string | null;
    code: string | null;
    name: string;
    archived: boolean;
    selectable: boolean;
  }[];
};

const users: TestUser[] = [];
let owner: TestUser;
let leader: TestUser;
let viewer: TestUser;
let contributor: TestUser;
let siteViewer: TestUser;
let otherSessionViewer: TestUser;
let revoked: TestUser;
let expired: TestUser;
let outsider: TestUser;
let administrator: TestUser;
let program: string;
let site: string;
let foreignSite: string;
let parent: string;
let oldLocation: string;
let currentLocation: string;
let unrelatedLocation: string;
let archivedParent: string;
let activeChild: string;
let foreignLocation: string;
let session: string;
let otherSession: string;
let transitionSurvey: string;
let legacySurvey: string;
let legacyLocation: string;

async function participantId(user: TestUser) {
  return (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [user.id],
    )
  ).rows[0].id;
}

async function createLocation(siteId: string, name: string, parentId: string | null = null) {
  return (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,$2,'area',null,$3) id`,
      [siteId, parentId, name],
    )
  ).rows[0].id;
}

async function summary(user: TestUser, surveyId = session) {
  return (
    await queryAs<{ place: Place }>(user, `select public.get_session_place_summary($1) place`, [
      surveyId,
    ])
  ).rows[0].place;
}

async function entry(user: TestUser, surveyId = session) {
  return (
    await queryAs<{ place: Place }>(
      user,
      `select public.get_session_entry_place_catalog($1) place`,
      [surveyId],
    )
  ).rows[0].place;
}

beforeAll(async () => {
  [
    owner,
    leader,
    viewer,
    contributor,
    siteViewer,
    otherSessionViewer,
    revoked,
    expired,
    outsider,
    administrator,
  ] = await Promise.all(
    [
      "owner",
      "leader",
      "viewer",
      "contributor",
      "site-viewer",
      "other-session-viewer",
      "revoked",
      "expired",
      "outsider",
      "administrator",
    ].map((label) => createTestUser(`s22-${label}`)),
  );
  users.push(
    owner,
    leader,
    viewer,
    contributor,
    siteViewer,
    otherSessionViewer,
    revoked,
    expired,
    outsider,
    administrator,
  );
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason)
     values($1,'S2.2 fixture')`,
    [await participantId(administrator)],
  );
  program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.2','fixture') id`,
    )
  ).rows[0].id;
  for (const user of [leader, administrator]) {
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'S2.2 fixture')`, [
      program,
      await participantId(user),
    ]);
  }

  site = (await queryAs<{ id: string }>(owner, `select public.create_site_v2('Reviewed Field') id`))
    .rows[0].id;
  foreignSite = (
    await queryAs<{ id: string }>(owner, `select public.create_site_v2('Foreign Field') id`)
  ).rows[0].id;
  parent = await createLocation(site, "Parent");
  oldLocation = await createLocation(site, "Old", parent);
  currentLocation = await createLocation(site, "Current", parent);
  unrelatedLocation = await createLocation(site, "Unrelated");
  archivedParent = await createLocation(site, "Archived ancestor");
  activeChild = await createLocation(site, "Active child", archivedParent);
  foreignLocation = await createLocation(foreignSite, "Foreign");
  for (const user of [leader, siteViewer]) {
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'S2.2 fixture')`, [
      site,
      await participantId(user),
    ]);
  }
  session = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey($1,$2,$3,null,null,null,null,null,gen_random_uuid()) id`,
      [program, site, parent],
    )
  ).rows[0].id;
  otherSession = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid()) id`,
      [program, site],
    )
  ).rows[0].id;
  for (const [user, role, surveyId] of [
    [viewer, "viewer", session],
    [contributor, "contributor", session],
    [revoked, "viewer", session],
    [otherSessionViewer, "viewer", otherSession],
  ] as const) {
    await queryAs(
      leader,
      `select public.grant_session_membership($1,$2,$3,null,null,'S2.2 fixture')`,
      [surveyId, await participantId(user), role],
    );
  }
  await queryAs(leader, `select public.revoke_session_membership($1,$2,'S2.2 fixture')`, [
    session,
    await participantId(revoked),
  ]);
  await queryAs(
    leader,
    `select public.grant_session_membership($1,$2,'viewer',now()-interval '2 days',now()-interval '1 day','S2.2 expired')`,
    [session, await participantId(expired)],
  );
  const observation = (
    await queryAs<{ id: string }>(
      contributor,
      `insert into public.observations(survey_id,location_id) values($1,$2) returning id`,
      [session, oldLocation],
    )
  ).rows[0].id;
  await queryAs(contributor, `select public.correct_observation_place($1,$2,'S2.2 history')`, [
    observation,
    currentLocation,
  ]);
  await admin.query(`update public.locations set archived_at=now() where id=$1`, [oldLocation]);
  await admin.query(`update public.locations set archived_at=now() where id=$1`, [archivedParent]);

  // Protected values are test sentinels: only the safe labels may leave RPCs.
  await admin.query(
    `insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude)
     values($1,'SECRET_FIELD',35.1,139.1)`,
    [site],
  );
  await admin.query(
    `insert into private.location_sensitive_details(location_id,protected_label,geometry_note)
     values($1,'SECRET_LOCATION','SECRET_GEOMETRY')`,
    [currentLocation],
  );

  transitionSurvey = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.surveys(site_id,location_id) values($1,$2) returning id`,
      [site, parent],
    )
  ).rows[0].id;
  const legacySite = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.sites(name) values('UNREVIEWED_FIELD') returning id`,
    )
  ).rows[0].id;
  legacyLocation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.locations(site_id,name) values($1,'UNREVIEWED_LOCATION') returning id`,
      [legacySite],
    )
  ).rows[0].id;
  legacySurvey = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.surveys(site_id,location_id) values($1,$2) returning id`,
      [legacySite, legacyLocation],
    )
  ).rows[0].id;
}, 120_000);

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.2 Session place surfaces", () => {
  it("exposes only the authenticated RPCs with definer and empty-path settings", async () => {
    const functions = await admin.query<{
      name: string;
      security_definer: boolean;
      settings: string[];
      anon_execute: boolean;
      authenticated_execute: boolean;
    }>(
      `select n.nspname||'.'||p.proname name,
              p.prosecdef security_definer, p.proconfig settings,
              has_function_privilege('anon',p.oid,'EXECUTE') anon_execute,
              has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated_execute
         from pg_catalog.pg_proc p
         join pg_catalog.pg_namespace n on n.oid=p.pronamespace
        where (n.nspname='public' and p.proname in
          ('get_session_place_summary','get_session_entry_place_catalog'))
           or (n.nspname='private' and p.proname in
          ('session_place_payload','session_place_field_json','session_place_location_json'))`,
    );
    expect(functions.rows).toHaveLength(5);
    for (const fn of functions.rows) {
      expect(fn.settings).toContain('search_path=""');
      expect(fn.anon_execute).toBe(false);
      expect(fn.authenticated_execute).toBe(fn.name.startsWith("public."));
      if (fn.name.endsWith("session_place_payload") || fn.name.startsWith("public.")) {
        expect(fn.security_definer).toBe(true);
      }
    }
    expect(
      await expectRejected(null, `select public.get_session_place_summary($1)`, [session]),
    ).toBe("42501");
    expect(
      await expectRejected(null, `select public.get_session_entry_place_catalog($1)`, [session]),
    ).toBe("42501");
  });

  it("denies viewer summary and preserves Site-role-free contributor referenced places", async () => {
    await expect(summary(viewer)).rejects.toMatchObject({
      code: "42501",
      message: "session_place_unavailable",
    });
    for (const user of [contributor]) {
      expect(await expectRejected(user, `select public.get_site_safe_catalog($1)`, [site])).toBe(
        "42501",
      );
      const place = await summary(user);
      expect(place.field_id).toBe(site);
      expect(place.survey_location_id).toBe(parent);
      expect(place.fields).toEqual([{ id: site, name: "Reviewed Field" }]);
      expect(place.locations.map((location) => location.id).sort()).toEqual(
        [parent, oldLocation, currentLocation].sort(),
      );
      expect(place.locations.find((location) => location.id === oldLocation)).toMatchObject({
        archived: true,
        selectable: false,
      });
      expect(place.locations.find((location) => location.id === currentLocation)).toMatchObject({
        parent_location_id: parent,
        name: "Current",
      });
      expect(JSON.stringify(place)).not.toMatch(
        /SECRET_|UNREVIEWED_|reference_|geometry|protected|internal_notes/i,
      );
    }
  });

  it("gives only an active contributor an entry catalog and excludes archived choices", async () => {
    const place = await entry(contributor);
    expect(
      place.locations
        .filter((location) => location.selectable)
        .map((location) => location.id)
        .sort(),
    ).toEqual([parent, currentLocation, unrelatedLocation, activeChild].sort());
    expect(place.locations.map((location) => location.id)).not.toContain(oldLocation);
    expect(place.locations.map((location) => location.id)).not.toContain(foreignLocation);
    expect(place.locations.find((location) => location.id === archivedParent)).toMatchObject({
      selectable: false,
      archived: true,
    });
    expect(JSON.stringify(place)).not.toMatch(/SECRET_|reference_|geometry|protected/i);
    expect(
      await expectRejected(viewer, `select public.get_session_entry_place_catalog($1)`, [session]),
    ).toBe("42501");
  });

  it("does not inherit scientific access from Site, Program or global administrator authority", async () => {
    for (const user of [
      owner,
      siteViewer,
      administrator,
      outsider,
      otherSessionViewer,
      revoked,
      expired,
    ]) {
      expect(
        await expectRejected(user, `select public.get_session_place_summary($1)`, [session]),
      ).toBe("42501");
      expect(
        await expectRejected(user, `select public.get_session_entry_place_catalog($1)`, [session]),
      ).toBe("42501");
    }
    expect(
      (await queryAs(siteViewer, `select id from public.surveys where id=$1`, [session])).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(siteViewer, `select id from public.observations where survey_id=$1`, [
          session,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      await expectRejected(contributor, `select public.get_session_place_summary($1)`, [
        randomUUID(),
      ]),
    ).toBe("42501");
  });

  it("keeps v1 owner access through Site v2, and masks unreviewed v1 Site values", async () => {
    const transition = await summary(owner, transitionSurvey);
    expect(transition.fields).toEqual([{ id: site, name: "Reviewed Field" }]);
    expect(
      (await entry(owner, transitionSurvey)).locations.some(
        (location) => location.id === currentLocation,
      ),
    ).toBe(true);
    expect(
      await expectRejected(siteViewer, `select public.get_session_place_summary($1)`, [
        transitionSurvey,
      ]),
    ).toBe("42501");
    expect(
      await expectRejected(siteViewer, `select public.get_session_entry_place_catalog($1)`, [
        transitionSurvey,
      ]),
    ).toBe("42501");
    const legacy = await summary(owner, legacySurvey);
    expect(legacy.fields[0].name).toBe("位置非公開");
    expect(legacy.locations[0]).toMatchObject({
      id: legacyLocation,
      name: "非公開地点",
      code: null,
      location_type: null,
    });
    expect(JSON.stringify(legacy)).not.toMatch(/UNREVIEWED_/);
    expect((await entry(owner, legacySurvey)).locations[0].id).toBe(legacyLocation);
  });

  it("resolves only actual cross-Field correction history through reviewed labels or placeholders", async () => {
    await queryAs(owner, `select public.correct_survey_place($1,$2,$3,'S2.2 legacy history')`, [
      legacySurvey,
      site,
      parent,
    ]);
    const place = await summary(owner, legacySurvey);
    expect(place.fields).toContainEqual({ id: site, name: "Reviewed Field" });
    expect(place.fields.some((field) => field.name === "位置非公開")).toBe(true);
    expect(place.locations.find((location) => location.id === legacyLocation)?.name).toBe(
      "非公開地点",
    );
    expect(place.locations.some((location) => location.id === parent)).toBe(true);
    expect(place.locations.map((location) => location.id)).not.toContain(unrelatedLocation);
    expect(place.fields.map((field) => field.id)).not.toContain(foreignSite);
    expect(JSON.stringify(place)).not.toMatch(/UNREVIEWED_/);
    expect((await entry(owner, legacySurvey)).fields).toEqual([
      { id: site, name: "Reviewed Field" },
    ]);
  });

  it("retains ended and archived v2 display but closes entry; v1 owner entry keeps PR3 lifecycle behavior", async () => {
    await endOfficialSession(leader, session);
    await expect(summary(viewer)).rejects.toMatchObject({
      code: "42501",
      message: "session_place_unavailable",
    });
    expect((await summary(contributor)).field_id).toBe(site);
    expect(
      await expectRejected(contributor, `select public.get_session_entry_place_catalog($1)`, [
        session,
      ]),
    ).toBe("42501");
    await queryAs(leader, `update public.surveys set archived_at=now() where id=$1`, [session]);
    expect((await summary(contributor)).field_id).toBe(site);
    expect(
      await expectRejected(contributor, `select public.get_session_entry_place_catalog($1)`, [
        session,
      ]),
    ).toBe("42501");
    await queryAs(owner, "update public.surveys set ended_at=now() where id=$1", [legacySurvey]);
    await queryAs(
      owner,
      "select public.archive_survey_v1($1,'test historical entry',gen_random_uuid())",
      [legacySurvey],
    );
    expect(
      (await entry(owner, legacySurvey)).locations.some((location) => location.id === parent),
    ).toBe(true);
  });

  it("retains authorized historical summary after the Field is archived", async () => {
    await endOfficialSession(leader, otherSession);
    await queryAs(owner, `update public.surveys set ended_at=now() where id=$1`, [
      transitionSurvey,
    ]);
    await queryAs(owner, `select public.archive_site_v2($1,'S2.2 historical read')`, [site]);
    await expect(summary(viewer)).rejects.toMatchObject({
      code: "42501",
      message: "session_place_unavailable",
    });
    expect(
      (await summary(contributor)).locations.some((location) => location.id === oldLocation),
    ).toBe(true);
    expect(
      await expectRejected(contributor, `select public.get_session_entry_place_catalog($1)`, [
        session,
      ]),
    ).toBe("42501");
  });
});
