import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import type { Database, CurrentParticipant } from "@/lib/supabase/database.types";

/** A success URL is only acknowledged through current authenticated, target-scoped RLS. */
export async function hasSurveyTimeEvent(
  client: SupabaseClient<Database>,
  surveyId: string,
  corrected: unknown,
) {
  const eventId = z.uuid().safeParse(corrected);
  if (!eventId.success) return false;
  try {
    const { data, error } = await client
      .from("survey_time_change_events")
      .select("id")
      .eq("survey_id", surveyId)
      .eq("id", eventId.data)
      .maybeSingle();
    return !error && data?.id === eventId.data;
  } catch {
    return false;
  }
}

export function eligibleSurveyTimeOwner(
  userId: string,
  actor: CurrentParticipant | null,
  survey: { owner_id: string; authz_version: number },
) {
  return (
    survey.authz_version === 1 &&
    survey.owner_id === userId &&
    actor?.auth_kind === "permanent" &&
    actor.current_kind === "account"
  );
}

/** Validated Auth + live canonical identity. Session refresh retains session_id; login/context changes do not. */
export async function surveyTimeActor(client: SupabaseClient<Database>, user: User) {
  const [identity, claims] = await Promise.all([
    client.rpc("current_participant"),
    client.auth.getClaims(),
  ]);
  const actor = identity.data?.[0];
  const sessionId = claims.data?.claims.session_id;
  if (
    identity.error ||
    claims.error ||
    !actor ||
    actor.auth_kind !== "permanent" ||
    actor.current_kind !== "account" ||
    claims.data?.claims.sub !== user.id ||
    typeof sessionId !== "string"
  )
    return null;
  return {
    actor,
    context: createHash("sha256")
      .update(JSON.stringify([user.id, sessionId, actor]))
      .digest("hex"),
  };
}

export async function readSurveyTime(client: SupabaseClient<Database>, id: string) {
  const { data, error } = await client
    .from("surveys")
    .select("id, owner_id, authz_version, started_at, ended_at, time_zone, archived_at")
    .eq("authz_version", 1)
    .eq("id", id)
    .maybeSingle();
  return error ? null : data;
}
