import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { ARCHIVE_UNAVAILABLE_MESSAGE } from "./archive-recovery";
import { V1_READ_ONLY_MESSAGE } from "./v1-read-only";

type Client = SupabaseClient<Database>;
const lifecycle = z.object({
  authz_version: z.union([z.literal(1), z.literal(2)]),
  archived_at: z.string().nullable(),
});

/** G0 application checks only. Existing RLS and G0 DB guards remain authoritative. */
export async function surveyWriteError(client: Client, id: string) {
  const { data, error } = await client
    .from("surveys")
    .select("authz_version, archived_at")
    .eq("id", id)
    .maybeSingle();
  const parsed = lifecycle.safeParse(data);
  if (error || !parsed.success) return ARCHIVE_UNAVAILABLE_MESSAGE;
  return parsed.data.authz_version === 1 ? V1_READ_ONLY_MESSAGE : null;
}

export async function observationWriteError(client: Client, id: string) {
  // Minimal FK proof; no complete v2 row or safe-lookup fallback is introduced.
  const { data, error } = await client
    .from("observations")
    .select("archived_at, surveys!inner(authz_version, archived_at)")
    .eq("id", id)
    .maybeSingle();
  const parsed = z
    .object({ archived_at: z.string().nullable(), surveys: lifecycle })
    .safeParse(data);
  if (error || !parsed.success) return ARCHIVE_UNAVAILABLE_MESSAGE;
  const row = parsed.data;
  return row.surveys.authz_version === 1 ? V1_READ_ONLY_MESSAGE : null;
}

/** v2 managers can lack scientific SELECT. Keep their existing RPC authority path. */
export async function surveyPlaceWriteError(client: Client, id: string) {
  const { data, error } = await client
    .from("surveys")
    .select("archived_at")
    .eq("authz_version", 1)
    .eq("id", id)
    .maybeSingle();
  if (error) return ARCHIVE_UNAVAILABLE_MESSAGE;
  if (!data) return null; // Existing management RPC still authorizes missing/foreign/v2 targets.
  const parsed = z.object({ archived_at: z.string().nullable() }).safeParse(data);
  if (!parsed.success) return ARCHIVE_UNAVAILABLE_MESSAGE;
  return V1_READ_ONLY_MESSAGE;
}
