import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { z } from "zod";
import {
  sessionLifecycleProvenanceSchema,
  surveyCorrectionHistorySchema,
} from "./safe-history-lifecycle-contract";

type Client = SupabaseClient<Database>;

// Reject the entire response on malformed data; never log or query raw tables.
export async function getSessionSurveyCorrectionHistorySafe(client: Client, surveyId: string) {
  if (!z.uuid().safeParse(surveyId).success) return null;
  const { data, error } = await client.rpc("get_session_survey_correction_history_safe", {
    p_survey_id: surveyId,
  });
  const parsed = surveyCorrectionHistorySchema.safeParse(data);
  return !error && parsed.success ? parsed.data : null;
}
export async function getObservationSurveyCorrectionHistorySafe(
  client: Client,
  observationId: string,
) {
  if (!z.uuid().safeParse(observationId).success) return null;
  const { data, error } = await client.rpc("get_observation_survey_correction_history_safe", {
    p_observation_id: observationId,
  });
  const parsed = surveyCorrectionHistorySchema.safeParse(data);
  return !error && parsed.success && parsed.data.every((e) => e.observation_id === observationId)
    ? parsed.data
    : null;
}
export async function getSessionLifecycleProvenanceSafe(client: Client, surveyId: string) {
  if (!z.uuid().safeParse(surveyId).success) return null;
  const { data, error } = await client.rpc("get_session_lifecycle_provenance_safe", {
    p_survey_id: surveyId,
  });
  const parsed = sessionLifecycleProvenanceSchema.safeParse(data);
  return !error && parsed.success && parsed.data.survey_id === surveyId ? parsed.data : null;
}
