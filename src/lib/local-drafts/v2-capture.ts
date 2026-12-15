"use client";

import { z } from "zod";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { createObservationSchema } from "@/lib/field/schemas";
import { ensureCurrent, OriginalVaultError } from "@/lib/original-vault/vault";
import { namespacedRecordId, sameNamespace, type ActiveNamespace } from "@/lib/queue/db";
import {
  DraftConflictError,
  parseDraftContent,
  readDraftLinks,
  readDraftRecord,
  requireDraftOriginal,
  withDraftStore,
} from "./store";
import { validateV2Capture } from "./v2-contract";
import { ownerPreviewEnabled } from "@/lib/media/owner-preview/contract";
import { validateDraftOriginalLink } from "./commit";
import type { DraftContent, ObservationDraft } from "./types";

function current(owner: ActiveNamespace, token: ContextToken) {
  ensureCurrent(owner, token);
  if (owner.auth_kind !== "permanent") throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
}

export async function createV2CaptureDraft(
  owner: ActiveNamespace,
  token: ContextToken,
  draftId: string,
  observationId: string,
  supplied: DraftContent,
) {
  current(owner, token);
  if (
    !z.uuid().safeParse(draftId).success ||
    !z.uuid().safeParse(observationId).success ||
    draftId === observationId
  )
    throw new OriginalVaultError("INVALID_INPUT");
  const content = parseDraftContent(supplied);
  if (!content.survey_id) throw new OriginalVaultError("INVALID_INPUT");
  return withDraftStore(owner, "rw", async (db, namespace) => {
    current(namespace, token);
    const existing = await readDraftRecord(db, namespace, draftId);
    if (existing) {
      if (
        existing.v2_capture?.observation_local_id !== observationId ||
        JSON.stringify(existing.creation_input) !== JSON.stringify(content)
      )
        throw new DraftConflictError("OPERATION_REUSE");
      return existing;
    }
    if (
      (await db.observation_drafts.toArray()).some(
        (row) =>
          sameNamespace(row, namespace) && row.v2_capture?.observation_local_id === observationId,
      )
    )
      throw new DraftConflictError("OPERATION_REUSE");
    const now = Date.now();
    const row: ObservationDraft = {
      ...namespace,
      ...content,
      id: namespacedRecordId(namespace, draftId),
      draft_id: draftId,
      creation_input: content,
      state: "editing",
      revision: 0,
      created_at: now,
      updated_at: now,
      v2_capture: {
        version: 1,
        observation_local_id: observationId,
        commit: null,
        ...(ownerPreviewEnabled() ? { media_custody: "owner_preview" as const } : {}),
      },
    };
    await db.observation_drafts.add(row);
    current(namespace, token);
    return row;
  });
}

/** Atomic form snapshot + frozen ordered links, in the same existing LF database.
 * No Queue insertion, LF-C ID allocation, dispatch or R3 operation is permitted. */
export async function commitV2Capture(
  owner: ActiveNamespace,
  token: ContextToken,
  input: {
    draft_id: string;
    expected_revision: number;
    operation_id: string;
    link_operation_ids: string[];
    content: DraftContent;
  },
) {
  current(owner, token);
  if (
    !z.uuid().safeParse(input.operation_id).success ||
    !z.uuid().safeParse(input.draft_id).success ||
    !Number.isSafeInteger(input.expected_revision) ||
    input.expected_revision < 0
  )
    throw new OriginalVaultError("INVALID_INPUT");
  const content = parseDraftContent(input.content);
  const parsed = createObservationSchema.safeParse({
    ...content.form_values,
    survey_id: content.survey_id,
  });
  if (!parsed.success) throw new OriginalVaultError("INVALID_INPUT");
  return withDraftStore(owner, "rw", async (db, namespace) => {
    current(namespace, token);
    const row = await readDraftRecord(db, namespace, input.draft_id);
    if (
      !row?.v2_capture ||
      !["editing", "local_saved"].includes(row.state) ||
      row.survey_id !== content.survey_id ||
      row.session_id !== content.session_id
    )
      throw new DraftConflictError("STATE");
    const links = await readDraftLinks(db, namespace, row.draft_id);
    for (const link of links) validateDraftOriginalLink(link, namespace, row);
    validateV2Capture(row, links);
    const selected = links
      .filter((l) => l.detached_at === null)
      .sort((a, b) => a.display_order - b.display_order);
    if (
      JSON.stringify(input.link_operation_ids) !==
      JSON.stringify(selected.map((l) => l.link_operation_id))
    )
      throw new DraftConflictError("OPERATION_REUSE");
    for (const link of selected) {
      if (link.local_original_id === row.v2_capture.observation_local_id)
        throw new DraftConflictError("OPERATION_REUSE");
      const original = await requireDraftOriginal(db, namespace, link.local_original_id);
      if (original.verification_state !== "verified") throw new OriginalVaultError("VERIFY_FAILED");
    }
    if (row.v2_capture.commit) {
      if (
        row.v2_capture.commit.operation_id !== input.operation_id ||
        JSON.stringify(row.form_values) !== JSON.stringify(content.form_values)
      )
        throw new DraftConflictError("OPERATION_REUSE");
      return row;
    }
    if (row.revision !== input.expected_revision) throw new DraftConflictError("REVISION");
    const now = Date.now();
    const next: ObservationDraft = {
      ...row,
      ...content,
      state: "local_saved",
      revision: row.revision + 1,
      updated_at: now,
      v2_capture: {
        ...row.v2_capture,
        commit: {
          operation_id: input.operation_id,
          committed_at: now,
          runtime_id: installationRuntime.runtimeSessionId,
          generation: token.generation,
          link_operation_ids: input.link_operation_ids,
          payload: parsed.data,
        },
      },
    };
    validateV2Capture(next, links);
    await db.observation_drafts.put(next);
    current(namespace, token);
    return next;
  });
}
