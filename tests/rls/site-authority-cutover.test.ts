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

let owner: TestUser;
let outsider: TestUser;
let viewer: TestUser;
let ownerParticipant: string;
let viewerParticipant: string;
const users: TestUser[] = [];
const upgrade = "select public.upgrade_site_authorization($1, $2::jsonb, $3::jsonb, $4)";
type Review = {
  id?: string;
  reviewed: boolean;
  name: string;
  updated_at: string;
  [key: string]: unknown;
};
type Fixture = {
  site: string;
  location: string;
  survey: string;
  siteReview: Review;
  locations: Review[];
};
function args(f: Fixture) {
  return [
    f.site,
    JSON.stringify(f.siteReview),
    JSON.stringify(f.locations),
    "reviewed safe catalog",
  ];
}

async function fixture(actor = owner): Promise<Fixture> {
  const site = (
    await queryAs(
      actor,
      `insert into public.sites
    (name, description, habitat_types, reference_latitude, reference_longitude)
    values ('PRIVATE SITE', 'PRIVATE DESCRIPTION', array['PRIVATE HABITAT'], 35.123456, 139.123456) returning id`,
    )
  ).rows[0].id;
  const location = (
    await queryAs(
      actor,
      `insert into public.locations
    (site_id, name, code, geometry_note, reference_latitude, reference_longitude)
    values ($1, 'PRIVATE LOCATION', 'PRIVATE CODE', 'PRIVATE GEOMETRY', 35.654321, 139.654321) returning id`,
      [site],
    )
  ).rows[0].id;
  const survey = (
    await queryAs(
      actor,
      `insert into public.surveys (site_id, location_id) values ($1,$2) returning id`,
      [site, location],
    )
  ).rows[0].id;
  const siteReview = (
    await admin.query(
      `select jsonb_build_object('reviewed', true, 'name', 'Safe Site',
    'description', 'Safe description', 'habitat_types', array['woodland'], 'updated_at', updated_at) as review
    from public.sites where id = $1`,
      [site],
    )
  ).rows[0].review as Review;
  const locations = (
    await admin.query(
      `select jsonb_build_object('id', id, 'reviewed', true, 'name', 'Safe Location',
    'code', 'A', 'location_type', location_type, 'parent_location_id', parent_location_id, 'updated_at', updated_at) as review
    from public.locations where site_id = $1`,
      [site],
    )
  ).rows.map((r) => r.review as Review);
  return { site, location, survey, siteReview, locations };
}

async function unchanged(f: Fixture) {
  const { rows } = await admin.query(
    `select authz_version, name, reference_latitude,
    (select count(*)::int from public.site_roles where site_id = s.id) roles,
    (select count(*)::int from public.site_role_events where site_id = s.id) events,
    (select count(*)::int from public.audit_events where target_id = s.id and action = 'site_authz_upgraded') audits,
    (select count(*)::int from private.site_sensitive_details where site_id = s.id) protected
    from public.sites s where id = $1`,
    [f.site],
  );
  expect(rows[0]).toEqual({
    authz_version: 1,
    name: "PRIVATE SITE",
    reference_latitude: 35.123456,
    roles: 0,
    events: 0,
    audits: 0,
    protected: 0,
  });
}

async function beginAs(client: PoolClient, user = owner) {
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
  owner = await createTestUser("s14-owner");
  outsider = await createTestUser("s14-outsider");
  viewer = await createTestUser("s14-viewer");
  users.push(owner, outsider, viewer);
  ownerParticipant = (
    await admin.query(`select id from public.participants where legacy_profile_id = $1`, [owner.id])
  ).rows[0].id;
  viewerParticipant = (
    await admin.query(`select id from public.participants where legacy_profile_id = $1`, [
      viewer.id,
    ])
  ).rows[0].id;
});
afterAll(async () => {
  await admin.query(
    `delete from private.location_sensitive_details where location_id in
    (select l.id from public.locations l join public.sites s on s.id = l.site_id where s.owner_id = any($1::uuid[]))`,
    [users.map((u) => u.id)],
  );
  await admin.query(
    `delete from private.site_sensitive_details where site_id in
    (select id from public.sites where owner_id = any($1::uuid[]))`,
    [users.map((u) => u.id)],
  );
  await deleteTestUsers(users);
  await closeDb();
});

describe("S1.4 atomic cutover", () => {
  it("retains all originals privately, creates steward/event/audit, leaves attached Surveys at v1", async () => {
    const f = await fixture();
    await queryAs(owner, upgrade, args(f));
    expect(
      (
        await admin.query(
          `select authz_version, name, description, habitat_types, reference_latitude, reference_longitude from public.sites where id=$1`,
          [f.site],
        )
      ).rows[0],
    ).toEqual({
      authz_version: 2,
      name: "Safe Site",
      description: "Safe description",
      habitat_types: ["woodland"],
      reference_latitude: null,
      reference_longitude: null,
    });
    expect(
      (
        await admin.query(
          `select reference_latitude, reference_longitude, legacy_name, legacy_description, legacy_habitat_types from private.site_sensitive_details where site_id=$1`,
          [f.site],
        )
      ).rows[0],
    ).toEqual({
      reference_latitude: 35.123456,
      reference_longitude: 139.123456,
      legacy_name: "PRIVATE SITE",
      legacy_description: "PRIVATE DESCRIPTION",
      legacy_habitat_types: ["PRIVATE HABITAT"],
    });
    expect(
      (
        await admin.query(
          `select reference_latitude, reference_longitude, geometry_note, legacy_name, legacy_code from private.location_sensitive_details where location_id=$1`,
          [f.location],
        )
      ).rows[0],
    ).toEqual({
      reference_latitude: 35.654321,
      reference_longitude: 139.654321,
      geometry_note: "PRIVATE GEOMETRY",
      legacy_name: "PRIVATE LOCATION",
      legacy_code: "PRIVATE CODE",
    });
    expect(
      (
        await admin.query(
          `select reference_latitude, reference_longitude, geometry_note, name, code from public.locations where id=$1`,
          [f.location],
        )
      ).rows[0],
    ).toEqual({
      reference_latitude: null,
      reference_longitude: null,
      geometry_note: null,
      name: "Safe Location",
      code: "A",
    });
    const role = (
      await admin.query(
        `select participant_id, role, status, valid_until, generation from public.site_roles where site_id=$1`,
        [f.site],
      )
    ).rows;
    expect(role).toEqual([
      {
        participant_id: ownerParticipant,
        role: "steward",
        status: "active",
        valid_until: null,
        generation: "1",
      },
    ]);
    const events = await admin.query(
      `select e.action, e.generation, a.action audit, a.target_type, e.correlation_id = a.correlation_id correlated
      from public.site_role_events e join public.audit_events a on a.target_id = e.site_id where e.site_id=$1`,
      [f.site],
    );
    expect(events.rows).toEqual([
      {
        action: "granted",
        generation: "1",
        audit: "site_authz_upgraded",
        target_type: "site",
        correlated: true,
      },
    ]);
    expect(
      (await admin.query(`select authz_version from public.surveys where id=$1`, [f.survey]))
        .rows[0].authz_version,
    ).toBe(1);
    const catalog = (
      await queryAs(owner, `select public.get_site_safe_catalog($1) catalog`, [f.site])
    ).rows[0].catalog;
    expect(JSON.stringify(catalog)).not.toMatch(
      /PRIVATE|reference_latitude|reference_longitude|geometry_note|35\.123456|139\.654321/,
    );
    expect(await expectRejected(owner, upgrade, args(f))).toBe("23514");
    await expect(
      admin.query(`update public.sites set authz_version=1 where id=$1`, [f.site]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it.each([
    "site unreviewed",
    "missing field",
    "missing location",
    "duplicate location",
    "foreign location",
    "stale set",
    "stale site",
    "stale location",
  ])("rejects %s without partial writes", async (kind) => {
    const f = await fixture();
    if (kind === "site unreviewed") f.siteReview.reviewed = false;
    if (kind === "missing field") delete f.siteReview.description;
    if (kind === "missing location") f.locations = [];
    if (kind === "duplicate location") f.locations.push(f.locations[0]);
    if (kind === "foreign location") f.locations[0].id = (await fixture()).location;
    if (kind === "stale set")
      await queryAs(owner, `insert into public.locations(site_id,name) values($1,'Later')`, [
        f.site,
      ]);
    if (kind === "stale site") f.siteReview.updated_at = "2000-01-01T00:00:00Z";
    if (kind === "stale location") f.locations[0].updated_at = "2000-01-01T00:00:00Z";
    expect(await expectRejected(owner, upgrade, args(f))).toBe("22023");
    await unchanged(f);
  });

  it("rejects outsider, global administrator, anon, and forged cutover GUC", async () => {
    const f = await fixture();
    expect(await expectRejected(outsider, upgrade, args(f))).toBe("42501");
    await admin.query(
      `insert into public.global_administrators(participant_id,grant_reason) values($1,'test admin')`,
      [viewerParticipant],
    );
    expect(await expectRejected(viewer, upgrade, args(f))).toBe("42501");
    expect(await expectRejected(null, upgrade, args(f))).toBe("42501");
    const c = await admin.connect();
    try {
      await beginAs(c);
      await c.query(`select set_config('satoyama.site_cutover',$1,true)`, [f.site]);
      await expect(
        c.query(`update public.sites set authz_version=2 where id=$1`, [f.site]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.query("rollback");
      c.release();
    }
    await unchanged(f);
  });

  it.each(["missing", "ambiguous", "disabled", "unconfirmed", "guest", "revoked binding"])(
    "rejects %s identity (damaged fixtures roll back)",
    async (kind) => {
      const f = await fixture();
      const c = await admin.connect();
      try {
        await c.query("begin");
        if (kind === "missing")
          await c.query(`update public.participants set legacy_profile_id=null where id=$1`, [
            ownerParticipant,
          ]);
        if (kind === "ambiguous") {
          await c.query(
            `alter table public.participants drop constraint participants_legacy_profile_id_key`,
          );
          await c.query(
            `insert into public.participants(origin_kind,current_kind,legacy_profile_id) values('account','account',$1)`,
            [owner.id],
          );
        }
        if (kind === "disabled")
          await c.query(`update public.participants set status='disabled' where id=$1`, [
            ownerParticipant,
          ]);
        if (kind === "unconfirmed")
          await c.query(
            `update auth.users set email_confirmed_at=null, phone_confirmed_at=null where id=$1`,
            [owner.id],
          );
        if (kind === "guest") {
          await c.query("set local session_replication_role='replica'");
          await c.query(
            `update public.participants set origin_kind='guest',current_kind='guest' where id=$1`,
            [ownerParticipant],
          );
          await c.query(
            `update public.participant_auth_bindings set auth_kind='anonymous' where auth_subject=$1`,
            [owner.id],
          );
          await c.query(`update auth.users set is_anonymous=true where id=$1`, [owner.id]);
          await c.query("set local session_replication_role='origin'");
        }
        if (kind === "revoked binding")
          await c.query(
            `update public.participant_auth_bindings set revoked_at=now(),revoke_reason='test' where auth_subject=$1`,
            [owner.id],
          );
        await c.query(`select set_config('request.jwt.claims',$1,true)`, [
          JSON.stringify({ sub: owner.id, is_anonymous: kind === "guest", role: "authenticated" }),
        ]);
        await c.query("set local role authenticated");
        await expect(c.query(upgrade, args(f))).rejects.toMatchObject({
          code: expect.stringMatching(/23514|42501/),
        });
      } finally {
        await c.query("rollback");
        c.release();
      }
      await unchanged(f);
    },
  );

  it.each([
    "orphan",
    "foreign parent",
    "cycle",
    "projection",
    "event",
    "protected conflict",
    "late safe failure",
    "audit failure",
  ])("fails closed on %s and rolls back inventory", async (kind) => {
    const f = await fixture();
    const c = await admin.connect();
    try {
      await c.query("begin");
      if (["orphan", "foreign parent", "cycle"].includes(kind)) {
        await c.query("set local session_replication_role='replica'");
        if (kind === "cycle") {
          const other = (
            await c.query(
              `insert into public.locations(site_id,name,parent_location_id) values($1,'Cycle',$2) returning id, updated_at`,
              [f.site, f.location],
            )
          ).rows[0];
          await c.query(`update public.locations set parent_location_id=$2 where id=$1`, [
            f.location,
            other.id,
          ]);
          f.locations.push({
            ...f.locations[0],
            id: other.id,
            code: "B",
            parent_location_id: f.location,
          });
          f.locations[0].parent_location_id = other.id;
        } else {
          const parent = kind === "orphan" ? randomUUID() : (await fixture()).location;
          await c.query(`update public.locations set parent_location_id=$2 where id=$1`, [
            f.location,
            parent,
          ]);
          f.locations[0].parent_location_id = parent;
        }
        for (const r of f.locations)
          r.updated_at = (
            await c.query(`select updated_at::text as t from public.locations where id=$1`, [r.id])
          ).rows[0].t;
        await c.query("set local session_replication_role='origin'");
      }
      if (kind === "projection")
        await c.query(
          `insert into public.site_roles(site_id,participant_id,role,generation,granted_by_participant_id,grant_reason) values($1,$2,'viewer',1,$2,'invalid')`,
          [f.site, ownerParticipant],
        );
      if (kind === "event")
        await c.query(
          `insert into public.site_role_events(site_id,participant_id,action,role_after,status_after,valid_from,generation,actor_participant_id,reason,correlation_id) values($1,$2,'granted','viewer','active',now(),1,$2,'invalid',$3)`,
          [f.site, ownerParticipant, randomUUID()],
        );
      if (kind === "protected conflict")
        await c.query(
          `insert into private.site_sensitive_details(site_id,internal_notes) values($1,'retain me')`,
          [f.site],
        );
      if (kind === "late safe failure") f.locations[0].name = "";
      if (kind === "audit failure") f.siteReview.name = "Safe Site";
      await c.query("savepoint before_cutover");
      await c.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: owner.id, is_anonymous: false, role: "authenticated" }),
      ]);
      await c.query("set local role authenticated");
      const params = args(f);
      if (kind === "audit failure") params[3] = "x".repeat(2001);
      await expect(c.query(upgrade, params)).rejects.toMatchObject({
        code: expect.stringMatching(/23503|23514|23505/),
      });
      await c.query("rollback to savepoint before_cutover");
      expect(
        (await c.query(`select authz_version,name from public.sites where id=$1`, [f.site]))
          .rows[0],
      ).toEqual({ authz_version: 1, name: "PRIVATE SITE" });
      expect(
        (
          await c.query(
            `select count(*)::int n from private.location_sensitive_details where location_id=$1`,
            [f.location],
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      await c.query("rollback");
      c.release();
    }
    await unchanged(f);
  });

  it("migrates archived Site and archived Locations without reopening them", async () => {
    const f = await fixture();
    await queryAs(owner, `update public.sites set archived_at=now() where id=$1`, [f.site]);
    await queryAs(owner, `update public.locations set archived_at=now() where id=$1`, [f.location]);
    f.siteReview.updated_at = (
      await admin.query(`select updated_at::text t from public.sites where id=$1`, [f.site])
    ).rows[0].t;
    f.locations[0].updated_at = (
      await admin.query(`select updated_at::text t from public.locations where id=$1`, [f.location])
    ).rows[0].t;
    await queryAs(owner, upgrade, args(f));
    expect(
      (
        await admin.query(`select archived_at is not null archived from public.sites where id=$1`, [
          f.site,
        ])
      ).rows[0].archived,
    ).toBe(true);
    expect(
      await expectRejected(owner, `select public.update_site_safe($1,'rename',null,'{}')`, [
        f.site,
      ]),
    ).toBe("23514");
  });

  it("reaches the version flip only after inventory, safe fields, role, event and audit; a final failure rolls everything back", async () => {
    const f = await fixture();
    const c = await admin.connect();
    try {
      await c.query("begin");
      await c.query(`create function private.s14_test_flip_order() returns trigger
        language plpgsql security definer set search_path='' as $test$
        begin
          if new.authz_version = 2 and old.authz_version = 1 then
            if new.reference_latitude is not null or new.name <> 'Safe Site'
              or not exists(select 1 from private.site_sensitive_details where site_id=new.id and legacy_name='PRIVATE SITE')
              or not exists(select 1 from public.site_roles where site_id=new.id and role='steward' and generation=1)
              or not exists(select 1 from public.site_role_events where site_id=new.id)
              or not exists(select 1 from public.audit_events where target_id=new.id and action='site_authz_upgraded')
              or exists(select 1 from public.locations where site_id=new.id and (geometry_note is not null or reference_latitude is not null)) then
              raise exception 'incorrect_flip_order';
            end if;
            raise exception 'verified_flip_order_then_failure';
          end if;
          return new;
        end $test$;
        create trigger sites_99_test_flip before update on public.sites for each row execute function private.s14_test_flip_order()`);
      await c.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: owner.id, is_anonymous: false, role: "authenticated" }),
      ]);
      await c.query("set local role authenticated");
      await expect(c.query(upgrade, args(f))).rejects.toMatchObject({
        message: "verified_flip_order_then_failure",
      });
    } finally {
      await c.query("rollback");
      c.release();
    }
    await unchanged(f);
  });

  it("keeps new structural helpers and protected storage closed to all clients", async () => {
    for (const user of [owner, viewer, outsider, null]) {
      for (const sql of [
        `select private.assert_location_in_site(null,null)`,
        `select private.lock_location_site_mutation()`,
        `select * from private.site_sensitive_details`,
        `select * from private.location_sensitive_details`,
      ])
        expect(await expectRejected(user, sql)).toBe("42501");
    }
    const acl =
      await admin.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='private' and p.proname in ('assert_location_in_site','guard_site_cutover','lock_location_site_mutation','guard_direct_location_mutation')
      and (has_function_privilege('authenticated',p.oid,'execute') or has_function_privilege('anon',p.oid,'execute'))`);
    expect(acl.rows).toEqual([]);
  });
});

describe("S1.4 Site v2 + Survey v1 compatibility", () => {
  it("preserves owner science, safe history, place correction and denies Site/Program authority inheritance", async () => {
    const f = await fixture();
    // Existing history references legacy labels before review.
    await queryAs(owner, `select public.correct_survey_place($1,$2,null,'before cutover')`, [
      f.survey,
      f.site,
    ]);
    await queryAs(owner, upgrade, args(f));
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'safe catalog only')`, [
      f.site,
      viewerParticipant,
    ]);
    const program = (await queryAs(viewer, `select public.create_program('Program', 'test') id`))
      .rows[0].id;
    await queryAs(viewer, `select public.grant_program_leader($1,$2,null,'leader only')`, [
      program,
      viewerParticipant,
    ]);
    expect(
      (await queryAs(viewer, `select * from public.surveys where id=$1`, [f.survey])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(viewer, `select * from public.observations where survey_id=$1`, [f.survey]))
        .rowCount,
    ).toBe(0);
    expect(
      await expectRejected(viewer, `insert into public.observations(survey_id) values($1)`, [
        f.survey,
      ]),
    ).toBe("42501");
    for (const table of ["sites", "locations"])
      expect(
        (
          await queryAs(owner, `select * from public.${table} where id=$1`, [
            table === "sites" ? f.site : f.location,
          ])
        ).rowCount,
      ).toBe(0);
    const observation = (
      await queryAs(
        owner,
        `insert into public.observations(survey_id,location_id) values($1,$2) returning id`,
        [f.survey, f.location],
      )
    ).rows[0].id;
    expect(
      (
        await queryAs(owner, `update public.observations set notes='continued' where id=$1`, [
          observation,
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (await queryAs(owner, `update public.surveys set notes='continued' where id=$1`, [f.survey]))
        .rowCount,
    ).toBe(1);
    await queryAs(owner, `select public.correct_survey_place($1,$2,$3,'after cutover')`, [
      f.survey,
      f.site,
      f.location,
    ]);
    await queryAs(owner, `select public.correct_observation_place($1,null,'clear')`, [observation]);
    await queryAs(owner, `select public.correct_observation_place($1,$2,'restore')`, [
      observation,
      f.location,
    ]);
    const other = await fixture();
    expect(
      await expectRejected(owner, `select public.correct_survey_place($1,$2,null,'move')`, [
        f.survey,
        other.site,
      ]),
    ).toBe("23514");
    expect(
      await expectRejected(
        owner,
        `insert into public.observations(survey_id,location_id) values($1,$2)`,
        [f.survey, other.location],
      ),
    ).toBe("23514");
    const foreignSite = (
      await queryAs(outsider, `insert into public.sites(name) values('foreign') returning id`)
    ).rows[0].id;
    const foreignLocation = (
      await queryAs(
        outsider,
        `insert into public.locations(site_id,name) values($1,'foreign') returning id`,
        [foreignSite],
      )
    ).rows[0].id;
    for (const invalid of [randomUUID(), foreignLocation]) {
      expect(
        await expectRejected(owner, `select public.correct_observation_place($1,$2,'smuggle')`, [
          observation,
          invalid,
        ]),
      ).toBe("23503");
    }
    const labels = (
      await queryAs(owner, `select public.resolve_safe_place_history_labels($1,$2) labels`, [
        [f.site, other.site],
        [f.location, other.location],
      ])
    ).rows[0].labels;
    expect(labels).toEqual({
      sites: [{ id: f.site, name: "Safe Site" }],
      locations: [{ id: f.location, name: "Safe Location", code: "A" }],
    });
    expect(
      (
        await queryAs(viewer, `select public.resolve_safe_place_history_labels($1,$2) labels`, [
          [f.site],
          [f.location],
        ])
      ).rows[0].labels,
    ).toEqual({ sites: [], locations: [] });
    // Owner retains transition catalog even with no remaining Site role.
    await queryAs(owner, `select public.grant_site_role($1,$2,'steward',null,'replacement')`, [
      f.site,
      viewerParticipant,
    ]);
    await queryAs(viewer, `select public.revoke_site_role($1,$2,'remove site role')`, [
      f.site,
      ownerParticipant,
    ]);
    expect(await expectRejected(owner, `select public.get_site_safe_catalog($1)`, [f.site])).toBe(
      "42501",
    );
    const catalog = (
      await queryAs(owner, `select public.get_legacy_survey_place_catalog($1) catalog`, [f.survey])
    ).rows[0].catalog;
    expect(catalog.site.name).toBe("Safe Site");
    expect(JSON.stringify(catalog)).not.toMatch(/PRIVATE|reference_latitude|geometry_note/);
    expect(
      await expectRejected(viewer, `select public.get_legacy_survey_place_catalog($1)`, [f.survey]),
    ).toBe("42501");
  });
});

describe("S1.4 deterministic serialization", () => {
  it("rejects a binding replaced while cutover waits for the identity lock", async () => {
    const actor = await createTestUser("s14-binding-race");
    users.push(actor);
    const f = await fixture(actor);
    const revoker = await admin.connect();
    const cutter = await admin.connect();
    try {
      await revoker.query("begin");
      const binding = (
        await revoker.query(
          `select * from public.participant_auth_bindings
        where auth_subject=$1 and revoked_at is null for update`,
          [actor.id],
        )
      ).rows[0];
      await revoker.query(
        `update public.participant_auth_bindings set revoked_at=now(), revoke_reason='replacement'
        where id=$1`,
        [binding.id],
      );
      await revoker.query(
        `insert into public.participant_auth_bindings
        (auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch) values($1,$1,$2,'permanent',2)`,
        [actor.id, binding.participant_id],
      );
      await beginAs(cutter, actor);
      const pid = (await cutter.query(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = cutter.query(upgrade, args(f)).then(
        () => "allowed",
        (error: { code: string }) => error.code,
      );
      await expect
        .poll(
          async () =>
            (await admin.query(`select wait_event_type from pg_stat_activity where pid=$1`, [pid]))
              .rows[0]?.wait_event_type,
        )
        .toBe("Lock");
      await revoker.query("commit");
      expect(await pending).toBe("42501");
      await cutter.query("rollback");
      await unchanged(f);
    } finally {
      await revoker.query("rollback");
      await cutter.query("rollback");
      revoker.release();
      cutter.release();
    }
  });

  it.each(["site update", "location insert", "location update"])(
    "no stale %s commits after cutover",
    async (kind) => {
      const f = await fixture();
      const cutter = await admin.connect();
      const stale = await admin.connect();
      try {
        await beginAs(cutter);
        await cutter.query(upgrade, args(f));
        await beginAs(stale);
        const pid = (await stale.query(`select pg_backend_pid() pid`)).rows[0].pid;
        const sql =
          kind === "site update"
            ? `update public.sites set name='STALE' where id=$1`
            : kind === "location update"
              ? `update public.locations set name='STALE' where id=$1`
              : `insert into public.locations(site_id,name) values($1,'STALE')`;
        const pending = stale.query(sql, [kind === "location update" ? f.location : f.site]).then(
          (r) => ({ count: r.rowCount, code: "" }),
          (e: { code: string }) => ({ count: 0, code: e.code }),
        );
        await expect
          .poll(
            async () =>
              (
                await admin.query(`select wait_event_type from pg_stat_activity where pid=$1`, [
                  pid,
                ])
              ).rows[0]?.wait_event_type,
          )
          .toBe("Lock");
        await cutter.query("commit");
        const result = await pending;
        if (result.code) expect(result.code).toBe("42501");
        else expect(result.count).toBe(0);
        await stale.query(result.code ? "rollback" : "commit");
        expect(
          (await admin.query(`select name from public.sites where id=$1`, [f.site])).rows[0].name,
        ).toBe("Safe Site");
        expect(
          (
            await admin.query(`select name from public.locations where site_id=$1`, [f.site])
          ).rows.map((r) => r.name),
        ).toEqual(["Safe Location"]);
      } finally {
        await cutter.query("rollback");
        await stale.query("rollback");
        cutter.release();
        stale.release();
      }
    },
  );
});
