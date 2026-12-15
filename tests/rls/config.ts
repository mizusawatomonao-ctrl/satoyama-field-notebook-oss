import "dotenv/config";

export type RlsTestMode = "supabase" | "shim";

/** Connection string of the database under test (superuser). */
export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

/**
 * supabase: migrations were already applied by `supabase start` / `supabase db reset`.
 * shim:     plain PostgreSQL; global setup wipes the schemas, loads
 *           tests/rls/supabase-shim.sql and applies supabase/migrations/*.sql.
 */
export const RLS_TEST_MODE: RlsTestMode =
  process.env.RLS_TEST_MODE === "shim" ? "shim" : "supabase";
