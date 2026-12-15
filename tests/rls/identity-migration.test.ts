import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "./db";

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

async function insertLegacyAccount(client: PoolClient, role: "admin" | "member"): Promise<string> {
  const id = randomUUID();
  const email = `legacy-${id.slice(0, 8)}@rls-test.local`;
  await client.query(
    `insert into auth.users (
       id, email, email_confirmed_at, is_anonymous,
       raw_user_meta_data, raw_app_meta_data, aud, role
     ) values (
       $1, $2, now(), false,
       '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
     )`,
    [id, email],
  );
  await client.query(
    `insert into public.profiles (id, display_name, role)
     values ($1, 'Legacy migration fixture', $2)`,
    [id, role],
  );
  return id;
}

afterAll(async () => {
  await closeDb();
});

describe("identity migration preflight and legacy backfill", () => {
  it("maps every legacy profile and preserves only explicit legacy administrators", async () => {
    await withRollback(async (client) => {
      await client.query("set local session_replication_role = 'replica'");
      const legacyAdmin = await insertLegacyAccount(client, "admin");
      const legacyMember = await insertLegacyAccount(client, "member");
      await client.query("set local session_replication_role = 'origin'");

      await client.query(`select private.backfill_identity_foundation(true)`);

      const mappings = await client.query<{
        profile_id: string;
        origin_kind: string;
        current_kind: string;
        status: string;
        auth_kind: string;
        binding_epoch: string;
        is_administrator: boolean;
      }>(
        `select profile.id as profile_id,
                participant.origin_kind,
                participant.current_kind,
                participant.status,
                binding.auth_kind,
                binding.binding_epoch,
                exists (
                  select 1 from public.global_administrators ga
                   where ga.participant_id = participant.id and ga.revoked_at is null
                ) as is_administrator
           from public.profiles profile
           join public.participants participant on participant.legacy_profile_id = profile.id
           join public.participant_auth_bindings binding
             on binding.participant_id = participant.id and binding.revoked_at is null
          where profile.id = any($1::uuid[])
          order by profile.id`,
        [[legacyAdmin, legacyMember]],
      );

      expect(mappings.rows).toHaveLength(2);
      expect(
        mappings.rows.map((row) => ({
          profileId: row.profile_id,
          originKind: row.origin_kind,
          currentKind: row.current_kind,
          status: row.status,
          authKind: row.auth_kind,
          bindingEpoch: row.binding_epoch,
          isAdministrator: row.is_administrator,
        })),
      ).toEqual(
        [
          {
            profileId: legacyAdmin,
            originKind: "account",
            currentKind: "account",
            status: "active",
            authKind: "permanent",
            bindingEpoch: "1",
            isAdministrator: true,
          },
          {
            profileId: legacyMember,
            originKind: "account",
            currentKind: "account",
            status: "active",
            authKind: "permanent",
            bindingEpoch: "1",
            isAdministrator: false,
          },
        ].sort((a, b) => a.profileId.localeCompare(b.profileId)),
      );

      const audits = await client.query<{ action: string; count: string }>(
        `select action, count(*)
           from public.audit_events
          where reason in ('legacy_profile_backfill', 'legacy_profile_admin_backfill')
            and target_id in (
              select participant.id
                from public.participants participant
               where participant.legacy_profile_id = any($1::uuid[])
              union all
              select binding.id
                from public.participant_auth_bindings binding
                join public.participants participant on participant.id = binding.participant_id
               where participant.legacy_profile_id = any($1::uuid[])
              union all
              select ga.id
                from public.global_administrators ga
                join public.participants participant on participant.id = ga.participant_id
               where participant.legacy_profile_id = any($1::uuid[])
            )
          group by action
          order by action::text`,
        [[legacyAdmin, legacyMember]],
      );
      expect(audits.rows).toEqual([
        { action: "auth_binding_backfilled", count: "2" },
        { action: "global_admin_backfilled", count: "1" },
        { action: "participant_backfilled", count: "2" },
      ]);
    });
  });

  it("fails before writing when a legacy profile has no live Auth user", async () => {
    await withRollback(async (client) => {
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        `insert into public.profiles (id, display_name, role)
         values ($1, 'Orphan profile', 'member')`,
        [randomUUID()],
      );
      await client.query("set local session_replication_role = 'origin'");

      await expect(
        client.query(`select private.backfill_identity_foundation(false)`),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("identity_backfill_missing_auth_user"),
      });
    });
  });

  it("fails before writing when a legacy profile belongs to anonymous Auth", async () => {
    await withRollback(async (client) => {
      const id = randomUUID();
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        `insert into auth.users (
           id, email, is_anonymous, raw_user_meta_data, raw_app_meta_data, aud, role
         ) values (
           $1, null, true, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
         )`,
        [id],
      );
      await client.query(
        `insert into public.profiles (id, display_name, role)
         values ($1, 'Unexpected anonymous profile', 'member')`,
        [id],
      );
      await client.query("set local session_replication_role = 'origin'");

      await expect(
        client.query(`select private.backfill_identity_foundation(false)`),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("identity_backfill_unexpected_anonymous_user"),
      });
    });
  });

  it("rejects a duplicate legacy profile mapping", async () => {
    await withRollback(async (client) => {
      await client.query("set local session_replication_role = 'replica'");
      const profileId = await insertLegacyAccount(client, "member");
      await client.query("set local session_replication_role = 'origin'");
      await client.query(`select private.backfill_identity_foundation(false)`);

      await expect(
        client.query(
          `insert into public.participants (
             origin_kind, current_kind, status, legacy_profile_id
           ) values ('account', 'account', 'active', $1)`,
          [profileId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    });
  });

  it("fails validation when an existing installation has no eligible administrator", async () => {
    await withRollback(async (client) => {
      await client.query(
        `update public.global_administrators
            set revoked_at = now(), revoke_reason = 'zero administrator preflight test'
          where revoked_at is null`,
      );
      await client.query(`update public.profiles set role = 'member' where role = 'admin'`);

      await expect(
        client.query(`select private.assert_identity_foundation(true)`),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("identity_backfill_zero_eligible_administrators"),
      });
    });
  });
});
