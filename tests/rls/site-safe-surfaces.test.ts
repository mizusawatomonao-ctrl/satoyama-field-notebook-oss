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

let steward: TestUser;
let viewer: TestUser;
let outsider: TestUser;
let otherSteward: TestUser;
let guest: TestUser;
let stewardParticipant: string;
let viewerParticipant: string;
let otherStewardParticipant: string;
let siteId: string;
let otherSiteId: string;
let v1SiteId: string;
let locationId: string;
let childId: string;
const users: TestUser[] = [];

async function participantId(user: TestUser): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `select id from public.participants where legacy_profile_id = $1`,
    [user.id],
  );
  return rows[0].id;
}

async function createSite(user: TestUser, name: string): Promise<string> {
  return (await queryAs<{ id: string }>(user, `select public.create_site_v2($1) as id`, [name]))
    .rows[0].id;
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
  steward = await createTestUser("s13-steward");
  viewer = await createTestUser("s13-viewer");
  outsider = await createTestUser("s13-outsider");
  otherSteward = await createTestUser("s13-other-steward");
  users.push(steward, viewer, outsider, otherSteward);
  [stewardParticipant, viewerParticipant, otherStewardParticipant] = await Promise.all(
    [steward, viewer, otherSteward].map(participantId),
  );

  guest = {
    id: randomUUID(),
    email: `s13-guest-${randomUUID().slice(0, 8)}@rls-test.local`,
  };
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `insert into auth.users
         (id, email, is_anonymous, raw_user_meta_data, raw_app_meta_data, aud, role)
       values ($1, $2, true, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')`,
      [guest.id, guest.email],
    );
    const participant = await client.query<{ id: string }>(
      `insert into public.participants (origin_kind, current_kind, status)
       values ('guest', 'guest', 'active') returning id`,
    );
    await client.query(
      `insert into public.participant_auth_bindings
         (auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch)
       values ($1, $1, $2, 'anonymous', 1)`,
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

  siteId = await createSite(steward, "Safe Site");
  otherSiteId = await createSite(otherSteward, "Other Safe Site");
  v1SiteId = (
    await queryAs<{ id: string }>(
      steward,
      `insert into public.sites (name) values ('Legacy Site') returning id`,
    )
  ).rows[0].id;
  await queryAs(steward, `select public.grant_site_role($1, $2, 'viewer', null, 'S1.3 viewer')`, [
    siteId,
    viewerParticipant,
  ]);
  await queryAs(
    steward,
    `select public.grant_site_role($1, $2, 'steward', null, 'S1.3 second steward')`,
    [siteId, otherStewardParticipant],
  );
});

afterAll(async () => {
  await admin.query(`delete from private.location_sensitive_details where location_id = $1`, [
    locationId,
  ]);
  await admin.query(`delete from private.site_sensitive_details where site_id = $1`, [siteId]);
  await deleteTestUsers(users);
  await closeDb();
});

describe("S1.3 safe Site catalog", () => {
  it("creates an eligible v2 Site with an atomic initial steward and event", async () => {
    const { rows } = await admin.query<{
      authz_version: number;
      owner_id: string;
      creator_participant_id: string;
      role: string;
      generation: string;
      valid_until: string | null;
      action: string;
    }>(
      `select s.authz_version, s.owner_id, s.creator_participant_id,
              sr.role, sr.generation, sr.valid_until, e.action
         from public.sites s
         join public.site_roles sr on sr.site_id = s.id
         join public.site_role_events e
           on e.site_id = s.id and e.participant_id = sr.participant_id
        where s.id = $1 and sr.participant_id = $2 and e.generation = 1`,
      [siteId, stewardParticipant],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      authz_version: 2,
      owner_id: steward.id,
      creator_participant_id: stewardParticipant,
      role: "steward",
      generation: "1",
      valid_until: null,
      action: "granted",
    });
    expect(
      await expectRejected(guest, `select public.create_site_v2('Guest Site')`, [], {
        is_anonymous: true,
      }),
    ).toBe("42501");
    expect(
      await expectRejected(
        steward,
        `insert into public.sites (name, authz_version)
      values ('Forged', 2)`,
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        steward,
        `update public.sites set authz_version = 2
      where id = $1`,
        [v1SiteId],
      ),
    ).toBe("42501");
  });

  it("returns only allowlisted v2 Sites and Locations to active roles", async () => {
    const first = await queryAs<{ id: string }>(
      steward,
      `select public.create_location_v2($1, null, 'area', 'A', 'Safe Area') as id`,
      [siteId],
    );
    locationId = first.rows[0].id;
    childId = (
      await queryAs<{ id: string }>(
        steward,
        `select public.create_location_v2($1, $2, 'subarea', 'A-1', 'Safe Child') as id`,
        [siteId, locationId],
      )
    ).rows[0].id;
    await admin.query(
      `update public.sites
      set reference_latitude = 35, reference_longitude = 139 where id = $1`,
      [siteId],
    );
    await admin.query(
      `update public.locations
      set reference_latitude = 35, reference_longitude = 139,
          geometry_note = 'Protected geometry note' where id = $1`,
      [locationId],
    );
    await admin.query(
      `insert into private.site_sensitive_details
      (site_id, protected_label, internal_notes)
      values ($1, 'Protected Site', 'Hidden Site Note')`,
      [siteId],
    );
    await admin.query(
      `insert into private.location_sensitive_details
      (location_id, protected_label, internal_notes)
      values ($1, 'Protected Location', 'Hidden Location Note')`,
      [locationId],
    );
    await queryAs(
      otherSteward,
      `select public.create_location_v2($1, null, 'area', null, 'Other')`,
      [otherSiteId],
    );
    for (const user of [steward, viewer]) {
      const listed = await queryAs<{ site: Record<string, unknown> }>(
        user,
        `select public.list_accessible_sites_safe() as site`,
      );
      expect(listed.rows.some(({ site }) => site.id === siteId)).toBe(true);
      expect(listed.rows.some(({ site }) => site.id === v1SiteId)).toBe(false);
      const { rows } = await queryAs<{
        catalog: {
          site: Record<string, unknown>;
          locations: Record<string, unknown>[];
        };
      }>(user, `select public.get_site_safe_catalog($1) as catalog`, [siteId]);
      expect(Object.keys(rows[0].catalog.site).sort()).toEqual([
        "archived_at",
        "created_at",
        "description",
        "habitat_types",
        "id",
        "name",
        "updated_at",
      ]);
      expect(rows[0].catalog.locations.map((l) => l.id).sort()).toEqual(
        [locationId, childId].sort(),
      );
      for (const location of rows[0].catalog.locations) {
        expect(Object.keys(location).sort()).toEqual([
          "archived_at",
          "code",
          "created_at",
          "id",
          "location_type",
          "name",
          "parent_location_id",
          "site_id",
          "updated_at",
        ]);
      }
      expect(JSON.stringify(rows[0].catalog)).not.toMatch(
        /owner_id|creator_participant_id|reference_latitude|reference_longitude|geometry_note|authz_version|protected_label/,
      );
      expect(JSON.stringify(rows[0].catalog)).not.toMatch(
        /Protected Site|Protected Location|Hidden Site Note|Hidden Location Note/,
      );
      expect(
        (await queryAs(user, `select id from public.sites where id = $1`, [siteId])).rowCount,
      ).toBe(0);
      expect(
        (await queryAs(user, `select id from public.locations where site_id = $1`, [siteId]))
          .rowCount,
      ).toBe(0);
    }
    expect((await queryAs(outsider, `select public.list_accessible_sites_safe()`)).rowCount).toBe(
      0,
    );
    expect(
      await expectRejected(outsider, `select public.get_site_safe_catalog($1)`, [siteId]),
    ).toBe("42501");
    expect(
      await expectRejected(viewer, `select public.get_site_safe_catalog($1)`, [otherSiteId]),
    ).toBe("42501");
    expect(await expectRejected(steward, `select * from private.site_sensitive_details`)).toBe(
      "42501",
    );
    expect(await expectRejected(viewer, `select * from private.location_sensitive_details`)).toBe(
      "42501",
    );
  });

  it("denies expired or revoked viewers immediately", async () => {
    const expired = new Date(Date.now() + 60_000).toISOString();
    await queryAs(steward, `select public.grant_site_role($1, $2, 'viewer', $3, 'expiry test')`, [
      siteId,
      viewerParticipant,
      expired,
    ]);
    await admin.query(
      `update public.site_roles
          set valid_from = now() - interval '2 seconds',
              valid_until = now() - interval '1 second'
      where site_id = $1 and participant_id = $2`,
      [siteId, viewerParticipant],
    );
    expect((await queryAs(viewer, `select public.list_accessible_sites_safe()`)).rowCount).toBe(0);
    await queryAs(steward, `select public.grant_site_role($1, $2, 'viewer', null, 'restore')`, [
      siteId,
      viewerParticipant,
    ]);
    await queryAs(steward, `select public.revoke_site_role($1, $2, 'revoke test')`, [
      siteId,
      viewerParticipant,
    ]);
    expect((await queryAs(viewer, `select public.list_accessible_sites_safe()`)).rowCount).toBe(0);
  });
});

describe("S1.3 safe mutation and structure", () => {
  it("allows only stewards to change safe Site fields", async () => {
    const { rows } = await queryAs<{ site: Record<string, unknown> }>(
      steward,
      `select public.update_site_safe($1, 'Renamed', 'Safe description', array['woodland']) as site`,
      [siteId],
    );
    expect(rows[0].site.name).toBe("Renamed");
    for (const user of [viewer, outsider]) {
      expect(
        await expectRejected(user, `select public.update_site_safe($1, 'Forbidden', null, '{}')`, [
          siteId,
        ]),
      ).toBe("42501");
    }
    const raw = await admin.query(
      `select owner_id, creator_participant_id, authz_version,
      reference_latitude, reference_longitude from public.sites where id = $1`,
      [siteId],
    );
    expect(raw.rows[0]).toMatchObject({
      owner_id: steward.id,
      creator_participant_id: stewardParticipant,
      authz_version: 2,
      reference_latitude: 35,
      reference_longitude: 139,
    });
  });

  it("rejects wrong, missing, self, and cyclic parents and site transfer", async () => {
    const otherLocation = (
      await queryAs<{ id: string }>(
        otherSteward,
        `select public.create_location_v2($1, null, 'area', null, 'Other Parent') as id`,
        [otherSiteId],
      )
    ).rows[0].id;
    const parentError = async (statement: string, params: unknown[]) => {
      try {
        await queryAs(steward, statement, params);
      } catch (error) {
        const rejected = error as { code?: string; message?: string };
        if (rejected.code && rejected.message) {
          return { code: rejected.code, message: rejected.message };
        }
        throw error;
      }
      throw new Error("expected parent validation to reject the statement");
    };
    const createStatement = `select public.create_location_v2($1, $2, 'area', null, 'Invalid Parent')`;
    const missingCreate = await parentError(createStatement, [siteId, randomUUID()]);
    const foreignCreate = await parentError(createStatement, [siteId, otherLocation]);
    expect(missingCreate).toEqual({ code: "23503", message: "location_parent_unavailable" });
    expect(foreignCreate).toEqual(missingCreate);
    expect(
      await expectRejected(
        steward,
        `select public.update_location_safe($1, $1, 'area', 'A', 'Self')`,
        [locationId],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        steward,
        `select public.update_location_safe($1, $2, 'area', 'A', 'Cycle')`,
        [locationId, childId],
      ),
    ).toBe("23514");
    const updateStatement = `select public.update_location_safe($1, $2, 'area', 'A', 'Invalid Parent')`;
    const missingUpdate = await parentError(updateStatement, [locationId, randomUUID()]);
    const foreignUpdate = await parentError(updateStatement, [locationId, otherLocation]);
    expect(missingUpdate).toEqual(missingCreate);
    expect(foreignUpdate).toEqual(missingCreate);
    expect(
      (
        await queryAs(steward, `update public.locations set site_id = $2 where id = $1`, [
          locationId,
          otherSiteId,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      admin.query(`update public.locations set site_id = $2 where id = $1`, [
        locationId,
        otherSiteId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("updates safe Location fields but denies viewer and direct v2 DML", async () => {
    const { rows } = await queryAs<{ location: Record<string, unknown> }>(
      steward,
      `select public.update_location_safe($1, null, 'route', 'R', 'Safe Route') as location`,
      [childId],
    );
    expect(rows[0].location).toMatchObject({ name: "Safe Route", code: "R" });
    for (const user of [viewer, outsider]) {
      expect(
        await expectRejected(
          user,
          `select public.create_location_v2($1, null, 'area', null, 'Denied')`,
          [siteId],
        ),
      ).toBe("42501");
      expect(
        await expectRejected(
          user,
          `select public.update_location_safe($1, null, 'area', null, 'Denied')`,
          [childId],
        ),
      ).toBe("42501");
    }
    expect(
      await expectRejected(
        steward,
        `insert into public.locations (site_id, name) values ($1, 'Direct')`,
        [siteId],
      ),
    ).toBe("42501");
    expect(
      (
        await queryAs(steward, `update public.locations set name = 'Direct' where id = $1`, [
          childId,
        ])
      ).rowCount,
    ).toBe(0);
    const raw = await admin.query(
      `select reference_latitude, reference_longitude, geometry_note
      from public.locations where id = $1`,
      [childId],
    );
    expect(raw.rows[0]).toMatchObject({
      reference_latitude: null,
      reference_longitude: null,
      geometry_note: null,
    });
  });

  it("rejects safe mutation of an archived Location", async () => {
    const archivedLocation = (
      await queryAs<{ id: string }>(
        otherSteward,
        `select public.create_location_v2($1, null, 'area', null, 'Archive Fixture') as id`,
        [otherSiteId],
      )
    ).rows[0].id;
    await admin.query(`update public.locations set archived_at = now() where id = $1`, [
      archivedLocation,
    ]);
    expect(
      await expectRejected(
        otherSteward,
        `select public.update_location_safe($1, null, 'area', null, 'Denied')`,
        [archivedLocation],
      ),
    ).toBe("23514");
  });

  it("rejects mutations on archived Sites", async () => {
    await admin.query(`update public.sites set archived_at = now() where id = $1`, [siteId]);
    expect(
      await expectRejected(steward, `select public.update_site_safe($1, 'Archived', null, '{}')`, [
        siteId,
      ]),
    ).toBe("23514");
    expect(
      await expectRejected(
        steward,
        `select public.create_location_v2($1, null, 'area', null, 'Archived')`,
        [siteId],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        steward,
        `select public.update_location_safe($1, null, 'area', null, 'Archived')`,
        [childId],
      ),
    ).toBe("23514");
    const catalog = await queryAs(viewer, `select public.list_accessible_sites_safe()`);
    expect(catalog.rowCount).toBe(0); // viewer was revoked above
    const stewardCatalog = await queryAs<{ site: { archived_at: string | null } }>(
      steward,
      `select public.list_accessible_sites_safe() as site`,
    );
    expect(stewardCatalog.rows.find(({ site }) => site.archived_at !== null)).toBeTruthy();
  });

  it("retains v1 Site and Location owner behavior", async () => {
    expect(
      (await queryAs(steward, `select id from public.sites where id = $1`, [v1SiteId])).rowCount,
    ).toBe(1);
    const legacyLocation = await queryAs<{ id: string }>(
      steward,
      `insert into public.locations (site_id, name) values ($1, 'Legacy Location') returning id`,
      [v1SiteId],
    );
    expect(
      (
        await queryAs(steward, `select id from public.locations where id = $1`, [
          legacyLocation.rows[0].id,
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await queryAs(outsider, `select id from public.locations where id = $1`, [
          legacyLocation.rows[0].id,
        ])
      ).rowCount,
    ).toBe(0);
  });
});

describe("S1.3 lock ordering", () => {
  it("rechecks authority after waiting on a concurrent revoke", async () => {
    const liveSite = await createSite(steward, "Race Site");
    await queryAs(
      steward,
      `select public.grant_site_role($1, $2, 'steward', null, 'race revoker')`,
      [liveSite, otherStewardParticipant],
    );
    const revoker = await admin.connect();
    const stale = await admin.connect();
    try {
      await beginAsUser(revoker, otherSteward);
      await revoker.query(`select public.revoke_site_role($1, $2, 'race removal')`, [
        liveSite,
        stewardParticipant,
      ]);
      await beginAsUser(stale, steward);
      let settled = false;
      const mutation = stale
        .query(`select public.update_site_safe($1, 'Stale Rename', null, '{}')`, [liveSite])
        .then(
          () => {
            settled = true;
            return "allowed";
          },
          (error: { code?: string }) => {
            settled = true;
            return error.code;
          },
        );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(settled).toBe(false);
      await revoker.query("commit");
      expect(await mutation).toBe("42501");
      await stale.query("rollback");
    } finally {
      await revoker.query("rollback").catch(() => undefined);
      await stale.query("rollback").catch(() => undefined);
      revoker.release();
      stale.release();
    }
  });

  it("rejects a Location update after the steward is revoked while it waits for the Site lock", async () => {
    const liveSite = await createSite(steward, "Location Race Site");
    const liveLocation = (
      await queryAs<{ id: string }>(
        steward,
        `select public.create_location_v2($1, null, 'area', null, 'Before Revoke') as id`,
        [liveSite],
      )
    ).rows[0].id;
    await queryAs(
      steward,
      `select public.grant_site_role($1, $2, 'steward', null, 'Location race revoker')`,
      [liveSite, otherStewardParticipant],
    );
    const revoker = await admin.connect();
    const stale = await admin.connect();
    try {
      await beginAsUser(revoker, otherSteward);
      await revoker.query(`select public.revoke_site_role($1, $2, 'Location race removal')`, [
        liveSite,
        stewardParticipant,
      ]);
      await beginAsUser(stale, steward);
      let settled = false;
      const mutation = stale
        .query(`select public.update_location_safe($1, null, 'area', null, 'After Revoke')`, [
          liveLocation,
        ])
        .then(
          () => {
            settled = true;
            return "allowed";
          },
          (error: { code?: string }) => {
            settled = true;
            return error.code;
          },
        );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(settled).toBe(false);
      await revoker.query("commit");
      expect(await mutation).toBe("42501");
      await stale.query("rollback");
      const { rows } = await admin.query<{ name: string }>(
        `select name from public.locations where id = $1`,
        [liveLocation],
      );
      expect(rows[0].name).toBe("Before Revoke");
    } finally {
      await revoker.query("rollback").catch(() => undefined);
      await stale.query("rollback").catch(() => undefined);
      revoker.release();
      stale.release();
    }
  });
});
