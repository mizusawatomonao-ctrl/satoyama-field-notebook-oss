import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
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
let guest: TestUser;
let ownerParticipantId: string;
let siteId: string;
let locationId: string;

async function withRollback(run: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await run(client);
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
}

async function rewindSiteFoundation(client: PoolClient): Promise<void> {
  await client.query(`
    drop table private.location_sensitive_details;
    drop table private.site_sensitive_details;
    drop trigger sites_01_guard_v2_insert on public.sites;
    drop trigger sites_00_guard_authority_foundation on public.sites;
    drop function private.enforce_site_authority_foundation();
    alter table public.sites
      drop column creator_participant_id cascade,
      drop column authz_version cascade;
  `);
}

async function migrationBody(): Promise<string> {
  const migration = await readFile(
    path.resolve(
      import.meta.dirname,
      "../../supabase/migrations/0014_site_authority_foundation.sql",
    ),
    "utf8",
  );
  return migration.replace(/^\s*begin;\s*/i, "").replace(/\s*commit;\s*$/i, "");
}

async function createAnonymousGuest(): Promise<TestUser> {
  const user: TestUser = {
    id: randomUUID(),
    email: `site-guest-${randomUUID().slice(0, 8)}@rls-test.local`,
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
    return user;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  owner = await createTestUser("site-foundation-owner");
  outsider = await createTestUser("site-foundation-outsider");
  guest = await createAnonymousGuest();

  ownerParticipantId = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id = $1`,
      [owner.id],
    )
  ).rows[0].id;

  const site = await queryAs<{
    id: string;
    owner_id: string;
    authz_version: number;
    creator_participant_id: string;
  }>(
    owner,
    `insert into public.sites (
       name, description, reference_latitude, reference_longitude
     ) values (
       'S1.1 legacy Site', 'unreviewed legacy Site text', 35.1234, 139.5678
     ) returning id, owner_id, authz_version, creator_participant_id`,
  );
  expect(site.rows[0]).toMatchObject({
    owner_id: owner.id,
    authz_version: 1,
    creator_participant_id: ownerParticipantId,
  });
  siteId = site.rows[0].id;

  locationId = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.locations (
         site_id, name, code, reference_latitude, reference_longitude, geometry_note
       ) values (
         $1, 'Sensitive legacy Location', 'INTERNAL-01', 35.1235, 139.5679,
         'legacy geometry detail remains in place during S1.1'
       ) returning id`,
      [siteId],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([owner, outsider, guest]);
  await closeDb();
});

describe("Site v2 foundation without authorization cutover", () => {
  it("backfills pre-0014 Sites from the exact legacy owner mapping", async () => {
    await withRollback(async (client) => {
      await rewindSiteFoundation(client);

      const legacyOwner = randomUUID();
      await client.query(
        `insert into auth.users (
           id, email, email_confirmed_at, is_anonymous,
           raw_user_meta_data, raw_app_meta_data, aud, role
         ) values (
           $1, $2, now(), false,
           '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
         )`,
        [legacyOwner, `legacy-site-${legacyOwner.slice(0, 8)}@rls-test.local`],
      );
      const participant = await client.query<{ id: string }>(
        `select id from public.participants where legacy_profile_id = $1`,
        [legacyOwner],
      );
      const legacySite = await client.query<{ id: string }>(
        `insert into public.sites (
           owner_id, name, reference_latitude, reference_longitude
         ) values ($1, 'pre-0014 Site', 34.1, 135.2) returning id`,
        [legacyOwner],
      );

      await client.query(await migrationBody());

      const migrated = await client.query<{
        owner_id: string;
        authz_version: number;
        creator_participant_id: string;
        reference_latitude: number;
        reference_longitude: number;
      }>(
        `select owner_id, authz_version, creator_participant_id,
                reference_latitude, reference_longitude
           from public.sites where id = $1`,
        [legacySite.rows[0].id],
      );
      expect(migrated.rows).toEqual([
        {
          owner_id: legacyOwner,
          authz_version: 1,
          creator_participant_id: participant.rows[0].id,
          reference_latitude: 34.1,
          reference_longitude: 135.2,
        },
      ]);
    });
  });

  it("backfills multiple pre-0014 Sites owned by the same uniquely mapped legacy owner", async () => {
    await withRollback(async (client) => {
      await rewindSiteFoundation(client);

      const secondSite = await client.query<{ id: string }>(
        `insert into public.sites (owner_id, name)
           values ($1, 'second pre-0014 Site')
           returning id`,
        [owner.id],
      );

      await client.query(await migrationBody());

      const migrated = await client.query<{
        id: string;
        owner_id: string;
        authz_version: number;
        creator_participant_id: string;
      }>(
        `select id, owner_id, authz_version, creator_participant_id
             from public.sites
            where id = any($1::uuid[])
            order by id`,
        [[siteId, secondSite.rows[0].id]],
      );

      expect(migrated.rows).toHaveLength(2);
      for (const row of migrated.rows) {
        expect(row).toMatchObject({
          owner_id: owner.id,
          authz_version: 1,
          creator_participant_id: ownerParticipantId,
        });
      }
    });
  });

  it("aborts the migration before backfill when an owner mapping is missing", async () => {
    await withRollback(async (client) => {
      await rewindSiteFoundation(client);

      const unmappedOwner = randomUUID();
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        `insert into auth.users (
           id, email, email_confirmed_at, is_anonymous,
           raw_user_meta_data, raw_app_meta_data, aud, role
         ) values (
           $1, $2, now(), false,
           '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
         )`,
        [unmappedOwner, `missing-map-${unmappedOwner.slice(0, 8)}@rls-test.local`],
      );
      await client.query(
        `insert into public.profiles (id, display_name, role)
         values ($1, 'Missing participant mapping', 'member')`,
        [unmappedOwner],
      );
      await client.query("set local session_replication_role = 'origin'");
      await client.query(
        `insert into public.sites (owner_id, name) values ($1, 'unmapped pre-0014 Site')`,
        [unmappedOwner],
      );

      await expect(client.query(await migrationBody())).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("site_creator_participant_mapping_invalid"),
      });
    });
  });

  it("aborts the migration before backfill when an owner mapping is ambiguous", async () => {
    await withRollback(async (client) => {
      await rewindSiteFoundation(client);
      await client.query(
        `alter table public.participants
           drop constraint participants_legacy_profile_id_key`,
      );
      await client.query(
        `insert into public.participants (
           origin_kind, current_kind, status, legacy_profile_id
         ) values ('account', 'account', 'active', $1)`,
        [owner.id],
      );

      await expect(client.query(await migrationBody())).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("site_creator_participant_mapping_invalid"),
      });
    });
  });

  it("keeps existing v1 owner and Location owner-derived access unchanged", async () => {
    expect(
      (await queryAs(owner, `select id from public.sites where id = $1`, [siteId])).rowCount,
    ).toBe(1);
    expect(
      (await queryAs(outsider, `select id from public.sites where id = $1`, [siteId])).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(guest, `select id from public.sites where id = $1`, [siteId], {
          is_anonymous: true,
        })
      ).rowCount,
    ).toBe(0);

    expect(
      (await queryAs(owner, `select id from public.locations where id = $1`, [locationId]))
        .rowCount,
    ).toBe(1);
    expect(
      (await queryAs(outsider, `select id from public.locations where id = $1`, [locationId]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(guest, `select id from public.locations where id = $1`, [locationId], {
          is_anonymous: true,
        })
      ).rowCount,
    ).toBe(0);
  });

  it("defaults Sites to v1 and maps the immutable creator without changing owner_id", async () => {
    const { rows } = await admin.query<{
      owner_id: string;
      authz_version: number;
      creator_participant_id: string;
    }>(
      `select owner_id, authz_version, creator_participant_id
         from public.sites where id = $1`,
      [siteId],
    );
    expect(rows).toEqual([
      {
        owner_id: owner.id,
        authz_version: 1,
        creator_participant_id: ownerParticipantId,
      },
    ]);
  });

  it("allows only schema versions 1 and 2", async () => {
    await withRollback(async (client) => {
      await client.query("set local session_replication_role = 'replica'");
      const accepted = await client.query<{ authz_version: number }>(
        `update public.sites set authz_version = 2 where id = $1 returning authz_version`,
        [siteId],
      );
      expect(accepted.rows).toEqual([{ authz_version: 2 }]);
    });

    await withRollback(async (client) => {
      await client.query("set local session_replication_role = 'replica'");
      await expect(
        client.query(`update public.sites set authz_version = 3 where id = $1`, [siteId]),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it("provides no direct v2 creation or cutover path and forbids downgrade", async () => {
    expect(
      await expectRejected(
        owner,
        `insert into public.sites (name, authz_version) values ('premature v2', 2)`,
      ),
    ).toBe("42501");
    expect(
      await expectRejected(owner, `update public.sites set authz_version = 2 where id = $1`, [
        siteId,
      ]),
    ).toBe("42501");

    await withRollback(async (client) => {
      await client.query("set local session_replication_role = 'replica'");
      await client.query(`update public.sites set authz_version = 2 where id = $1`, [siteId]);
      await client.query("set local session_replication_role = 'origin'");
      await expect(
        client.query(`update public.sites set authz_version = 1 where id = $1`, [siteId]),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("site_authz_downgrade_forbidden"),
      });
    });
  });

  it("keeps creator_participant_id immutable", async () => {
    expect(
      await expectRejected(
        owner,
        `update public.sites set creator_participant_id = $2 where id = $1`,
        [siteId, randomUUID()],
      ),
    ).toBe("23514");
  });

  it("fails closed when a Site owner has no participant mapping", async () => {
    await withRollback(async (client) => {
      const unmappedOwner = randomUUID();
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        `insert into auth.users (
           id, email, email_confirmed_at, is_anonymous,
           raw_user_meta_data, raw_app_meta_data, aud, role
         ) values (
           $1, $2, now(), false,
           '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
         )`,
        [unmappedOwner, `unmapped-${unmappedOwner.slice(0, 8)}@rls-test.local`],
      );
      await client.query(
        `insert into public.profiles (id, display_name, role)
         values ($1, 'Unmapped Site owner', 'member')`,
        [unmappedOwner],
      );
      await client.query("set local session_replication_role = 'origin'");

      await expect(
        client.query(`insert into public.sites (owner_id, name) values ($1, 'must fail')`, [
          unmappedOwner,
        ]),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("site_creator_participant_mapping_invalid"),
      });
    });
  });
});

describe("protected Site and Location storage", () => {
  it("exists as closed RLS-enabled private tables with no client policies", async () => {
    const { rows } = await admin.query<{
      tablename: string;
      rowsecurity: boolean;
      policies: string;
    }>(`
      select t.tablename, t.rowsecurity,
             (select count(*) from pg_policies p
               where p.schemaname = t.schemaname and p.tablename = t.tablename) as policies
        from pg_tables t
       where t.schemaname = 'private'
         and t.tablename in ('site_sensitive_details', 'location_sensitive_details')
       order by t.tablename
    `);
    expect(rows).toEqual([
      { tablename: "location_sensitive_details", rowsecurity: true, policies: "0" },
      { tablename: "site_sensitive_details", rowsecurity: true, policies: "0" },
    ]);

    const privileges = await admin.query<{
      role_name: string;
      schema_usage: boolean;
      site_select: boolean;
      location_select: boolean;
    }>(`
      select role_name,
             has_schema_privilege(role_name, 'private', 'USAGE') as schema_usage,
             has_table_privilege(role_name, 'private.site_sensitive_details', 'SELECT') as site_select,
             has_table_privilege(role_name, 'private.location_sensitive_details', 'SELECT') as location_select
        from unnest(array['anon', 'authenticated']) as role_name
       order by role_name
    `);
    expect(privileges.rows).toEqual([
      {
        role_name: "anon",
        schema_usage: false,
        site_select: false,
        location_select: false,
      },
      {
        role_name: "authenticated",
        schema_usage: false,
        site_select: false,
        location_select: false,
      },
    ]);
  });

  it.each([
    ["authenticated", () => owner as TestUser | null],
    ["anon", () => null as TestUser | null],
  ])("denies %s direct SELECT and DML", async (_label, subject) => {
    const actor = subject();
    const statements: Array<[string, unknown[]]> = [
      [`select site_id from private.site_sensitive_details`, []],
      [`insert into private.site_sensitive_details (site_id) values ($1)`, [siteId]],
      [
        `update private.site_sensitive_details set internal_notes = 'forged' where site_id = $1`,
        [siteId],
      ],
      [`delete from private.site_sensitive_details where site_id = $1`, [siteId]],
      [`select location_id from private.location_sensitive_details`, []],
      [`insert into private.location_sensitive_details (location_id) values ($1)`, [locationId]],
      [
        `update private.location_sensitive_details set internal_notes = 'forged' where location_id = $1`,
        [locationId],
      ],
      [`delete from private.location_sensitive_details where location_id = $1`, [locationId]],
    ];

    for (const [statement, params] of statements) {
      expect(await expectRejected(actor, statement, params)).toBe("42501");
    }
  });

  it("does not move or erase legacy sensitive values in S1.1", async () => {
    const site = await admin.query<{
      description: string;
      reference_latitude: number;
      reference_longitude: number;
    }>(
      `select description, reference_latitude, reference_longitude
         from public.sites where id = $1`,
      [siteId],
    );
    expect(site.rows).toEqual([
      {
        description: "unreviewed legacy Site text",
        reference_latitude: 35.1234,
        reference_longitude: 139.5678,
      },
    ]);

    const location = await admin.query<{
      code: string;
      reference_latitude: number;
      reference_longitude: number;
      geometry_note: string;
    }>(
      `select code, reference_latitude, reference_longitude, geometry_note
         from public.locations where id = $1`,
      [locationId],
    );
    expect(location.rows).toEqual([
      {
        code: "INTERNAL-01",
        reference_latitude: 35.1235,
        reference_longitude: 139.5679,
        geometry_note: "legacy geometry detail remains in place during S1.1",
      },
    ]);

    const protectedRows = await admin.query<{ site_rows: string; location_rows: string }>(`
      select (select count(*) from private.site_sensitive_details) as site_rows,
             (select count(*) from private.location_sensitive_details) as location_rows
    `);
    expect(protectedRows.rows).toEqual([{ site_rows: "0", location_rows: "0" }]);
  });
});
