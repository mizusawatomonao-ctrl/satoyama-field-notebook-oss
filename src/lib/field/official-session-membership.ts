import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import {
  getOfficialSessionManagementContext,
  getOfficialSessionRosterSafe,
  verifyParticipantCodeForSession,
  getOfficialSessionMembershipReconciliationReceiptSafe,
} from "./session-management";
import {
  membershipTargetSchema,
  membershipRequestSchema,
  membershipSnapshotSchema,
  membershipPre,
  sameMembershipPre,
  meaningfulMembershipChange,
  requestedExpiry,
  classifyMembershipEvidence,
  type MembershipRequest,
  type MembershipMutationResult,
  type MembershipReconciliationResult,
} from "./official-session-membership-contract";
type Client = SupabaseClient<Database>;

function permitsMutation(state: "open" | "ended" | "archived", q: MembershipRequest) {
  return (
    state === "open" ||
    (state === "ended" && (q.mutation === "revoke" || q.intent.role === "viewer"))
  );
}

export async function verifyMembershipParticipant(client: Client, raw: unknown) {
  const q = membershipTargetSchema.safeParse(raw);
  if (!q.success) return false;
  const context = await getOfficialSessionManagementContext(client, q.data.survey_id);
  return (
    !!context &&
    context.state !== "archived" &&
    (await verifyParticipantCodeForSession(client, q.data.survey_id, q.data.participant_code)) ===
      true
  );
}
async function validateFresh(client: Client, q: MembershipRequest) {
  // F context is already v2/exact-scope/leader authorized. No browser authority flags.
  const context = await getOfficialSessionManagementContext(client, q.survey_id);
  if (!context || !permitsMutation(context.state, q)) return { kind: "denied" } as const;
  const roster = await getOfficialSessionRosterSafe(client, q.survey_id);
  if (!roster || roster.time_zone !== context.time_zone) return { kind: "denied" } as const;
  const entry = roster.entries.find((m) => m.participant_code === q.participant_code) ?? null;
  if (
    !meaningfulMembershipChange(q, entry) ||
    (requestedExpiry(q) !== null &&
      Date.parse(requestedExpiry(q)!) <= Date.parse(roster.evaluated_at))
  )
    return { kind: "invalid" } as const;
  // Revoke remains possible for a subsequently ineligible Account.
  if (
    q.mutation !== "revoke" &&
    (await verifyParticipantCodeForSession(client, q.survey_id, q.participant_code)) !== true
  )
    return { kind: "denied" } as const;
  return { pre: membershipPre(entry) };
}
export async function prepareMembership(client: Client, raw: unknown) {
  const q = membershipRequestSchema.safeParse(raw);
  return q.success ? validateFresh(client, q.data) : ({ kind: "invalid" } as const);
}
export async function submitMembership(
  client: Client,
  raw: unknown,
): Promise<MembershipMutationResult> {
  const parsed = membershipSnapshotSchema.safeParse(raw);
  if (!parsed.success) return { kind: "invalid" };
  const s = parsed.data;
  const fresh = await validateFresh(client, s);
  if (fresh.kind) return { kind: fresh.kind };
  if (!sameMembershipPre(s.pre, fresh.pre)) return { kind: "invalid" };
  // App preflight comparison is not CAS. DB locks/fresh reauthorization remain authoritative.
  const context = await getOfficialSessionManagementContext(client, s.survey_id);
  if (!context || !permitsMutation(context.state, s)) return { kind: "denied" };
  try {
    const { data, error } =
      s.mutation === "revoke"
        ? await client.rpc("revoke_session_membership", {
            p_survey_id: s.survey_id,
            p_participant_id: s.participant_code,
            p_reason: s.intent.reason,
          })
        : await client.rpc("grant_session_membership", {
            p_survey_id: s.survey_id,
            p_participant_id: s.participant_code,
            p_role: s.intent.role,
            p_valid_from: null,
            p_valid_until: requestedExpiry(s),
            p_reason: s.intent.reason,
          });
    // All unprovable post-dispatch results retain the snapshot. Never replay.
    if (error || !z.number().int().positive().max(Number.MAX_SAFE_INTEGER).safeParse(data).success)
      return { kind: "uncertain" };
    return { kind: "success" };
  } catch {
    return { kind: "uncertain" };
  }
}
export async function readMembershipRoster(client: Client, surveyId: string) {
  const context = await getOfficialSessionManagementContext(client, surveyId);
  if (!context) return null;
  const roster = await getOfficialSessionRosterSafe(client, surveyId);
  return roster?.time_zone === context.time_zone ? { roster, state: context.state } : null;
}
export async function reconcileMembership(
  client: Client,
  raw: unknown,
): Promise<MembershipReconciliationResult> {
  const parsed = membershipSnapshotSchema.safeParse(raw);
  const unavailable = { kind: "access-unavailable", roster: null } as const;
  if (!parsed.success) return unavailable;
  const s = parsed.data;
  // Reads may proceed after end/archive; only current Program leadership authorizes them.
  const current = await readMembershipRoster(client, s.survey_id);
  if (!current) return unavailable;
  const receipt = await getOfficialSessionMembershipReconciliationReceiptSafe(
    client,
    s.survey_id,
    s.participant_code,
    s.intent.reason,
  );
  if (!receipt) return unavailable;
  return { kind: classifyMembershipEvidence(s, current.roster, receipt), roster: current.roster };
}
