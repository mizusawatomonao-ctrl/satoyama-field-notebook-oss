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

let first: TestUser;
let second: TestUser;

beforeAll(async () => {
  first = await createTestUser("installation-first");
  second = await createTestUser("installation-second");
});

afterAll(async () => {
  await deleteTestUsers([first, second]);
  await closeDb();
});

type ContextRow = {
  installation_id: string;
  auth_context_id: string;
  participant_id: string;
  binding_id: string;
  binding_epoch: string;
  auth_kind: string;
  context_state: string;
};

async function ensure(user: TestUser, installationId: string): Promise<ContextRow> {
  const { rows } = await queryAs<ContextRow>(
    user,
    `select * from public.ensure_device_installation_context($1)`,
    [installationId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

describe("installation/auth-context registry", () => {
  it("returns an idempotent context for the canonical current binding epoch", async () => {
    const installationId = randomUUID();
    const one = await ensure(first, installationId);
    const two = await ensure(first, installationId);
    expect(two).toEqual(one);
    expect(one).toMatchObject({
      installation_id: installationId,
      binding_epoch: "1",
      auth_kind: "permanent",
      context_state: "active",
    });
  });

  it("issues distinct contexts to different identities on the same installation", async () => {
    const installationId = randomUUID();
    const a = await ensure(first, installationId);
    const b = await ensure(second, installationId);
    expect(a.auth_context_id).not.toBe(b.auth_context_id);
    expect(a.participant_id).not.toBe(b.participant_id);
    expect(a.binding_id).not.toBe(b.binding_id);
  });

  it("accepts no participant/binding/epoch/auth-kind authority inputs", async () => {
    const args = await admin.query<{ args: string }>(
      `select pg_get_function_identity_arguments(p.oid) as args
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname = 'ensure_device_installation_context'`,
    );
    expect(args.rows).toEqual([{ args: "p_installation_id uuid" }]);

    const context = await ensure(first, randomUUID());
    const canonical = await queryAs<{ participant_id: string; binding_id: string }>(
      first,
      `select participant_id, binding_id from public.current_participant()`,
    );
    expect(context.participant_id).toBe(canonical.rows[0].participant_id);
    expect(context.binding_id).toBe(canonical.rows[0].binding_id);
  });

  it("denies direct table reads and DML to authenticated clients", async () => {
    const installationId = randomUUID();
    await ensure(first, installationId);
    expect(await expectRejected(first, `select * from public.device_installations`)).toBe("42501");
    expect(
      await expectRejected(
        first,
        `insert into public.device_installations (
           installation_id, participant_id, binding_id, binding_epoch, auth_kind
         ) values ($1, $2, $3, 999, 'permanent')`,
        [installationId, randomUUID(), randomUUID()],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        first,
        `update public.device_installations set last_activity_at = now()`,
      ),
    ).toBe("42501");
    expect(await expectRejected(first, `delete from public.device_installations`)).toBe("42501");
  });

  it("does not turn an installation identifier into Program or scientific authority", async () => {
    const installationId = randomUUID();
    await ensure(first, installationId);
    await ensure(second, installationId);
    const adminCheck = await queryAs<{ allowed: boolean }>(
      second,
      `select public.is_current_global_administrator() as allowed`,
    );
    expect(adminCheck.rows).toEqual([{ allowed: false }]);

    const policies = await admin.query<{ expression: string }>(
      `select coalesce(qual, '') || ' ' || coalesce(with_check, '') as expression
         from pg_policies
        where schemaname = 'public'
          and tablename <> 'device_installations'`,
    );
    expect(
      policies.rows.every((row) => !/installation_id|auth_context_id/i.test(row.expression)),
    ).toBe(true);
  });
});
