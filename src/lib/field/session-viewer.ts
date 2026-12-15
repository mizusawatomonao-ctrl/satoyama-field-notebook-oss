import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { z } from "zod";
import { observationViewerSchema, sessionViewerSchema } from "./session-viewer-contract";

type Client = SupabaseClient<Database>;

// Reject entire malformed payloads. Never log or fall back to raw v2 rows.
export async function getSessionViewerSafe(client: Client, surveyId: string) {
  if (!z.uuid().safeParse(surveyId).success) return null;
  const { data, error } = await client.rpc("get_session_viewer_safe", { p_survey_id: surveyId });
  const parsed = sessionViewerSchema.safeParse(data);
  return !error && parsed.success && parsed.data.session.survey_id === surveyId
    ? parsed.data
    : null;
}
export async function getObservationViewerSafe(client: Client, observationId: string) {
  if (!z.uuid().safeParse(observationId).success) return null;
  const { data, error } = await client.rpc("get_observation_viewer_safe", {
    p_observation_id: observationId,
  });
  const parsed = observationViewerSchema.safeParse(data);
  return !error && parsed.success && parsed.data.observation.observation_id === observationId
    ? parsed.data
    : null;
}
