import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { DATABASE_URL, RLS_TEST_MODE } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_URL } from "../stack/config";

// Reproducible physical catalog fields are excluded from logical comparison.
// PostgreSQL 16: https://www.postgresql.org/docs/16/catalog-pg-class.html
// relpages/reltuples/relallvisible: planner/visibility estimates maintained by
// VACUUM/ANALYZE. relfrozenxid/relminmxid: VACUUM wraparound-management horizons.
// Exclude exactly these five top-level pg_class values, including from ordering.
// All other fields (including owner, ACL, RLS and relfilenode) and all other
// Catalogs remain complete. Scientific row digests are never normalized.
export const PG_CLASS_PHYSICAL_FIELDS = [
  "relpages",
  "reltuples",
  "relallvisible",
  "relfrozenxid",
  "relminmxid",
] as const;
export const PRESERVATION_CATALOGS = [
  "pg_class",
  "pg_attribute",
  "pg_constraint",
  "pg_index",
  "pg_proc",
  "pg_trigger",
  "pg_policy",
  "pg_namespace",
  "pg_roles",
  "pg_auth_members",
  "pg_default_acl",
] as const;

/** Shared with the regression so it exercises the same preservation gate. */
export async function preservationSnapshot(
  db: Client,
  tables: { schemaname: string; tablename: string }[],
  originals: Map<string, string[]>,
) {
  const result: unknown[] = [];
  for (const { schemaname, tablename } of tables) {
    const name = [schemaname, tablename]
      .map((s: string) => `"${s.replaceAll('"', '""')}"`)
      .join(".");
    result.push(
      (
        await db.query(
          `select md5(coalesce(string_agg(to_jsonb(t)::text,',' order by to_jsonb(t)::text),'')) digest from ${name} t`,
        )
      ).rows,
    );
  }
  for (const catalog of PRESERVATION_CATALOGS) {
    const identity =
      catalog === "pg_attribute" ? "attrelid" : catalog === "pg_index" ? "indexrelid" : "oid";
    const definition = catalog === "pg_class" ? "to_jsonb(t) - $2::text[]" : "to_jsonb(t)";
    result.push(
      (
        await db.query(
          `select ${definition} definition from pg_catalog.${catalog} t where ${identity}=any($1::oid[]) order by (${definition})::text`,
          catalog === "pg_class"
            ? [originals.get(catalog), PG_CLASS_PHYSICAL_FIELDS]
            : [originals.get(catalog)],
        )
      ).rows,
    );
  }
  return result;
}

export default async function setup() {
  assert.ok(process.env.DATABASE_URL && process.env.RLS_TEST_MODE);
  assert.match(new URL(DATABASE_URL).hostname, /^(localhost|127\.0\.0\.1)$/);
  if (RLS_TEST_MODE === "supabase") {
    assert.ok(
      STACK_AVAILABLE && process.env.SUPABASE_SERVICE_ROLE_KEY,
      "M-R1 real API regressions required",
    );
    assert.equal(new URL(SUPABASE_URL).hostname, new URL(DATABASE_URL).hostname);
  }
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    assert.equal(
      (await db.query("select to_regclass('private.media_cutover_target_registrations') ledger"))
        .rows[0].ledger,
      null,
      "M-R1 requires the disposable historical → G0 → G1 stages; reset before rerunning",
    );
    assert.equal(
      (await db.query("select count(*)::int n from pg_policies where policyname like 'm5_g1_%'"))
        .rows[0].n,
      4,
    );
    // G0's pre-freeze synthetic records survive G1. Require nonempty science,
    // so equality below cannot pass by comparing only empty relations.
    for (const table of ["surveys", "observations", "media_assets"]) {
      assert.ok((await db.query(`select count(*)::int n from public.${table}`)).rows[0].n > 0);
    }
    const tables = (
      await db.query(
        "select schemaname,tablename from pg_tables where schemaname in ('public','private','storage') order by 1,2",
      )
    ).rows;
    // Retain the identities of ALL existing Catalog objects, including M1,
    // G0/G1, Storage, classifier roles/ACLs and functions. New FK triggers are
    // additive; every pre-existing logical definition must remain equal.
    const originals = new Map<string, string[]>();
    for (const catalog of PRESERVATION_CATALOGS) {
      const identity =
        catalog === "pg_attribute" ? "attrelid" : catalog === "pg_index" ? "indexrelid" : "oid";
      originals.set(
        catalog,
        (
          await db.query(`select distinct ${identity}::text id from pg_catalog.${catalog}`)
        ).rows.map((r) => r.id),
      );
    }
    const snapshot = () => preservationSnapshot(db, tables, originals);
    const before = await snapshot();
    await db.query(
      await readFile("supabase/migrations/20261024231314_mr1_inactive_approval_ledger.sql", "utf8"),
    );
    assert.deepEqual(await snapshot(), before, "M-R1 changed existing data or Catalog definitions");
    assert.equal(
      (await db.query("select count(*)::int n from private.media_cutover_target_registrations"))
        .rows[0].n,
      0,
    );
    console.log(
      "[mr1] applied once to nonempty v1; every existing public/private/storage row and Catalog definition preserved; approval ledger empty",
    );
  } finally {
    await db.end();
  }
}
