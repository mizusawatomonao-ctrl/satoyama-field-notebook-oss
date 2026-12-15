import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "../rls/db";

const ledger = "private.media_cutover_target_registrations";
const fn = "private.inspect_media_cutover_manifest_reference(uuid,bigint)";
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
async function rejected(db: PoolClient, sql: string, args: unknown[] = [], code = "42501") {
  await db.query("savepoint attempt");
  try {
    await expect(db.query(sql, args)).rejects.toMatchObject({ code });
  } finally {
    await db.query("rollback to savepoint attempt");
  }
}
async function fixture(db: PoolClient) {
  const source = (
    await db.query(
      "select s.id survey_id,s.site_id,to_char(s.updated_at,'YYYY-MM-DD HH24:MI:SS.USOF') source_survey_updated_at,b.participant_id actor_participant_id,b.id actor_binding_id,b.auth_subject actor_auth_subject,b.binding_epoch actor_binding_epoch from public.surveys s join public.participant_auth_bindings b on b.auth_subject=s.owner_id where s.authz_version=1 limit 1",
    )
  ).rows[0];
  expect(source).toBeDefined();
  const program = (
    await db.query(
      "insert into public.programs(name,created_by_participant_id) values('M6-D synthetic',$1) returning id",
      [source.actor_participant_id],
    )
  ).rows[0].id;
  return {
    ...source,
    revision: 2,
    operation_id: randomUUID(),
    intended_program_id: program,
    source_authz_version: 1,
    scope_digest_sha256: "ab".repeat(32),
    program_authority_audit_reference: randomUUID(),
    site_authority_audit_reference: randomUUID(),
    approval_audit_reference: randomUUID(),
    approved_at: "2026-01-01T00:00:00Z",
    registered_at: "2026-01-02T00:00:00Z",
    intended_manifest_revision: 9,
    manifest_format_version: 1,
    manifest_digest_sha256: "cd".repeat(32),
  };
}
async function insert(db: PoolClient, row: Record<string, unknown>) {
  const cols = Object.keys(row);
  return db.query(
    "insert into " +
      ledger +
      "(" +
      cols.join(",") +
      ") values(" +
      cols.map((_, i) => "$" + (i + 1)).join(",") +
      ")",
    Object.values(row),
  );
}
async function seed(db: PoolClient, row: Record<string, unknown>) {
  // Test-administrator only, in this transaction. Restored before assertions.
  await db.query("alter table " + ledger + " disable trigger media_target_registration_inactive");
  await insert(db, row);
  await db.query("alter table " + ledger + " enable trigger media_target_registration_inactive");
}
async function artifact(
  db: PoolClient,
  row: Record<string, unknown>,
  patch: Record<string, unknown> = {},
) {
  const value = {
    survey_id: row.survey_id,
    intended_program_id: row.intended_program_id,
    revision: row.intended_manifest_revision,
    manifest_format_version: row.manifest_format_version,
    manifest_digest_sha256: row.manifest_digest_sha256,
    verified_at: "2026-01-01T00:00:00Z",
    ...patch,
  };
  const cols = Object.keys(value);
  return (
    await db.query(
      "insert into private.cutover_readiness_artifacts(" +
        cols.join(",") +
        ") values(" +
        cols.map((_, i) => "$" + (i + 1)).join(",") +
        ") returning id",
      Object.values(value),
    )
  ).rows[0].id;
}
async function inspect(db: PoolClient, row: Record<string, unknown>) {
  return (
    await db.query("select * from private.inspect_media_cutover_manifest_reference($1,$2)", [
      row.survey_id,
      row.revision,
    ])
  ).rows[0];
}
describe("M6-D manifest reference foundation, M-R1 still inactive", () => {
  it("retains M1 private ACLs, immutable artifacts and G0's current cutover denial", async () => {
    for (const name of [
      "media_creator_attributions",
      "protected_media_objects",
      "protected_media_object_keys",
      "cutover_readiness_artifacts",
      "legacy_survey_cutover_completions",
    ]) {
      const table = "private." + name;
      expect(
        (await admin.query("select relrowsecurity from pg_class where oid=$1::regclass", [table]))
          .rows[0].relrowsecurity,
      ).toBe(true);
      for (const role of ["anon", "authenticated"])
        for (const permission of ["SELECT", "INSERT", "UPDATE", "DELETE"])
          expect(
            (
              await admin.query("select has_table_privilege($1,$2,$3) ok", [
                role,
                table,
                permission,
              ])
            ).rows[0].ok,
          ).toBe(false);
    }
    await rollback(async (db) => {
      const row = await fixture(db);
      await artifact(db, row);
      await rejected(db, "update private.cutover_readiness_artifacts set revision=10");
      await rejected(db, "delete from private.cutover_readiness_artifacts");
      await rejected(
        db,
        "select public.upgrade_survey_authorization($1,$2,'synthetic M6-D regression',null)",
        [row.survey_id, row.intended_program_id],
      );
    });
  });
  it("keeps table/schema/function ACLs closed and creates no writer or role", async () => {
    expect((await admin.query("select count(*)::int n from " + ledger)).rows[0].n).toBe(0);
    const proc = (
      await admin.query(
        "select prosecdef,provolatile,proconfig,pg_get_userbyid(proowner) owner from pg_proc where oid=$1::regprocedure",
        [fn],
      )
    ).rows[0];
    expect(proc).toMatchObject({ prosecdef: false, provolatile: "s", owner: "postgres" });
    expect(proc.proconfig).toContain('search_path=""');
    expect(
      (
        await admin.query(
          "select a.* from pg_proc p,lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=$1::regprocedure and a.grantee=0",
          [fn],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await admin.query(
          "select a.* from pg_class c,lateral aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where c.oid=$1::regclass and a.grantee=0",
          [ledger],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await admin.query("select relrowsecurity from pg_class where oid=$1::regclass", [ledger]))
        .rows[0].relrowsecurity,
    ).toBe(true);
    expect(
      (
        await admin.query(
          "select * from pg_policies where schemaname='private' and tablename='media_cutover_target_registrations'",
        )
      ).rows,
    ).toEqual([]);
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const permission of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        expect(
          (await admin.query("select has_table_privilege($1,$2,$3) ok", [role, ledger, permission]))
            .rows[0].ok,
        ).toBe(false);
      }
      expect(
        (await admin.query("select has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0]
          .ok,
      ).toBe(false);
      await rollback(async (db) => {
        await db.query("set local role " + role);
        for (const sql of [
          "select * from " + ledger,
          "insert into " + ledger + " default values",
          "update " + ledger + " set revision=7",
          "delete from " + ledger,
          "truncate " + ledger,
          "select * from private.inspect_media_cutover_manifest_reference(null,1)",
        ])
          await rejected(db, sql);
      });
    }
  });
  it("retains privileged and zero-row INSERT/UPDATE/DELETE/TRUNCATE denial, including fake GUC claims", async () => {
    await rollback(async (db) => {
      await db.query(
        "select set_config('app.media_cutover_enabled','true',true),set_config('request.jwt.claim.role','service_role',true)",
      );
      for (const sql of [
        "insert into " + ledger + " default values",
        "insert into " + ledger + "(survey_id) select id from public.surveys where false",
        "update " + ledger + " set revision=7 where false",
        "delete from " + ledger + " where false",
        "truncate " + ledger,
      ])
        await rejected(db, sql);
      const row = await fixture(db);
      await seed(db, row);
      await rejected(db, "update " + ledger + " set manifest_digest_sha256=repeat('a',64)");
      await rejected(db, "delete from " + ledger);
      await rejected(db, "truncate " + ledger);
      // BYPASSRLS plus a test-only raw grant still cannot bypass statement guards.
      await db.query(
        "grant usage on schema private to service_role; grant all on " +
          ledger +
          " to service_role; set local role service_role",
      );
      await rejected(db, "insert into " + ledger + " default values");
    });
  });
  it("requires all three manifest reference fields with independent positive revisions", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      await db.query(
        "alter table " + ledger + " disable trigger media_target_registration_inactive",
      );
      const invalid = async (patch: Record<string, unknown>, code: string) => {
        await db.query("savepoint invalid");
        try {
          await expect(insert(db, { ...row, ...patch })).rejects.toMatchObject({ code });
        } finally {
          await db.query("rollback to savepoint invalid");
        }
      };
      for (const name of [
        "intended_manifest_revision",
        "manifest_format_version",
        "manifest_digest_sha256",
      ])
        await invalid({ [name]: null }, "23502");
      for (const patch of [
        { intended_manifest_revision: 0 },
        { intended_manifest_revision: -1 },
        { manifest_format_version: 0 },
        { manifest_format_version: -1 },
        { manifest_digest_sha256: "AB".repeat(32) },
        { manifest_digest_sha256: "invalid" },
      ])
        await invalid(patch, "23514");
      await insert(db, row);
      expect(
        (await db.query("select revision::int a,intended_manifest_revision::int m from " + ledger))
          .rows,
      ).toEqual([{ a: 2, m: 9 }]);
    });
  });
  it("retains intended reference without an M1 artifact and reports missing approval separately", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      expect(await inspect(db, row)).toEqual({
        reference_status: "approval_missing",
        matched_artifact_id: null,
      });
      await seed(db, row);
      expect(await inspect(db, row)).toEqual({
        reference_status: "artifact_missing",
        matched_artifact_id: null,
      });
    });
  });
  it("matches approval revision 2 with manifest revision 9 without claiming readiness", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      await seed(db, row);
      const artifactId = await artifact(db, row);
      expect(await inspect(db, row)).toEqual({
        reference_status: "reference_matches_only",
        matched_artifact_id: artifactId,
      });
    });
  });
  for (const [name, patch] of [
    ["digest", { manifest_digest_sha256: "ef".repeat(32) }],
    ["format", { manifest_format_version: 2 }],
    ["revision", { revision: 10 }],
  ] as const)
    it("rejects manifest " + name + " substitution", async () => {
      await rollback(async (db) => {
        const row = await fixture(db);
        await seed(db, row);
        await artifact(db, row, patch);
        expect(await inspect(db, row)).toEqual({
          reference_status: name === "revision" ? "artifact_missing" : "artifact_mismatch",
          matched_artifact_id: null,
        });
      });
    });
  it("rejects another Survey or Program's artifact", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      // Rolled-back test administrator creates an independent pre-freeze parent.
      // Current application INSERT guards are restored before the assertions.
      await db.query("set local session_replication_role='replica'");
      const other = (
        await db.query(
          "insert into public.surveys(site_id,owner_id,observer_id,creator_participant_id) select site_id,owner_id,observer_id,creator_participant_id from public.surveys where id=$1 returning id",
          [row.survey_id],
        )
      ).rows[0];
      await db.query("set local session_replication_role='origin'");
      await seed(db, row);
      await artifact(db, row, { survey_id: other.id });
      expect(await inspect(db, row)).toEqual({
        reference_status: "artifact_missing",
        matched_artifact_id: null,
      });
      const otherProgram = (
        await db.query(
          "insert into public.programs(name,created_by_participant_id) values('other M6-D synthetic',$1) returning id",
          [row.actor_participant_id],
        )
      ).rows[0].id;
      await artifact(db, row, { intended_program_id: otherProgram });
      expect(await inspect(db, row)).toEqual({
        reference_status: "artifact_mismatch",
        matched_artifact_id: null,
      });
    });
  });
  it("supersedes old approval and old manifest without automatically retargeting either", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      await seed(db, row);
      await artifact(db, row);
      await artifact(db, row, { revision: 10 });
      expect(await inspect(db, row)).toEqual({
        reference_status: "manifest_superseded",
        matched_artifact_id: null,
      });
      await seed(db, {
        ...row,
        revision: 3,
        operation_id: randomUUID(),
        approval_audit_reference: randomUUID(),
      });
      expect(await inspect(db, row)).toEqual({
        reference_status: "approval_superseded",
        matched_artifact_id: null,
      });
      expect(
        (
          await db.query(
            "select intended_manifest_revision::int n from " +
              ledger +
              " where survey_id=$1 and revision=2",
            [row.survey_id],
          )
        ).rows[0].n,
      ).toBe(9);
    });
  });
  it("refuses migration over a populated ledger rather than inventing manifest evidence", async () => {
    await rollback(async (db) => {
      const row = await fixture(db);
      await seed(db, row);
      await rejected(
        db,
        await readFile(
          "supabase/migrations/20261026100320_m6_d_manifest_reference_foundation.sql",
          "utf8",
        ),
        [],
        "55000",
      );
    });
  });
});
