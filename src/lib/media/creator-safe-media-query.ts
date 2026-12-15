import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { z } from "zod";
import { creatorSafeMediaSchema } from "./creator-safe-media-contract";

/** Shared safe RPC adapter. null is unavailable; [] is authorized and empty. */
export async function getObservationMediaCreatorSafe(
  client: SupabaseClient<Database>,
  observationId: string,
  signal?: AbortSignal,
) {
  if (!z.uuid().safeParse(observationId).success) return null;
  const request = client.rpc("get_observation_media_creator_safe", {
    p_observation_id: observationId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  const parsed = creatorSafeMediaSchema.safeParse(data);
  return !error && parsed.success && parsed.data.every((e) => e.observation_id === observationId)
    ? parsed.data
    : null;
}
