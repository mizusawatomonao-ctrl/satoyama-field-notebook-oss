import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { z } from "zod";
import {
  leaderProgramSchema,
  managementProgramSchema,
  managedSessionSummarySchema,
  membershipReconciliationReceiptSchema,
  sessionManagementContextSchema,
  sessionRosterSchema,
} from "./session-management-contract";

type Client = SupabaseClient<Database>;
const uuid = z.uuid();
const uniquePrograms = <T extends { program_id: string }>(programs: T[]) =>
  new Set(programs.map((p) => p.program_id)).size === programs.length;

// RPC authorization is authoritative. Reject whole malformed responses and
// transport failures without logs, cached authority or raw-table fallbacks.
async function read<T>(
  schema: z.ZodType<T>,
  request: () => PromiseLike<{ data: unknown; error: unknown }>,
) {
  try {
    const { data, error } = await request();
    if (error) return null;
    const parsed = schema.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function listActiveLeaderProgramsSafe(client: Client) {
  return read(z.array(leaderProgramSchema).refine(uniquePrograms), () =>
    client.rpc("list_active_leader_programs_safe"),
  );
}
export function listLeaderProgramsForSessionManagementSafe(client: Client) {
  return read(z.array(managementProgramSchema).refine(uniquePrograms), () =>
    client.rpc("list_leader_programs_for_session_management_safe"),
  );
}
export function listProgramNamesForAdministration(client: Client) {
  return read(z.array(z.strictObject({ id: uuid, name: z.string() })), () =>
    client.rpc("list_program_names_for_administration"),
  );
}
export async function listOfficialSessionsForManagementSafe(client: Client, programId: string) {
  if (!uuid.safeParse(programId).success) return null;
  const sessions = await read(z.array(managedSessionSummarySchema), () =>
    client.rpc("list_official_sessions_for_management_safe", { p_program_id: programId }),
  );
  return sessions &&
    sessions.every((s) => s.program_id === programId.toLowerCase()) &&
    new Set(sessions.map((s) => s.survey_id)).size === sessions.length
    ? sessions
    : null;
}
export async function getOfficialSessionManagementContext(client: Client, surveyId: string) {
  if (!uuid.safeParse(surveyId).success) return null;
  const context = await read(sessionManagementContextSchema, () =>
    client.rpc("get_official_session_management_context", { p_survey_id: surveyId }),
  );
  return context?.survey_id === surveyId.toLowerCase() ? context : null;
}
export function getOfficialSessionRosterSafe(client: Client, surveyId: string) {
  if (!uuid.safeParse(surveyId).success) return Promise.resolve(null);
  return read(sessionRosterSchema, () =>
    client.rpc("get_official_session_roster_safe", { p_survey_id: surveyId }),
  );
}
export function getOfficialSurveyEditFields(client: Client, surveyId: string) {
  return read(
    z.strictObject({
      weather: z.string().nullable(),
      air_temperature_c: z.number().nullable(),
      notes: z.string().nullable(),
      updated_at: z.iso.datetime({ offset: true }),
    }),
    () => client.rpc("get_official_survey_edit_fields", { p_survey_id: surveyId }),
  );
}
export async function verifyParticipantCodeForSession(
  client: Client,
  surveyId: string,
  participantCode: string,
) {
  if (!uuid.safeParse(surveyId).success || !uuid.safeParse(participantCode).success) return null;
  // null = unavailable/invalid; false = an authorized lookup found no eligible code.
  return read(z.boolean(), () =>
    client.rpc("verify_participant_code_for_session", {
      p_survey_id: surveyId,
      p_participant_code: participantCode,
    }),
  );
}
export async function getOfficialSessionMembershipReconciliationReceiptSafe(
  client: Client,
  surveyId: string,
  participantCode: string,
  expectedReason: string,
) {
  if (
    !uuid.safeParse(surveyId).success ||
    !uuid.safeParse(participantCode).success ||
    !z.string().safeParse(expectedReason).success
  )
    return null;
  // PostgreSQL btrim normalization is applied by the DB, just as in existing writes.
  const receipt = await read(membershipReconciliationReceiptSchema, () =>
    client.rpc("get_official_session_membership_reconciliation_receipt_safe", {
      p_survey_id: surveyId,
      p_participant_code: participantCode,
      p_expected_reason: expectedReason,
    }),
  );
  return receipt &&
    (receipt.projection === null ||
      receipt.projection.participant_code === participantCode.toLowerCase())
    ? receipt
    : null;
}
