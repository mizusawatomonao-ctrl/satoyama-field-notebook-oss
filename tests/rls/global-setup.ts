import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { DATABASE_URL, RLS_TEST_MODE } from "./config";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../supabase/migrations");
const SHIM_SQL = path.resolve(__dirname, "supabase-shim.sql");

async function applyShimAndMigrations(): Promise<void> {
  const dbName = new URL(DATABASE_URL).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `RLS_TEST_MODE=shim drops and recreates schemas; refusing to run against database "${dbName}" (name must end with _test).`,
    );
  }

  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query(`
      drop schema if exists public cascade;
      drop schema if exists auth cascade;
      drop schema if exists storage cascade;
      drop schema if exists extensions cascade;
      create schema public;
      grant all on schema public to public;
    `);
    await client.query(await readFile(SHIM_SQL, "utf8"));

    const files = (await readdir(MIGRATIONS_DIR))
      .filter(
        (f) =>
          f.endsWith(".sql") &&
          (process.env.RLS_CONTRACT_PHASE !== "before-g0" ||
            f <= "0042_r3_u2_native_v2_media_finalization.sql"),
      )
      .sort();
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      try {
        await client.query(sql);
      } catch (error) {
        throw new Error(`migration ${file} failed: ${(error as Error).message}`);
      }
    }
    console.log(`[rls] shim mode: applied ${files.length} migrations to ${dbName}`);
  } finally {
    await client.end();
  }
}

async function assertMigrated(): Promise<void> {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ tablename: string; rowsecurity: boolean }>(
      `select tablename, rowsecurity from pg_tables where schemaname = 'public' order by tablename`,
    );
    const names = rows.map((r) => r.tablename);
    for (const required of ["profiles", "sites", "locations"]) {
      if (!names.includes(required)) {
        throw new Error(
          `table public.${required} is missing. Run \`supabase start\` (or \`supabase db reset\`) first, or set RLS_TEST_MODE=shim for a plain PostgreSQL.`,
        );
      }
    }
    const withoutRls = rows.filter((r) => !r.rowsecurity).map((r) => r.tablename);
    if (withoutRls.length > 0) {
      throw new Error(`tables without RLS: ${withoutRls.join(", ")}`);
    }
    console.log(`[rls] ${RLS_TEST_MODE} mode: ${names.length} public tables, all with RLS`);
  } finally {
    await client.end();
  }
}

export default async function globalSetup(): Promise<void> {
  if (RLS_TEST_MODE === "shim") {
    await applyShimAndMigrations();
  }
  await assertMigrated();
}
