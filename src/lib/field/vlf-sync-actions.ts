"use server";

import { z } from "zod";
import { verifySession, getCurrentParticipant } from "@/lib/auth/dal";
import { vaultFirstCaptureEnabled } from "@/lib/local-drafts/v2-features";
import { normalizedObservationFieldsSchema } from "./schemas";
import { getSessionEntryPlaceCatalog } from "./session-place";
import { syncObservation } from "./sync-actions";
import { wallTimeToInstant } from "@/lib/time/zoned";

const binding = z.strictObject({
  installation_id: z.uuid(),
  auth_context_id: z.uuid(),
  participant_id: z.uuid(),
  binding_id: z.uuid(),
  binding_epoch: z.number().int().positive(),
  auth_kind: z.literal("permanent"),
});
const inputSchema = z.strictObject({
  owner: binding,
  payload: normalizedObservationFieldsSchema
    .extend({ survey_id: z.uuid(), client_sync_id: z.uuid() })
    .strict(),
  server_id: z.uuid().nullable(),
  inspect_only: z.boolean(),
});
/** Runtime capability only. Every dispatch still verifies its target authority. */
export async function vlfSyncAvailable(): Promise<boolean> {
  if (!vaultFirstCaptureEnabled()) return false;
  try {
    const { user } = await verifySession();
    const actor = await getCurrentParticipant();
    return (
      !user.is_anonymous && actor.auth_kind === "permanent" && actor.current_kind === "account"
    );
  } catch {
    return false;
  }
}
export async function syncVlfObservation(
  raw: unknown,
): Promise<{ ok: true; id: string } | { ok: false; reason: "UNAVAILABLE" | "CONFLICT" }> {
  if (!vaultFirstCaptureEnabled()) return { ok: false, reason: "UNAVAILABLE" };
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "UNAVAILABLE" };
  const { owner, payload, server_id, inspect_only } = parsed.data;
  try {
    const { supabase, user } = await verifySession();
    const participant = await getCurrentParticipant();
    if (
      user.is_anonymous ||
      participant.auth_kind !== "permanent" ||
      participant.current_kind !== "account"
    )
      return { ok: false, reason: "UNAVAILABLE" };
    const authorizeBinding = async () => {
      const { data, error } = await supabase.rpc("ensure_device_installation_context", {
        p_installation_id: owner.installation_id,
      });
      const context = data?.[0];
      if (
        error ||
        !context ||
        context.context_state !== "active" ||
        Object.keys(owner).some(
          (k) => context[k as keyof typeof context] !== owner[k as keyof typeof owner],
        )
      )
        throw new Error();
      if (participant.participant_id !== owner.participant_id) throw new Error();
    };
    const readSurvey = async () => {
      const { data: survey, error: surveyError } = await supabase
        .from("surveys")
        .select("id,time_zone,authz_version,ended_at,archived_at")
        .eq("id", payload.survey_id)
        .eq("authz_version", 2)
        .maybeSingle();
      if (surveyError || !survey) throw new Error();
      return survey;
    };
    await authorizeBinding();
    const survey = await readSurvey();
    const authorizeWrite = async () => {
      await authorizeBinding();
      if (!(await getSessionEntryPlaceCatalog(supabase, payload.survey_id))) throw new Error();
      const current = await readSurvey();
      if (current.ended_at !== null || current.archived_at !== null) throw new Error();
    };
    const read = async () => {
      const { data, error } = await supabase
        .from("observations")
        .select("*")
        .eq("client_sync_id", payload.client_sync_id)
        .maybeSingle();
      if (error) throw new Error();
      return data;
    };
    // Media is an attachment to a confirmed parent, not another body submission.
    // Corrected scientific fields may differ from this device's immutable capture.
    // Require the exact previously confirmed parent and current write authority;
    // ordinary body synchronization keeps its strict full-payload reconciliation.
    const matches = (row: NonNullable<Awaited<ReturnType<typeof read>>>) => {
      if (inspect_only) {
        return (
          !!server_id &&
          row.id === server_id &&
          row.client_sync_id === payload.client_sync_id &&
          row.survey_id === payload.survey_id &&
          row.creator_participant_id === owner.participant_id
        );
      }
      const instant = wallTimeToInstant(payload.observed_at, survey.time_zone);
      return (
        !!instant &&
        row.creator_participant_id === owner.participant_id &&
        (!server_id || row.id === server_id) &&
        Object.entries(payload).every(([key, value]) =>
          key === "observed_at"
            ? Date.parse(row.observed_at) === instant.getTime()
            : row[key as keyof typeof row] === value,
        )
      );
    };
    const existing = await read();
    if (existing && !matches(existing)) return { ok: false, reason: "CONFLICT" };
    if (inspect_only) {
      // Media authorization is never granted by a read-only body receipt.
      await authorizeWrite();
      if (!existing || existing.archived_at !== null) return { ok: false, reason: "UNAVAILABLE" };
    } else if (!existing) {
      // Only this branch may insert. A hidden/missing receipt never relaxes RLS.
      await authorizeWrite();
      await syncObservation(payload);
    }
    // Reconcile an existing immutable payload with ordinary caller SELECT only.
    // Session/contributor loss does not prove a prior request was rejected.
    // No new RPC, privileged reader or write-after-close exception is used.
    await authorizeBinding();
    if (inspect_only) await authorizeWrite();
    const confirmed = await read();
    if (!confirmed) return { ok: false, reason: "UNAVAILABLE" };
    if (!matches(confirmed)) return { ok: false, reason: "CONFLICT" };
    if (inspect_only && confirmed.archived_at !== null) return { ok: false, reason: "UNAVAILABLE" };
    return { ok: true, id: confirmed.id };
  } catch {
    return { ok: false, reason: "UNAVAILABLE" };
  }
}
