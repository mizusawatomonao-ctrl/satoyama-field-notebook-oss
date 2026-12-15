import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "./db";

afterAll(closeDb);

describe("schema invariants", () => {
  it("every public table has RLS enabled; closed authority tables need no read policy", async () => {
    const { rows } = await admin.query<{
      tablename: string;
      rowsecurity: boolean;
      policies: string;
    }>(`
      select t.tablename, t.rowsecurity,
             (select count(*) from pg_policies p
               where p.schemaname = t.schemaname and p.tablename = t.tablename
                 and p.roles <> array['media_upload_policy_reader']::name[]) as policies
        from pg_tables t
       where t.schemaname = 'public'
       order by t.tablename
    `);
    expect(rows.map((r) => r.tablename)).toEqual([
      "audit_events",
      "device_installations",
      "global_administrators",
      "locations",
      "media_assets",
      "media_derivatives",
      "media_metadata_extractions",
      "observation_survey_change_events",
      "observation_time_change_events",
      "observations",
      "participant_auth_bindings",
      "participants",
      "place_change_events",
      "profiles",
      "program_roles",
      "programs",
      "session_lifecycle_events",
      "session_membership_events",
      "session_memberships",
      "site_role_events",
      "site_roles",
      "sites",
      "survey_time_change_events",
      "surveys",
      "v1_archive_state_events",
    ]);
    const closedAuthorityTables = new Set([
      "audit_events",
      "device_installations",
      "global_administrators",
      "participant_auth_bindings",
      "participants",
      "program_roles",
      "programs",
      "session_lifecycle_events",
      "site_role_events",
      "site_roles",
    ]);
    for (const row of rows) {
      expect(row.rowsecurity, `${row.tablename} must have RLS`).toBe(true);
      if (closedAuthorityTables.has(row.tablename)) {
        expect(Number(row.policies), `${row.tablename} must be closed by default`).toBe(0);
      } else {
        expect(Number(row.policies), `${row.tablename} must have policies`).toBeGreaterThan(0);
      }
    }
  });

  it("authenticated has no DELETE privilege on Phase 1 tables (archive-first)", async () => {
    const { rows } = await admin.query<{ table_name: string; privilege_type: string }>(`
      select table_name, privilege_type
        from information_schema.role_table_grants
       where grantee = 'authenticated' and table_schema = 'public'
    `);
    const deletes = rows.filter((r) => r.privilege_type === "DELETE");
    expect(deletes).toEqual([]);
  });

  it("anon has no privileges on Phase 1 tables", async () => {
    const { rows } = await admin.query(`
      select table_name, privilege_type
        from information_schema.role_table_grants
       where grantee = 'anon' and table_schema = 'public'
    `);
    expect(rows).toEqual([]);
  });

  it("media and source-documents buckets exist and are private", async () => {
    const { rows } = await admin.query<{
      id: string;
      public: boolean;
      file_size_limit: number | null;
    }>(
      `select id, public, file_size_limit from storage.buckets where id in ('media','source-documents') order by id`,
    );
    expect(rows.map((r) => r.id)).toEqual(["media", "source-documents"]);
    for (const row of rows) {
      expect(row.public).toBe(false);
      // Project-wide limit applies; not hard-coded (DECISIONS B-7).
      expect(row.file_size_limit).toBeNull();
    }
  });
});
