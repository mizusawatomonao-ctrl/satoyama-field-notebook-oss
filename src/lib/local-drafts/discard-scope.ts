"use client";

import { z } from "zod";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import { withVault } from "@/lib/original-vault/vault";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { ObservationDraft } from "./types";

const digest = (value: unknown) =>
  sha256Hex(new TextEncoder().encode(JSON.stringify(value)).buffer);
// Retained solely to recognize an already configured owner/device anchor.
export const discardTargetHash = (owner: ActiveNamespace, draftId: string, observationId: string) =>
  digest(["owner-discard-v01", bindingKey(owner), draftId, observationId]);
export const discardOwnerHash = (owner: ActiveNamespace) =>
  digest(["owner-discard-test-scope-v1", bindingKey(owner)]);

/** Deployment admits a full owner/device binding once. Local scope settings
 * never admit another Account or device, and a global flag is insufficient. */
export async function discardOwnerAllowed(owner: ActiveNamespace) {
  if (
    process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_ENABLED !== "true" ||
    owner.auth_kind !== "permanent" ||
    !installationRuntime.capture(owner) ||
    typeof navigator === "undefined" ||
    !/iPhone/.test(navigator.userAgent) ||
    !navigator.locks
  )
    return false;
  if (
    (process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_BINDINGS ?? "")
      .split(",")
      .includes(await discardOwnerHash(owner))
  )
    return true;
  const anchors = (process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS ?? "").split(",");
  if (!anchors.some((v) => /^[a-f0-9]{64}$/.test(v))) return false;
  // Existing #170/#171 configuration can establish the same complete binding;
  // no new per-record hashes are requested. Tombstones preserve this anchor.
  return withVault(owner, "READ_FAILED", async (db) => {
    const candidates = [
      ...(await db.observation_drafts.toArray())
        .filter((r) => sameBinding(r, owner) && r.v2_capture)
        .map((r) => [r.draft_id, r.v2_capture!.observation_local_id]),
      ...(await db.observation_discards.toArray())
        .filter((r) => sameBinding(r, owner))
        .map((r) => [r.draft_id, r.observation_local_id]),
    ];
    for (const [draft, observation] of candidates) {
      if (anchors.includes(await discardTargetHash(owner, draft, observation))) return true;
    }
    return false;
  });
}

const identity = z.strictObject({ draftId: z.uuid(), observationId: z.uuid() });
const scopeSchema = z.strictObject({
  version: z.literal(1),
  environment: z.boolean(),
  surveys: z.array(z.uuid()),
  sessions: z.array(z.uuid()),
  records: z.array(identity),
});
export type DiscardScope = z.infer<typeof scopeSchema>;
export type DiscardTarget = z.infer<typeof identity>;
const scopeKey = (owner: ActiveNamespace) => `satoyama.owner-discard-scope.v1:${bindingKey(owner)}`;
export function readDiscardScope(owner: ActiveNamespace): DiscardScope {
  const value = localStorage.getItem(scopeKey(owner));
  return value === null
    ? { version: 1, environment: false, surveys: [], sessions: [], records: [] }
    : scopeSchema.parse(JSON.parse(value));
}
export function writeDiscardScope(owner: ActiveNamespace, scope: DiscardScope) {
  localStorage.setItem(scopeKey(owner), JSON.stringify(scopeSchema.parse(scope)));
}
export function scopeIncludes(
  scope: DiscardScope,
  target: DiscardTarget,
  draft?: ObservationDraft,
) {
  return (
    scope.records.some(
      (r) => r.draftId === target.draftId && r.observationId === target.observationId,
    ) ||
    (!!draft &&
      (scope.environment ||
        (!!draft.survey_id && scope.surveys.includes(draft.survey_id)) ||
        (!!draft.session_id && scope.sessions.includes(draft.session_id))))
  );
}
