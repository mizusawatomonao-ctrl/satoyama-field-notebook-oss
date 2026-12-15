import { randomUUID } from "node:crypto";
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
let secondAdministrator: TestUser;
let member: TestUser;
const extraUsers: TestUser[] = [];

async function participantId(user: TestUser): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `select p.id
       from public.participants p
       join public.participant_auth_bindings b on b.participant_id = p.id
      where b.auth_subject = $1 and b.revoked_at is null`,
    [user.id],
  );
  if (rows.length !== 1) throw new Error("test participant mapping is missing");
  return rows[0].id;
}

async function bootstrapTestAdministrator(user: TestUser): Promise<string> {
  const participant = await participantId(user);
  const correlation = randomUUID();
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.global_administrators (participant_id, grant_reason)
     values ($1, 'rls_test_bootstrap')
     returning id`,
    [participant],
  );
  await admin.query(
    `insert into public.audit_events (
       action, actor_kind, target_type, target_id, reason, correlation_id
     ) values (
       'global_admin_granted', 'system', 'global_administrator', $1,
       'rls_test_bootstrap', $2
     )`,
    [rows[0].id, correlation],
  );
  return participant;
}

async function createBareAuthUser(label: string, anonymous = false): Promise<TestUser> {
  const user = { id: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@rls-test.local` };
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(
      `insert into auth.users (
         id, email, email_confirmed_at, is_anonymous,
         raw_user_meta_data, raw_app_meta_data, aud, role
       ) values (
         $1, $2, case when $3 then null else now() end, $3,
         '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'
       )`,
      [user.id, user.email, anonymous],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  extraUsers.push(user);
  return user;
}

async function createAnonymousParticipant(): Promise<{ user: TestUser; participantId: string }> {
  const user = await createBareAuthUser("anonymous", true);
  const { rows } = await admin.query<{ id: string }>(
    `insert into public.participants (origin_kind, current_kind, status)
     values ('guest', 'guest', 'active')
     returning id`,
  );
  await admin.query(
    `insert into public.participant_auth_bindings (
       auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
     ) values ($1, $1, $2, 'anonymous', 1)`,
    [user.id, rows[0].id],
  );
  return { user, participantId: rows[0].id };
}

beforeAll(async () => {
  administrator = await createTestUser("identity-admin");
  secondAdministrator = await createTestUser("identity-admin-two");
  member = await createTestUser("identity-member");
  await bootstrapTestAdministrator(administrator);
});

afterAll(async () => {
  await deleteTestUsers([administrator, secondAdministrator, member, ...extraUsers]);
  await closeDb();
});

describe("participant provisioning and canonical resolver", () => {
  it("atomically provisions one Account participant and one live binding per sign-up", async () => {
    const { rows } = await admin.query<{
      auth_subject: string;
      participant_id: string;
      origin_kind: string;
      current_kind: string;
      status: string;
      auth_kind: string;
      binding_epoch: string;
    }>(
      `select b.auth_subject, p.id as participant_id,
              p.origin_kind, p.current_kind, p.status,
              b.auth_kind, b.binding_epoch
         from public.participant_auth_bindings b
         join public.participants p on p.id = b.participant_id
        where b.auth_subject = any($1::uuid[]) and b.revoked_at is null
        order by b.auth_subject`,
      [[administrator.id, secondAdministrator.id, member.id]],
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        origin_kind: "account",
        current_kind: "account",
        status: "active",
        auth_kind: "permanent",
        binding_epoch: "1",
      });
    }
    expect(new Set(rows.map((row) => row.participant_id)).size).toBe(3);
  });

  it("records typed provisioning and binding audit events", async () => {
    const participant = await participantId(member);
    const { rows } = await admin.query<{ action: string; actor_kind: string }>(
      `select action, actor_kind
         from public.audit_events
        where (target_type = 'participant' and target_id = $1)
           or (target_type = 'auth_binding' and target_id = (
             select id from public.participant_auth_bindings
              where participant_id = $1 and revoked_at is null
           ))
        order by occurred_at`,
      [participant],
    );
    expect(rows.map((row) => row.action).sort()).toEqual([
      "auth_binding_created",
      "participant_provisioned",
    ]);
    expect(rows.every((row) => row.actor_kind === "system")).toBe(true);
  });

  it("resolves a valid permanent Auth subject to its canonical participant", async () => {
    const expected = await participantId(member);
    const { rows } = await queryAs<{
      participant_id: string;
      auth_kind: string;
      current_kind: string;
    }>(member, `select participant_id, auth_kind, current_kind from public.current_participant()`);
    expect(rows).toEqual([
      { participant_id: expected, auth_kind: "permanent", current_kind: "account" },
    ]);
  });

  it("denies a subject with no binding", async () => {
    const bare = await createBareAuthUser("missing-binding");
    expect(await expectRejected(bare, `select * from public.current_participant()`)).toBe("42501");
  });

  it("denies a revoked binding", async () => {
    const user = await createTestUser("revoked-binding");
    extraUsers.push(user);
    await admin.query(
      `update public.participant_auth_bindings
          set revoked_at = now(), revoke_reason = 'rls_test_revocation'
        where auth_subject = $1 and revoked_at is null`,
      [user.id],
    );
    expect(await expectRejected(user, `select * from public.current_participant()`)).toBe("42501");
  });

  it("denies an auth-kind mismatch", async () => {
    expect(
      await expectRejected(member, `select * from public.current_participant()`, undefined, {
        is_anonymous: true,
      }),
    ).toBe("42501");
  });

  it("denies a disabled participant", async () => {
    const user = await createTestUser("disabled-participant");
    extraUsers.push(user);
    await admin.query(
      `update public.participants
          set status = 'disabled'
        where id = $1`,
      [await participantId(user)],
    );
    expect(await expectRejected(user, `select * from public.current_participant()`)).toBe("42501");
  });

  it("retains the scientific participant and revokes authority when Auth is deleted", async () => {
    const user = await createTestUser("deleted-credential");
    extraUsers.push(user);
    const participant = await participantId(user);

    await admin.query(`delete from auth.users where id = $1`, [user.id]);

    const retained = await admin.query<{
      status: string;
      auth_user_id: string | null;
      revoked: boolean;
      revoke_reason: string;
    }>(
      `select participant.status,
              binding.auth_user_id,
              binding.revoked_at is not null as revoked,
              binding.revoke_reason
         from public.participants participant
         join public.participant_auth_bindings binding
           on binding.participant_id = participant.id
        where participant.id = $1`,
      [participant],
    );
    expect(retained.rows).toEqual([
      {
        status: "active",
        auth_user_id: null,
        revoked: true,
        revoke_reason: "credential_deleted",
      },
    ]);
    expect(await expectRejected(user, `select * from public.current_participant()`)).toBe("42501");

    const audit = await admin.query<{ action: string }>(
      `select action from public.audit_events
        where target_type = 'auth_binding'
          and target_id = (
            select id from public.participant_auth_bindings where participant_id = $1
          )
          and reason = 'credential_deleted'`,
      [participant],
    );
    expect(audit.rows).toEqual([{ action: "auth_binding_revoked" }]);
  });

  it("enforces live binding uniqueness in both directions", async () => {
    const participant = await participantId(member);
    const sameSubjectCode = await admin
      .query(
        `insert into public.participant_auth_bindings (
           auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
         ) values ($1, $1, gen_random_uuid(), 'permanent', 2)`,
        [member.id],
      )
      .then(() => "not-rejected")
      .catch((error: { code?: string }) => error.code);
    expect(sameSubjectCode).toBe("23505");

    const otherSubject = await createBareAuthUser("participant-duplicate");
    const sameParticipantCode = await admin
      .query(
        `insert into public.participant_auth_bindings (
           auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
         ) values ($1, $1, $2, 'permanent', 1)`,
        [otherSubject.id, participant],
      )
      .then(() => "not-rejected")
      .catch((error: { code?: string }) => error.code);
    expect(sameParticipantCode).toBe("23505");
  });
});

describe("closed identity tables", () => {
  it("does not expose identity, binding, administrator, or audit tables", async () => {
    for (const table of [
      "participants",
      "participant_auth_bindings",
      "global_administrators",
      "audit_events",
    ]) {
      expect(await expectRejected(member, `select * from public.${table}`), table).toBe("42501");
    }
  });

  it("rejects direct authority and audit mutations", async () => {
    expect(
      await expectRejected(
        member,
        `insert into public.participants (id, origin_kind, current_kind)
         values ($1, 'account', 'account')`,
        [randomUUID()],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        member,
        `insert into public.global_administrators (participant_id, grant_reason)
         values ($1, 'client escalation')`,
        [await participantId(member)],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        member,
        `update public.global_administrators
            set revoke_reason = 'client mutation'
          where participant_id = $1`,
        [await participantId(administrator)],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        member,
        `delete from public.global_administrators where participant_id = $1`,
        [await participantId(administrator)],
      ),
    ).toBe("42501");
    expect(await expectRejected(member, `update public.audit_events set reason = 'x'`)).toBe(
      "42501",
    );
    expect(await expectRejected(member, `delete from public.audit_events`)).toBe("42501");
  });
});

describe("explicit global administration", () => {
  it("uses explicit grants rather than the legacy profile role in authority paths", async () => {
    const functions = await admin.query<{ definition: string }>(
      `select pg_get_functiondef(procedure.oid) as definition
         from pg_proc procedure
         join pg_namespace namespace on namespace.oid = procedure.pronamespace
        where namespace.nspname = 'public'
          and procedure.proname = any($1::text[])`,
      [
        [
          "is_current_global_administrator",
          "grant_global_administrator",
          "revoke_global_administrator",
        ],
      ],
    );
    expect(functions.rows).toHaveLength(3);
    expect(functions.rows.every((row) => !/profiles|profile_role/i.test(row.definition))).toBe(
      true,
    );

    const policies = await admin.query<{ expression: string }>(
      `select coalesce(qual, '') || ' ' || coalesce(with_check, '') as expression
         from pg_policies
        where schemaname = 'public'`,
    );
    expect(
      policies.rows.every((row) => !/profiles?\.role|profile_role/i.test(row.expression)),
    ).toBe(true);
  });

  it("grants only through an eligible administrator and writes audit atomically", async () => {
    const target = await participantId(secondAdministrator);
    const correlation = randomUUID();
    const { rows } = await queryAs<{ grant_id: string }>(
      administrator,
      `select public.grant_global_administrator($1, $2, $3) as grant_id`,
      [target, "second test administrator", correlation],
    );
    expect(rows[0].grant_id).toBeTruthy();

    const audit = await admin.query<{ action: string; actor_kind: string; target_id: string }>(
      `select action, actor_kind, target_id
         from public.audit_events
        where correlation_id = $1`,
      [correlation],
    );
    expect(audit.rows).toEqual([
      {
        action: "global_admin_granted",
        actor_kind: "participant",
        target_id: rows[0].grant_id,
      },
    ]);
  });

  it("rejects an anonymous Guest as administrator target", async () => {
    const guest = await createAnonymousParticipant();
    expect(
      await expectRejected(
        administrator,
        `select public.grant_global_administrator($1, 'guest escalation')`,
        [guest.participantId],
      ),
    ).toBe("22023");
  });

  it("revokes a non-last administrator and audits the same transaction", async () => {
    const user = await createTestUser("revokable-admin");
    extraUsers.push(user);
    const target = await participantId(user);
    await queryAs(administrator, `select public.grant_global_administrator($1, 'temporary')`, [
      target,
    ]);
    const correlation = randomUUID();
    await queryAs(administrator, `select public.revoke_global_administrator($1, $2, $3)`, [
      target,
      "temporary access ended",
      correlation,
    ]);

    const state = await admin.query<{ active: boolean }>(
      `select revoked_at is null as active
         from public.global_administrators
        where participant_id = $1
        order by granted_at desc limit 1`,
      [target],
    );
    expect(state.rows[0].active).toBe(false);
    const audit = await admin.query<{ action: string }>(
      `select action from public.audit_events where correlation_id = $1`,
      [correlation],
    );
    expect(audit.rows).toEqual([{ action: "global_admin_revoked" }]);
  });

  it("rejects revoking the last eligible administrator", async () => {
    const participant = await participantId(administrator);
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query(
        `update public.global_administrators
            set revoked_at = now(), revoke_reason = 'test isolation'
          where participant_id <> $1 and revoked_at is null`,
        [participant],
      );
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({
          sub: administrator.id,
          role: "authenticated",
          aud: "authenticated",
          is_anonymous: false,
        }),
      ]);
      await client.query("set local role authenticated");
      await expect(
        client.query(`select public.revoke_global_administrator($1, 'last admin')`, [participant]),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  });

  it("serializes concurrent revokes so exactly one eligible administrator remains", async () => {
    const snapshot = await admin.query<{
      grant_id: string;
      participant_id: string;
      auth_subject: string;
    }>(
      `select ga.id as grant_id, ga.participant_id, b.auth_subject
         from public.global_administrators ga
         join public.participants p on p.id = ga.participant_id
         join public.participant_auth_bindings b
           on b.participant_id = p.id and b.revoked_at is null
         join auth.users u on u.id = b.auth_user_id
        where ga.revoked_at is null
          and p.status = 'active'
          and p.current_kind = 'account'
          and b.auth_kind = 'permanent'
          and not u.is_anonymous
          and u.deleted_at is null
          and u.confirmed_at is not null
        order by ga.id`,
    );
    expect(snapshot.rows.length).toBeGreaterThanOrEqual(2);
    const correlations = snapshot.rows.map(() => randomUUID());

    try {
      const results = await Promise.allSettled(
        snapshot.rows.map((row, index) =>
          queryAs(
            { id: row.auth_subject, email: "concurrency@rls-test.local" },
            `select public.revoke_global_administrator($1, 'concurrent self revoke', $2)`,
            [row.participant_id, correlations[index]],
          ),
        ),
      );
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
        snapshot.rows.length - 1,
      );

      const remaining = await admin.query<{ count: string }>(
        `select count(*)
           from public.global_administrators ga
          where ga.revoked_at is null
            and private.participant_is_admin_eligible(ga.participant_id)`,
      );
      expect(Number(remaining.rows[0].count)).toBe(1);
    } finally {
      // Restore the exact pre-test active grants and remove only this test's
      // audit rows. session_replication_role bypasses immutable-history guards
      // exclusively for deterministic test teardown.
      const client = await admin.connect();
      try {
        await client.query("begin");
        await client.query("set local session_replication_role = 'replica'");
        await client.query(
          `update public.global_administrators
              set revoked_at = null,
                  revoke_reason = null,
                  revoked_by_participant_id = null
            where id = any($1::uuid[])`,
          [snapshot.rows.map((row) => row.grant_id)],
        );
        await client.query(
          `delete from public.audit_events where correlation_id = any($1::uuid[])`,
          [correlations],
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
  });

  it("rolls back an administrator grant when its audit insert fails", async () => {
    const targetUser = await createTestUser("audit-failure-target");
    extraUsers.push(targetUser);
    const target = await participantId(targetUser);
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query(`
        create function pg_temp.reject_identity_audit()
        returns trigger language plpgsql as $$
        begin
          if new.action = 'global_admin_granted' then
            raise exception 'intentional_audit_failure';
          end if;
          return new;
        end
        $$
      `);
      await client.query(`
        create trigger identity_test_reject_audit
        before insert on public.audit_events
        for each row execute function pg_temp.reject_identity_audit()
      `);
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({
          sub: administrator.id,
          role: "authenticated",
          aud: "authenticated",
          is_anonymous: false,
        }),
      ]);
      await client.query("set local role authenticated");
      await expect(
        client.query(`select public.grant_global_administrator($1, 'must roll back')`, [target]),
      ).rejects.toMatchObject({ code: "P0001" });
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }

    const { rows } = await admin.query<{ count: string }>(
      `select count(*) from public.global_administrators
        where participant_id = $1 and revoked_at is null`,
      [target],
    );
    expect(Number(rows[0].count)).toBe(0);
  });
});
