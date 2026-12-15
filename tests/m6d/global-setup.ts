import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { DATABASE_URL } from "../rls/config";
import recoverySetup from "../recovery/global-setup";
import resumeSetup from "../resume/global-setup";

export default async function setup() {
  assert.ok(process.env.DATABASE_URL && process.env.RLS_TEST_MODE);
  assert.match(new URL(DATABASE_URL).hostname, /^(localhost|127\.0\.0\.1)$/);
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    assert.equal(
      (await db.query("select to_regclass('private.media_cutover_target_registrations') ledger"))
        .rows[0].ledger,
      "private.media_cutover_target_registrations",
      "M6-D must follow the unchanged historical -> G0 -> G1 -> M-R1 stages",
    );
    assert.equal(
      (
        await db.query(
          "select count(*)::int n from information_schema.columns where table_schema='private' and table_name='media_cutover_target_registrations' and column_name='intended_manifest_revision'",
        )
      ).rows[0].n,
      0,
      "M6-D applies once; reset the disposable stages before rerunning",
    );
    for (const table of ["surveys", "observations", "media_assets"]) {
      assert.ok((await db.query("select count(*)::int n from public." + table)).rows[0].n > 0);
    }
    const tables = (
      await db.query(
        "select schemaname,tablename from pg_tables where schemaname in ('public','private','storage') order by 1,2",
      )
    ).rows;
    const snapshots = async () => {
      const result: unknown[] = [];
      for (const { schemaname, tablename } of tables) {
        const name = [schemaname, tablename]
          .map((s: string) => '"' + s.replaceAll('"', '""') + '"')
          .join(".");
        result.push(
          (
            await db.query(
              "select md5(coalesce(string_agg(to_jsonb(t)::text,',' order by to_jsonb(t)::text),'')) digest from " +
                name +
                " t",
            )
          ).rows,
        );
      }
      // Existing ACLs, owners, RLS, schemas, roles, functions, triggers, policies,
      // constraints and indexes are retained. Only ledger attributes are added.
      for (const sql of [
        "select oid,relowner,relacl,relrowsecurity,relforcerowsecurity from pg_class where relnamespace in ('public'::regnamespace,'private'::regnamespace,'storage'::regnamespace) order by oid",
        "select oid,pg_get_functiondef(oid) definition,proacl,proowner from pg_proc where prokind='f' and pronamespace in ('public'::regnamespace,'private'::regnamespace) order by oid",
        "select oid,to_jsonb(t) definition from pg_trigger t order by oid",
        "select oid,to_jsonb(t) definition from pg_policy t order by oid",
        "select oid,to_jsonb(t) definition from pg_namespace t order by oid",
        "select oid,to_jsonb(t) definition from pg_roles t order by oid",
        "select oid,to_jsonb(t) definition from pg_auth_members t order by oid",
        "select oid,to_jsonb(t) definition from pg_constraint t order by oid",
      ])
        result.push((await db.query(sql)).rows);
      return result;
    };
    const before = await snapshots();
    await db.query(
      await readFile(
        "supabase/migrations/20261026100320_m6_d_manifest_reference_foundation.sql",
        "utf8",
      ),
    );
    const after = await snapshots();
    // Every old catalog row must be identical. New helper/CHECK rows may be added.
    for (let i = 0; i < before.length; i++) {
      const oldRows = before[i] as Record<string, unknown>[];
      const newRows = after[i] as Record<string, unknown>[];
      if (i < tables.length) assert.deepEqual(newRows, oldRows, "M6-D changed existing table data");
      else {
        const byId = new Map(newRows.map((row) => [row.oid, row]));
        for (const row of oldRows)
          assert.deepEqual(byId.get(row.oid), row, "M6-D changed an existing catalog definition");
      }
    }
    assert.equal(
      (await db.query("select count(*)::int n from private.media_cutover_target_registrations"))
        .rows[0].n,
      0,
    );
    console.log(
      "[m6d] existing data/ACL/guards retained; manifest references added; writer remains inactive",
    );
  } finally {
    await db.end();
  }
  await recoverySetup();
  await resumeSetup();
}
