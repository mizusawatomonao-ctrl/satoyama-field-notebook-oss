import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  observationViewerSchema,
  sessionViewerSchema,
} from "../../src/lib/field/session-viewer-contract";
import {
  admin,
  asUser,
  closeDb,
  createTestUser,
  deleteTestUsers,
  endOfficialSession,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

const users: TestUser[] = [];
const participants = new Map<string, string>();
let administrator: TestUser,
  owner: TestUser,
  leader: TestUser,
  viewer: TestUser,
  contributor: TestUser;
let siteViewer: TestUser,
  unrelatedLeader: TestUser,
  otherMember: TestUser,
  revoked: TestUser,
  expired: TestUser,
  scheduled: TestUser;
let program: string,
  site: string,
  parent: string,
  oldLocation: string,
  location: string,
  sibling: string;
let session: string,
  otherSession: string,
  observation: string,
  otherObservation: string,
  archivedObservation: string;
let legacySession: string, legacyObservation: string;

async function makeSession(configuredLocation = oldLocation) {
  return (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey($1,$2,$3,null,'Asia/Tokyo','晴れ',18.25,'PRIVATE_SESSION_NOTES',gen_random_uuid()) id`,
      [program, site, configuredLocation],
    )
  ).rows[0].id;
}
async function grant(
  user: TestUser,
  role = "viewer",
  target = session,
  from: string | null = null,
  until: string | null = null,
) {
  await queryAs(
    leader,
    `select public.grant_session_membership($1,$2,$3,$4,$5,'PRIVATE_MEMBERSHIP_REASON')`,
    [target, participants.get(user.id), role, from, until],
  );
}
async function readSession(user: TestUser, id = session) {
  return (
    await queryAs<{ payload: unknown }>(user, `select public.get_session_viewer_safe($1) payload`, [
      id,
    ])
  ).rows[0].payload;
}
async function readObservation(user: TestUser, id = observation) {
  return (
    await queryAs<{ payload: unknown }>(
      user,
      `select public.get_observation_viewer_safe($1) payload`,
      [id],
    )
  ).rows[0].payload;
}

beforeAll(async () => {
  [
    administrator,
    owner,
    leader,
    viewer,
    contributor,
    siteViewer,
    unrelatedLeader,
    otherMember,
    revoked,
    expired,
    scheduled,
  ] = await Promise.all(
    [
      "administrator",
      "owner",
      "leader",
      "viewer",
      "contributor",
      "site-viewer",
      "unrelated-leader",
      "other-member",
      "revoked",
      "expired",
      "scheduled",
    ].map((label) => createTestUser(`s25a-${label}`)),
  );
  users.push(
    administrator,
    owner,
    leader,
    viewer,
    contributor,
    siteViewer,
    unrelatedLeader,
    otherMember,
    revoked,
    expired,
    scheduled,
  );
  for (const user of users) {
    participants.set(
      user.id,
      (
        await admin.query<{ id: string }>(
          `select id from public.participants where legacy_profile_id=$1`,
          [user.id],
        )
      ).rows[0].id,
    );
  }
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [participants.get(administrator.id)],
  );
  program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.5b-A','fixture') id`,
    )
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    program,
    participants.get(leader.id),
  ]);
  const foreignProgram = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('Other Program','fixture') id`,
    )
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    foreignProgram,
    participants.get(unrelatedLeader.id),
  ]);
  site = (await queryAs<{ id: string }>(owner, `select public.create_site_v2('Reviewed Field') id`))
    .rows[0].id;
  parent = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,null,'area','P','UNSELECTED_PARENT') id`,
      [site],
    )
  ).rows[0].id;
  oldLocation = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,$2,'subarea','OLD','Old Area') id`,
      [site, parent],
    )
  ).rows[0].id;
  location = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,$2,'subarea','A','Current Area') id`,
      [site, parent],
    )
  ).rows[0].id;
  sibling = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,$2,'subarea','X','UNSELECTED_SIBLING') id`,
      [site, parent],
    )
  ).rows[0].id;
  for (const user of [leader, siteViewer]) {
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
      site,
      participants.get(user.id),
    ]);
  }
  session = await makeSession();
  otherSession = await makeSession();
  for (const [user, role, target] of [
    [viewer, "viewer", session],
    [contributor, "contributor", session],
    [revoked, "viewer", session],
    [otherMember, "viewer", otherSession],
  ] as const)
    await grant(user, role, target);
  await queryAs(leader, `select public.revoke_session_membership($1,$2,'fixture')`, [
    session,
    participants.get(revoked.id),
  ]);
  await grant(expired, "viewer", session, "2000-01-01T00:00:00Z", "2000-01-02T00:00:00Z");
  await grant(scheduled, "viewer", session, "2099-01-01T00:00:00Z");
  observation = (
    await queryAs<{ id: string }>(
      contributor,
      `insert into public.observations(survey_id,location_id,current_scientific_name,current_vernacular_name,
      taxonomic_group,identification_status,notes,observed_at_source)
      values($1,$2,'Participant species sp.','参加者入力名','plant','confirmed','PRIVATE_OBSERVATION_NOTES','manual') returning id`,
      [session, oldLocation],
    )
  ).rows[0].id;
  await queryAs(
    contributor,
    `select public.correct_observation_place($1,$2,'PRIVATE_PLACE_REASON')`,
    [observation, location],
  );
  await queryAs(
    contributor,
    `select public.correct_observation_time($1,now(),'manual','PRIVATE_TIME_REASON')`,
    [observation],
  );
  await queryAs(
    leader,
    `select public.correct_survey_place($1,$2,$3,'PRIVATE_SESSION_PLACE_REASON')`,
    [session, site, location],
  );
  otherObservation = (
    await queryAs<{ id: string }>(
      leader,
      `insert into public.observations(survey_id,current_vernacular_name) values($1,'OTHER_SESSION_OBSERVATION') returning id`,
      [otherSession],
    )
  ).rows[0].id;
  archivedObservation = (
    await queryAs<{ id: string }>(
      contributor,
      `insert into public.observations(survey_id,location_id,current_vernacular_name) values($1,$2,'ARCHIVED_OBSERVATION') returning id`,
      [session, oldLocation],
    )
  ).rows[0].id;
  await queryAs(
    contributor,
    `select public.correct_observation_place($1,$2,'PRIVATE_ARCHIVED_REASON')`,
    [archivedObservation, location],
  );
  await queryAs(
    contributor,
    `select public.correct_observation_time($1,now(),'manual','PRIVATE_ARCHIVED_TIME')`,
    [archivedObservation],
  );
  await queryAs(contributor, `update public.observations set archived_at=now() where id=$1`, [
    archivedObservation,
  ]);
  await queryAs(leader, `select public.revoke_session_membership($1,$2,'management only')`, [
    session,
    participants.get(leader.id),
  ]);
  await admin.query(
    `insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude,legacy_name)
    values($1,'PRIVATE_FIELD',35.123456,139.123456,'PRIVATE_LEGACY_FIELD')`,
    [site],
  );
  await admin.query(
    `insert into private.location_sensitive_details(location_id,protected_label,geometry_note,legacy_name,legacy_code)
    values($1,'PRIVATE_LOCATION','PRIVATE_GEOMETRY','PRIVATE_LEGACY_LOCATION','PRIVATE_LEGACY_CODE')`,
    [location],
  );
  await admin.query(`update public.locations set archived_at=clock_timestamp() where id=$1`, [
    oldLocation,
  ]);
  const legacySite = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.sites(name) values('UNREVIEWED_FIELD') returning id`,
    )
  ).rows[0].id;
  legacySession = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.surveys(site_id) values($1) returning id`,
      [legacySite],
    )
  ).rows[0].id;
  legacyObservation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.observations(survey_id) values($1) returning id`,
      [legacySession],
    )
  ).rows[0].id;
});
afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.5b-A additive viewer-safe foundation", () => {
  it("owns only authenticated definer RPCs and closed helpers with an empty search path", async () => {
    const rows = (
      await admin.query<{
        name: string;
        owner: string;
        definer: boolean;
        settings: string[];
        anon: boolean;
        authenticated: boolean;
        public_execute: boolean;
      }>(`
      select n.nspname||'.'||p.proname name,pg_get_userbyid(p.proowner) owner,p.prosecdef definer,p.proconfig settings,
        has_function_privilege('anon',p.oid,'EXECUTE') anon,
        has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
        exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') public_execute
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='public' and p.proname in ('get_session_viewer_safe','get_observation_viewer_safe'))
        or (n.nspname='private' and p.proname in ('viewer_place_json','viewer_session_json','viewer_observation_json','can_read_session_viewer_safe','viewer_history_json'))
    `)
    ).rows;
    expect(rows).toHaveLength(7);
    const ownerName = (
      await admin.query<{ owner: string }>(
        `select pg_get_userbyid(proowner) owner from pg_proc where oid='public.get_session_place_summary(uuid)'::regprocedure`,
      )
    ).rows[0].owner;
    for (const fn of rows) {
      expect(fn.owner).toBe(ownerName);
      expect(fn.definer).toBe(true);
      expect(fn.settings).toContain('search_path=""');
      expect(fn.anon).toBe(false);
      expect(fn.public_execute).toBe(false);
      expect(fn.authenticated).toBe(fn.name.startsWith("public."));
    }
    expect(await expectRejected(null, `select public.get_session_viewer_safe($1)`, [session])).toBe(
      "42501",
    );
    expect(
      await expectRejected(null, `select public.get_observation_viewer_safe($1)`, [observation]),
    ).toBe("42501");
    expect(
      await expectRejected(viewer, `select private.viewer_place_json($1,$2)`, [site, location]),
    ).toBe("42501");
  });
  it("returns exactly the approved shape to exact-Session viewers/contributors with shared serializers", async () => {
    for (const user of [viewer, contributor]) {
      const payload = sessionViewerSchema.parse(await readSession(user));
      const detail = observationViewerSchema.parse(await readObservation(user));
      expect(payload.session).toEqual(detail.session);
      expect(payload.observations).toEqual([detail.observation]);
      expect(payload.session).toMatchObject({
        survey_id: session,
        state: "open",
        field_end: null,
        weather: "晴れ",
        air_temperature_c: 18.25,
        place: {
          field_name: "Reviewed Field",
          location: { name: "Current Area", code: "A", location_type: "subarea", archived: false },
        },
      });
      expect(detail.observation).toMatchObject({
        participant_entered_identification_status: "confirmed",
        current_scientific_name: "Participant species sp.",
      });
      expect(payload.place_history).toHaveLength(2);
      expect(payload.time_history).toHaveLength(1);
      expect(detail.place_history).toHaveLength(1);
      expect(detail.time_history).toHaveLength(1);
      expect(detail.place_history[0].old_place.location).toMatchObject({
        name: "Old Area",
        archived: true,
      });
      const text = JSON.stringify(payload);
      for (const sentinel of [
        site,
        location,
        oldLocation,
        parent,
        sibling,
        program,
        viewer.id,
        contributor.id,
        participants.get(contributor.id)!,
        archivedObservation,
        otherObservation,
        "PRIVATE_",
        "UNSELECTED_",
        "ARCHIVED_OBSERVATION",
        "OTHER_SESSION_OBSERVATION",
        "reference_latitude",
        "geometry_note",
        "35.123456",
        "139.123456",
      ])
        expect(text).not.toContain(sentinel);
      expect(text).not.toMatch(
        /"(?:id|owner_id|observer_id|location_id|site_id|reason|changed_by|identification_status|media\w*|notes|created_at|updated_at)"/,
      );
    }
  });
  it("denies management/place authority, other-Session membership and inactive intervals without enumeration", async () => {
    for (const user of [
      administrator,
      owner,
      leader,
      siteViewer,
      unrelatedLeader,
      otherMember,
      revoked,
      expired,
      scheduled,
    ]) {
      for (const id of [session, randomUUID()]) {
        await expect(readSession(user, id)).rejects.toMatchObject({
          code: "42501",
          message: "session_unavailable",
        });
      }
      for (const id of [observation, randomUUID()]) {
        await expect(readObservation(user, id)).rejects.toMatchObject({
          code: "42501",
          message: "observation_unavailable",
        });
      }
    }
    expect(
      await expectRejected(viewer, `select public.get_session_viewer_safe($1)`, [session], {
        is_anonymous: true,
      }),
    ).toBe("42501");
    expect(
      await expectRejected(viewer, `select public.get_observation_viewer_safe($1)`, [
        archivedObservation,
      ]),
    ).toBe("42501");
    expect(
      await expectRejected(viewer, `select public.get_session_viewer_safe($1)`, [legacySession]),
    ).toBe("42501");
    expect(
      await expectRejected(owner, `select public.get_observation_viewer_safe($1)`, [
        legacyObservation,
      ]),
    ).toBe("42501");
    expect(await expectRejected(viewer, `select public.get_session_viewer_safe(null)`)).toBe(
      "42501",
    );
    expect(await expectRejected(viewer, `select public.get_observation_viewer_safe(null)`)).toBe(
      "42501",
    );
  });
  it("does not infer media existence, upload state, extraction, derivative or private evidence", async () => {
    const before = await readSession(viewer);
    const beforeDetail = await readObservation(viewer);
    const id = randomUUID();
    const sync = randomUUID();
    const fixture = await admin.connect();
    try {
      await fixture.query("begin");
      // Deliberately retained otherwise-unavailable v2 evidence; no object/file
      // delivery is enabled. Replica mode is confined to this test fixture.
      await fixture.query("set local session_replication_role='replica'");
      await fixture.query(
        `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,
        media_type,storage_path,mime_type,file_size_bytes,original_filename,upload_status)
        values($1,$2,$3,$4,'image',$5,'image/jpeg',10,'PRIVATE_PHOTO','pending')`,
        [id, contributor.id, observation, sync, `${contributor.id}/${sync}/original.jpg`],
      );
      await fixture.query(
        `insert into public.media_metadata_extractions(owner_id,media_asset_id,extractor,extractor_version,gps_latitude,gps_longitude)
        values($1,$2,'PRIVATE_EXTRACTOR','1',35.123456,139.123456)`,
        [contributor.id, id],
      );
      await fixture.query(
        `insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
        values($1,'thumbnail',1,$2,'image/webp',1,1,10)`,
        [id, `${contributor.id}/${sync}/thumb.webp`],
      );
      await fixture.query("commit");
      for (const status of ["pending", "failed", "uploaded"]) {
        await fixture.query("begin");
        await fixture.query("set local session_replication_role='replica'");
        await fixture.query(
          `update public.media_assets set upload_status=$2::public.upload_status,
          uploaded_at=case when $2::public.upload_status='uploaded' then clock_timestamp() else null end where id=$1`,
          [id, status],
        );
        await fixture.query("commit");
        expect(await readSession(viewer)).toEqual(before);
        expect(await readObservation(viewer)).toEqual(beforeDetail);
      }
      for (const table of ["media_assets", "media_metadata_extractions"]) {
        expect(
          (
            await queryAs(viewer, `select * from public.${table} where owner_id=$1`, [
              contributor.id,
            ])
          ).rowCount,
        ).toBe(0);
      }
      expect(
        (
          await queryAs(viewer, `select * from public.media_derivatives where media_asset_id=$1`, [
            id,
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      await fixture.query("rollback");
      fixture.release();
    }
  });
  it("closes viewer raw disclosure while preserving contributor/v1 reads and writes", async () => {
    expect(
      (await queryAs(viewer, `select * from public.surveys where id=$1`, [session])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(viewer, `select * from public.observations where id=$1`, [observation]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(viewer, `select * from public.place_change_events where observation_id=$1`, [
          observation,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(
          viewer,
          `select * from public.observation_time_change_events where observation_id=$1`,
          [observation],
        )
      ).rowCount,
    ).toBe(0);
    await expect(
      queryAs(viewer, `select public.get_session_place_summary($1)`, [session]),
    ).rejects.toMatchObject({ code: "42501", message: "session_place_unavailable" });
    expect(
      (
        await queryAs<{ p: { locations: { id: string }[] } }>(
          viewer,
          `select public.resolve_safe_place_history_labels($1,$2) p`,
          [[site], [oldLocation, location]],
        )
      ).rows[0].p.locations,
    ).toEqual([]);
    expect(
      (await queryAs(contributor, `select * from public.observations where id=$1`, [observation]))
        .rowCount,
    ).toBe(1);
    expect(
      (await queryAs(owner, `select * from public.surveys where id=$1`, [legacySession])).rowCount,
    ).toBe(1);
    expect(
      (await queryAs(owner, `select * from public.observations where id=$1`, [legacyObservation]))
        .rowCount,
    ).toBe(1);
    expect(
      await expectRejected(viewer, `insert into public.observations(survey_id) values($1)`, [
        session,
      ]),
    ).toBe("42501");
    await queryAs(contributor, `update public.observations set abundance_text='少数' where id=$1`, [
      observation,
    ]);
    const columns = (
      await admin.query<{ name: string }>(
        `select column_name name from information_schema.columns where table_schema='public' and table_name='surveys'`,
      )
    ).rows.map((r) => r.name);
    expect(columns).toContain("field_ended_at");
    expect(columns).toContain("field_end_version");
    expect(
      (
        await admin.query(
          `select to_regprocedure('public.end_official_survey(uuid,text,timestamptz,text,text,uuid)') rpc`,
        )
      ).rows[0].rpc,
    ).not.toBeNull();
    expect(
      (
        await admin.query(
          `select to_regprocedure('public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)') rpc`,
        )
      ).rows[0].rpc,
    ).not.toBeNull();
  });
  it("uses inclusive valid_from and exclusive valid_until at one database statement instant", async () => {
    const boundaryUser = await createTestUser("s25a-boundary");
    users.push(boundaryUser);
    participants.set(
      boundaryUser.id,
      (
        await admin.query<{ id: string }>(
          `select id from public.participants where legacy_profile_id=$1`,
          [boundaryUser.id],
        )
      ).rows[0].id,
    );
    await grant(boundaryUser);
    for (const expire of [false, true]) {
      const client = await admin.connect();
      try {
        await client.query("begin");
        await client.query(`select set_config('request.jwt.claims',$1,true)`, [
          JSON.stringify({ sub: boundaryUser.id, is_anonymous: false, role: "authenticated" }),
        ]);
        // A single simple-query message fixes statement_timestamp for UPDATE
        // and RPC, so both exact boundaries are exercised without clock mocks.
        const attempt =
          client.query(`update public.session_memberships set valid_from=statement_timestamp()${expire ? "-interval '1 day',valid_until=statement_timestamp()" : ",valid_until=null"}
          where survey_id='${session}' and participant_id='${participants.get(boundaryUser.id)}';
          set local role authenticated; select public.get_session_viewer_safe('${session}');`);
        if (expire) await expect(attempt).rejects.toMatchObject({ code: "42501" });
        else await expect(attempt).resolves.toBeDefined();
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
    await asUser(boundaryUser, async (query) => {
      await query(`select pg_sleep(0.01)`);
      expect((await query(`select public.get_session_viewer_safe($1)`, [session])).rowCount).toBe(
        1,
      );
    });
  });
  it("reauthorizes canonical identity on each call and never inherits a revoked binding", async () => {
    const user = await createTestUser("s25a-identity");
    users.push(user);
    const participant = (
      await admin.query<{ id: string }>(
        `select id from public.participants where legacy_profile_id=$1`,
        [user.id],
      )
    ).rows[0].id;
    participants.set(user.id, participant);
    await grant(user);
    expect(sessionViewerSchema.safeParse(await readSession(user)).success).toBe(true);
    await admin.query(
      `update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where participant_id=$1 and revoked_at is null`,
      [participant],
    );
    await expect(readSession(user)).rejects.toMatchObject({
      code: "42501",
      message: "session_unavailable",
    });
    await expect(readObservation(user)).rejects.toMatchObject({
      code: "42501",
      message: "observation_unavailable",
    });
  });
  it("permits ended viewer assignment and retains only pre-archive effective safe reads", async () => {
    const endedSession = await makeSession(location);
    await grant(viewer, "viewer", endedSession);
    await grant(contributor, "contributor", endedSession);
    await grant(scheduled, "viewer", endedSession, "2099-01-01T00:00:00Z");
    await endOfficialSession(leader, endedSession);
    const ended = sessionViewerSchema.parse(await readSession(viewer, endedSession));
    expect(ended.session.state).toBe("ended");
    expect(ended.session.field_end).toEqual({ mode: "unknown", at: null });
    await grant(otherMember, "viewer", endedSession);
    expect(
      sessionViewerSchema.parse(await readSession(otherMember, endedSession)).session.state,
    ).toBe("ended");
    expect(
      await expectRejected(contributor, `insert into public.observations(survey_id) values($1)`, [
        endedSession,
      ]),
    ).toBe("42501");
    await queryAs(leader, `update public.surveys set archived_at=clock_timestamp() where id=$1`, [
      endedSession,
    ]);
    expect(sessionViewerSchema.parse(await readSession(viewer, endedSession)).session.state).toBe(
      "archived",
    );
    expect(
      sessionViewerSchema.parse(await readSession(contributor, endedSession)).session.state,
    ).toBe("archived");
    // A pre-existing scheduled interval may not first activate after archive.
    await admin.query(
      `update public.session_memberships set valid_from=(select archived_at from public.surveys where id=$1)
      where survey_id=$1 and participant_id=$2`,
      [endedSession, participants.get(scheduled.id)],
    );
    expect(
      await expectRejected(scheduled, `select public.get_session_viewer_safe($1)`, [endedSession]),
    ).toBe("42501");
    await queryAs(leader, `select public.revoke_session_membership($1,$2,'fixture')`, [
      endedSession,
      participants.get(viewer.id),
    ]);
    expect(
      await expectRejected(viewer, `select public.get_session_viewer_safe($1)`, [endedSession]),
    ).toBe("42501");
  });
});
