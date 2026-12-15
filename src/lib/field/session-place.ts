import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { sessionPlaceSchema } from "./session-place-contract";

type Client = SupabaseClient<Database>;

/** Includes only the Session's configured, observed and historical places. */
export async function getSessionPlaceSummary(client: Client, surveyId: string) {
  const { data, error } = await client.rpc("get_session_place_summary", {
    p_survey_id: surveyId,
  });
  if (error) return null;
  return sessionPlaceSchema.safeParse(data).data ?? null;
}

/** Entry choices for an active contributor, or the eligible legacy owner. */
export async function getSessionEntryPlaceCatalog(client: Client, surveyId: string) {
  const { data, error } = await client.rpc("get_session_entry_place_catalog", {
    p_survey_id: surveyId,
  });
  if (error) return null;
  return sessionPlaceSchema.safeParse(data).data ?? null;
}

/** Correction management only; never confers Session or Site read authority. */
export async function canManageSurveyPlaceCorrection(client: Client, surveyId: string) {
  const { data, error } = await client.rpc("can_manage_survey_place_correction", {
    p_survey_id: surveyId,
  });
  return !error && data === true;
}
