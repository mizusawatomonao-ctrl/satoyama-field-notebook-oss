import { randomUUID } from "node:crypto";
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { DATABASE_URL } from "./config";

/** Superuser pool: used to create/clean test users and to inspect state. */
export const admin = new Pool({ connectionString: DATABASE_URL, max: 4 });

export interface TestUser {
  id: string;
  email: string;
}

/** Close a v2 fixture through its audited boundary. */
export async function endOfficialSession(user: TestUser, surveyId: string): Promise<void> {
  await queryAs(
    user,
    `select public.end_official_survey($1,'unknown',null,'fixture has no actual finish',
       'test fixture close',$2)`,
    [surveyId, randomUUID()],
  );
}

/** Insert an auth user directly; the on_auth_user_created trigger creates the profile. */
export async function createTestUser(label: string): Promise<TestUser> {
  const id = randomUUID();
  const email = `${label}-${id.slice(0, 8)}@rls-test.local`;
  await admin.query(
    `insert into auth.users (
       id, email, email_confirmed_at, is_anonymous,
       raw_user_meta_data, raw_app_meta_data, aud, role
     ) values (
       $1, $2, now(), false,
       $3::jsonb, '{"provider":"email","providers":["email"]}'::jsonb,
       'authenticated', 'authenticated'
     )`,
    [id, email, JSON.stringify({ display_name: label })],
  );
  return { id, email };
}

/**
 * Remove everything the given users created, then the users themselves.
 *
 * storage.objects on a real Supabase stack carries a statement-level
 * `storage.protect_delete()` trigger that rejects direct SQL deletes (only the
 * Storage API may delete, to avoid orphaned files). The test rows were inserted
 * directly and have no backing file, so the trigger is disabled for this one
 * cleanup transaction via session_replication_role. If the DB role is not
 * allowed to do that, the rows are left behind: they are harmless because every
 * test run uses fresh user ids and only ever asserts on its own folders.
 */
export async function deleteTestUsers(users: TestUser[]): Promise<void> {
  const ids = users.map((u) => u.id);
  if (ids.length === 0) return;

  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `delete from storage.objects
        where bucket_id in ('media', 'source-documents')
          and (storage.foldername(name))[1] = any($1::text[])`,
      [ids],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    console.warn(`[rls] could not clean storage.objects test rows: ${(error as Error).message}`);
  } finally {
    client.release();
  }

  const domainClient = await admin.connect();
  try {
    await domainClient.query("begin");
    // Append-only history guards are bypassed only for deterministic test teardown.
    await domainClient.query("set local session_replication_role = 'replica'");
    await domainClient.query(
      `delete from public.place_change_events where owner_id = any($1::uuid[])`,
      [ids],
    );
    await domainClient.query(
      `delete from public.observation_time_change_events where owner_id = any($1::uuid[])`,
      [ids],
    );
    await domainClient.query(
      `delete from public.observation_survey_change_events where owner_id = any($1::uuid[])`,
      [ids],
    );
    await domainClient.query(
      `delete from public.v1_archive_state_events where changed_by = any($1::uuid[])`,
      [ids],
    );
    await domainClient.query(
      `delete from public.survey_time_change_events where changed_by = any($1::uuid[])`,
      [ids],
    );
    await domainClient.query(
      `delete from public.media_metadata_extractions where owner_id = any($1::uuid[])`,
      [ids],
    );
    await domainClient.query(
      `delete from public.media_derivatives
        where media_asset_id in (select id from public.media_assets where owner_id = any($1::uuid[]))`,
      [ids],
    );
    await domainClient.query(`delete from public.media_assets where owner_id = any($1::uuid[])`, [
      ids,
    ]);
    const participants = await domainClient.query<{ id: string }>(
      `select p.id from public.participants p
        join public.participant_auth_bindings b on b.participant_id = p.id
       where b.auth_subject = any($1::uuid[])`,
      [ids],
    );
    const participantIds = participants.rows.map((row) => row.id);
    if (participantIds.length > 0) {
      await domainClient.query(
        `delete from private.official_survey_create_gate
          where creator_participant_id = any($1::uuid[])
             or auth_subject = any($2::uuid[])`,
        [participantIds, ids],
      );
      await domainClient.query(
        `delete from private.official_survey_create_operations
          where creator_participant_id = any($1::uuid[])
             or survey_id in (select id from public.surveys where owner_id = any($2::uuid[]))`,
        [participantIds, ids],
      );
      await domainClient.query(
        `delete from public.site_role_events
          where participant_id = any($1::uuid[])
             or actor_participant_id = any($1::uuid[])
             or site_id in (
               select id from public.sites where owner_id = any($2::uuid[])
             )`,
        [participantIds, ids],
      );
      await domainClient.query(
        `delete from public.site_roles
          where participant_id = any($1::uuid[])
             or granted_by_participant_id = any($1::uuid[])
             or revoked_by_participant_id = any($1::uuid[])
             or site_id in (
               select id from public.sites where owner_id = any($2::uuid[])
             )`,
        [participantIds, ids],
      );
      await domainClient.query(
        `delete from public.device_installations where participant_id = any($1::uuid[])`,
        [participantIds],
      );
      await domainClient.query(
        `delete from public.session_membership_events
          where participant_id = any($1::uuid[])
             or survey_id in (select id from public.surveys where owner_id = any($2::uuid[]))`,
        [participantIds, ids],
      );
      await domainClient.query(
        `delete from public.session_memberships
          where participant_id = any($1::uuid[])
             or survey_id in (select id from public.surveys where owner_id = any($2::uuid[]))`,
        [participantIds, ids],
      );
    }
    await domainClient.query(`delete from public.observations where owner_id = any($1::uuid[])`, [
      ids,
    ]);
    await domainClient.query(
      `delete from public.session_lifecycle_events
        where actor_participant_id = any($1::uuid[])
           or survey_id in (select id from public.surveys where owner_id = any($2::uuid[]))`,
      [participantIds, ids],
    );
    await domainClient.query(`delete from public.surveys where owner_id = any($1::uuid[])`, [ids]);
    if (participantIds.length > 0) {
      await domainClient.query(
        `delete from public.program_roles
          where participant_id = any($1::uuid[])
             or program_id in (
               select id from public.programs where created_by_participant_id = any($1::uuid[])
             )`,
        [participantIds],
      );
      await domainClient.query(
        `delete from public.programs where created_by_participant_id = any($1::uuid[])`,
        [participantIds],
      );
    }
    await domainClient.query(
      `delete from private.location_sensitive_details
        where location_id in (
          select l.id from public.locations l join public.sites s on s.id = l.site_id
          where s.owner_id = any($1::uuid[])
        )`,
      [ids],
    );
    await domainClient.query(
      `delete from private.site_sensitive_details
        where site_id in (select id from public.sites where owner_id = any($1::uuid[]))`,
      [ids],
    );
    await domainClient.query(
      `delete from public.locations
        where site_id in (select id from public.sites where owner_id = any($1::uuid[]))`,
      [ids],
    );
    await domainClient.query(`delete from public.sites where owner_id = any($1::uuid[])`, [ids]);
    await domainClient.query("commit");
  } catch (error) {
    await domainClient.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    domainClient.release();
  }

  const identityRows = await admin.query<{
    participant_id: string;
    binding_id: string;
    administrator_id: string | null;
  }>(
    `select p.id as participant_id,
            b.id as binding_id,
            ga.id as administrator_id
       from public.participant_auth_bindings b
       join public.participants p on p.id = b.participant_id
       left join public.global_administrators ga on ga.participant_id = p.id
      where b.auth_subject = any($1::uuid[])`,
    [ids],
  );
  const participantIds = [...new Set(identityRows.rows.map((row) => row.participant_id))];
  const bindingIds = [...new Set(identityRows.rows.map((row) => row.binding_id))];
  const administratorIds = [
    ...new Set(
      identityRows.rows
        .map((row) => row.administrator_id)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (participantIds.length > 0) {
    const identityClient = await admin.connect();
    try {
      await identityClient.query("begin");
      // Test teardown is the only place that removes append-only audit rows.
      await identityClient.query("set local session_replication_role = 'replica'");
      await identityClient.query(
        `delete from public.audit_events
          where actor_participant_id = any($1::uuid[])
             or actor_binding_id = any($2::uuid[])
             or target_id = any($1::uuid[])
             or target_id = any($2::uuid[])
             or target_id = any($3::uuid[])`,
        [participantIds, bindingIds, administratorIds],
      );
      await identityClient.query("set local session_replication_role = 'origin'");
      await identityClient.query(
        `delete from public.global_administrators where participant_id = any($1::uuid[])`,
        [participantIds],
      );
      await identityClient.query(
        `delete from public.participant_auth_bindings where participant_id = any($1::uuid[])`,
        [participantIds],
      );
      await identityClient.query(`delete from public.participants where id = any($1::uuid[])`, [
        participantIds,
      ]);
      await identityClient.query("commit");
    } catch (error) {
      await identityClient.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      identityClient.release();
    }
  }
  await admin.query(`delete from auth.users where id = any($1::uuid[])`, [ids]);
}

export type UserQuery = <R extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[],
) => Promise<QueryResult<R>>;

/**
 * Run `fn` inside one transaction as the `authenticated` role with the JWT
 * claims of `user`, exactly as PostgREST does for a signed-in client.
 * Commits on success so later steps (as another user) can observe the data.
 */
export async function asUser<T>(
  user: TestUser | null,
  fn: (query: UserQuery, client: PoolClient) => Promise<T>,
  claimOverrides: Record<string, unknown> = {},
): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query("begin");
    if (user) {
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({
          sub: user.id,
          role: "authenticated",
          aud: "authenticated",
          is_anonymous: false,
          ...claimOverrides,
        }),
      ]);
      await client.query("set local role authenticated");
    } else {
      await client.query(`select set_config('request.jwt.claims', '', true)`);
      await client.query("set local role anon");
    }
    const result = await fn((text, params) => client.query(text, params), client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Shorthand: run one statement as a user and return the result. */
export function queryAs<R extends QueryResultRow = QueryResultRow>(
  user: TestUser | null,
  text: string,
  params?: unknown[],
  claimOverrides: Record<string, unknown> = {},
): Promise<QueryResult<R>> {
  return asUser(user, (q) => q<R>(text, params), claimOverrides);
}

/** Assert that a statement is rejected, returning the PostgreSQL error code. */
export async function expectRejected(
  user: TestUser | null,
  text: string,
  params?: unknown[],
  claimOverrides: Record<string, unknown> = {},
): Promise<string> {
  try {
    await queryAs(user, text, params, claimOverrides);
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code ?? "unknown";
  }
  throw new Error(`expected statement to be rejected: ${text}`);
}

export async function closeDb(): Promise<void> {
  await admin.end();
}
