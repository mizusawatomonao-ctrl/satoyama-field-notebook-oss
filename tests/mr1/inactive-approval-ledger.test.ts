import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "../rls/db";

const table = "private.media_cutover_target_registrations";
const guard = "private.reject_inactive_media_target_registration()";
afterAll(closeDb);

async function rollback(run: (db: PoolClient) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function rejected(
  db: PoolClient,
  sql: string,
  args: unknown[],
  code: string,
  message?: string,
) {
  await db.query("savepoint attempt");
  try {
    await expect(db.query(sql, args)).rejects.toMatchObject({
      code,
      ...(message ? { message } : {}),
    });
  } finally {
    await db.query("rollback to savepoint attempt");
  }
}
async function fixture(db: PoolClient) {
  const source = (
    await db.query(`select s.id survey_id,s.site_id,s.updated_at source_survey_updated_at,
      b.participant_id actor_participant_id,b.id actor_binding_id,b.auth_subject actor_auth_subject,
      b.binding_epoch actor_binding_epoch
      from public.surveys s join public.participant_auth_bindings b on b.auth_subject=s.owner_id
      where s.authz_version=1 limit 1`)
  ).rows[0];
  expect(source).toBeDefined();
  const program = (
    await db.query(
      "insert into public.programs(name,created_by_participant_id) values('MR1 synthetic',$1) returning id",
      [source.actor_participant_id],
    )
  ).rows[0].id;
  return {
    ...source,
    revision: 1,
    operation_id: randomUUID(),
    intended_program_id: program,
    source_authz_version: 1,
    scope_digest_sha256: "ab".repeat(32),
    program_authority_audit_reference: randomUUID(),
    site_authority_audit_reference: randomUUID(),
    approval_audit_reference: randomUUID(),
    approved_at: new Date("2026-01-01Z"),
    registered_at: new Date("2026-01-02Z"),
  };
}
function insert(db: PoolClient, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  return db.query(
    `insert into ${table} (${columns.join(",")}) values (${columns.map((_, i) => `$${i + 1}`).join(",")})`,
    Object.values(row),
  );
}
async function invalid(db: PoolClient, row: Record<string, unknown>, code: string) {
  await db.query("savepoint invalid");
  try {
    await expect(insert(db, row)).rejects.toMatchObject({ code });
  } finally {
    await db.query("rollback to savepoint invalid");
  }
}

describe("M-R1 inactive Survey approval evidence", () => {
  it("is empty, RLS enabled without policies, with closed function and table ACLs", async () => {
    expect((await admin.query(`select count(*)::int n from ${table}`)).rows[0].n).toBe(0);
    expect(
      (await admin.query("select relrowsecurity from pg_class where oid=$1::regclass", [table]))
        .rows[0].relrowsecurity,
    ).toBe(true);
    expect(
      (
        await admin.query(
          "select * from pg_policies where schemaname='private' and tablename='media_cutover_target_registrations'",
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await admin.query(
          `select a.* from pg_class c, lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where c.oid=$1::regclass and a.grantee=0`,
          [table],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await admin.query(
          `select a.* from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=$1::regprocedure and a.grantee=0`,
          [guard],
        )
      ).rows,
    ).toEqual([]);
    const fn = (
      await admin.query("select prosecdef,proconfig from pg_proc where oid=$1::regprocedure", [
        guard,
      ])
    ).rows[0];
    expect(fn.prosecdef).toBe(false);
    expect(fn.proconfig).toContain('search_path=""');
  });

  for (const role of ["anon", "authenticated", "service_role"]) {
    it(`${role} has no table/column/function privileges and actual operations fail`, async () => {
      await rollback(async (db) => {
        for (const privilege of [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
          "REFERENCES",
          "TRIGGER",
        ]) {
          expect(
            (await db.query("select has_table_privilege($1,$2,$3) ok", [role, table, privilege]))
              .rows[0].ok,
          ).toBe(false);
        }
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "REFERENCES"]) {
          expect(
            (
              await db.query("select has_any_column_privilege($1,$2,$3) ok", [
                role,
                table,
                privilege,
              ])
            ).rows[0].ok,
          ).toBe(false);
        }
        expect(
          (await db.query("select has_function_privilege($1,$2,'EXECUTE') ok", [role, guard]))
            .rows[0].ok,
        ).toBe(false);
        await db.query(`set local role ${role}`);
        for (const sql of [
          `select * from ${table}`,
          `insert into ${table} default values`,
          `update ${table} set revision=2`,
          `delete from ${table}`,
          `truncate ${table}`,
        ]) {
          await rejected(db, sql, [], "42501");
        }
      });
    });
  }

  it("rejects privileged INSERT and empty UPDATE/DELETE/TRUNCATE without any activation bypass", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      await db.query("savepoint valid_insert");
      await expect(insert(db, row)).rejects.toMatchObject({
        code: "42501",
        message: "media_target_registration_inactive",
      });
      await db.query("rollback to savepoint valid_insert");
      await db.query("select set_config('app.media_cutover_enabled','true',true)");
      for (const sql of [
        `insert into ${table} default values`,
        `insert into ${table}(survey_id) select id from public.surveys where false`,
        `update ${table} set revision=2`,
        `delete from ${table}`,
        `truncate ${table}`,
      ]) {
        await rejected(db, sql, [], "42501", "media_target_registration_inactive");
      }
      // Transaction-only grant proves BYPASSRLS cannot bypass the closed guard.
      await db.query(
        `grant usage on schema private to service_role; grant all on ${table} to service_role`,
      );
      await db.query("set local role service_role");
      await rejected(
        db,
        `insert into ${table} default values`,
        [],
        "42501",
        "media_target_registration_inactive",
      );
    });
  });

  it("constrains Survey revisions, operation IDs and approval audit references independently", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      // Test administrator only: structural constraints are dormant behind the
      // INSERT guard. Rollback restores the guard and removes every fixture.
      await db.query(`alter table ${table} disable trigger media_target_registration_inactive`);
      await insert(db, row);
      await invalid(
        db,
        { ...row, operation_id: randomUUID(), approval_audit_reference: randomUUID() },
        "23505",
      );
      await invalid(db, { ...row, revision: 2, approval_audit_reference: randomUUID() }, "23505");
      await invalid(db, { ...row, revision: 2, operation_id: randomUUID() }, "23505");
      await insert(db, {
        ...row,
        revision: 2,
        operation_id: randomUUID(),
        approval_audit_reference: randomUUID(),
      });
      // Same revision on another Survey is valid; this is not a global revision.
      // Synthetic pre-freeze parent only; restore every guard before assertions.
      await db.query("set local session_replication_role='replica'");
      const otherSurvey = (
        await db.query(
          "insert into public.surveys(site_id,owner_id,observer_id,creator_participant_id) select site_id,owner_id,observer_id,creator_participant_id from public.surveys where id=$1 returning id",
          [row.survey_id],
        )
      ).rows[0].id;
      await db.query("set local session_replication_role='origin'");
      await insert(db, {
        ...row,
        survey_id: otherSurvey,
        operation_id: randomUUID(),
        approval_audit_reference: randomUUID(),
      });
      await db.query(`alter table ${table} enable trigger media_target_registration_inactive`);
      for (const sql of [
        `update ${table} set revision=3`,
        `delete from ${table}`,
        `truncate ${table}`,
      ]) {
        await rejected(db, sql, [], "42501", "media_target_registration_inactive");
      }
      expect((await db.query(`select count(*)::int n from ${table}`)).rows[0].n).toBe(3);
    });
  });

  it("rejects missing parents, invalid revisions/snapshots/digests, audit types and approval order", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      await db.query(`alter table ${table} disable trigger media_target_registration_inactive`);
      for (const column of [
        "survey_id",
        "intended_program_id",
        "site_id",
        "actor_participant_id",
        "actor_binding_id",
      ]) {
        await invalid(db, { ...row, [column]: randomUUID() }, "23503");
      }
      for (const patch of [
        { revision: 0 },
        { revision: -1 },
        { actor_binding_epoch: 0 },
        { source_authz_version: 2 },
        { scope_digest_sha256: "invalid" },
        { scope_digest_sha256: "AB".repeat(32) },
        { approved_at: new Date("2026-01-03Z") },
      ]) {
        await invalid(db, { ...row, ...patch }, "23514");
      }
      for (const column of Object.keys(row)) await invalid(db, { ...row, [column]: null }, "23502");
      for (const column of [
        "operation_id",
        "program_authority_audit_reference",
        "site_authority_audit_reference",
        "approval_audit_reference",
      ]) {
        await invalid(db, { ...row, [column]: "not-a-uuid" }, "22P02");
      }
    });
  });
});
