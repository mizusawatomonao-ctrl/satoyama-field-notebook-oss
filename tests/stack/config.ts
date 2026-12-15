import "dotenv/config";

/**
 * Real-stack integration tests (Storage API + Auth over HTTP).
 * Only run when a local Supabase stack is reachable; skipped otherwise.
 * CI exports these from `supabase status -o env`.
 */
export const SUPABASE_URL = process.env.SUPABASE_URL ?? process.env.API_URL ?? "";
export const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ?? process.env.ANON_KEY ?? process.env.PUBLISHABLE_KEY ?? "";
export const STACK_AVAILABLE = SUPABASE_URL !== "" && SUPABASE_ANON_KEY !== "";
