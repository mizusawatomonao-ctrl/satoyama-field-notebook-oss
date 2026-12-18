"use client";

import { readCleanup } from "@/lib/original-vault/cleanup-terminal";

import Dexie from "dexie";
import { assertCustodyWritable } from "@/lib/custody/protection";
import { z } from "zod";
import { installationRuntime, sameBinding, type ContextToken } from "@/lib/installation/runtime";
import {
  ensureCurrent,
  ownsOriginal,
  parseLocalOriginalId,
  OriginalVaultError,
  withVault,
} from "@/lib/original-vault/vault";
import type { LocalOriginal, LocalOriginalId } from "@/lib/original-vault/types";
import {
  namespacedRecordId,
  namespaceRange,
  sameNamespace,
  type ActiveNamespace,
  type FieldQueueDb,
} from "@/lib/queue/db";
import type { DraftContent, DraftOriginalLink, LocalPhotoState, ObservationDraft } from "./types";

export class DraftConflictError extends OriginalVaultError {
  constructor(
    readonly reason:
      "REVISION" | "ORIGINAL_LINKED" | "ORDER" | "OPERATION_REUSE" | "PHOTO_LINKED" | "STATE",
  ) {
    super("CONFLICT");
  }
}

// Drafts hold raw form values, including empty/undecided dates and species.
const text = z.string().max(4000).nullable().optional();
const contentSchema = z
  .object({
    survey_id: z.uuid().nullable(),
    session_id: z.uuid().nullable(),
    form_values: z
      .object({
        location_id: text,
        observed_at: text,
        observed_at_source: text,
        current_vernacular_name: text,
        current_scientific_name: text,
        taxonomic_group: text,
        presence: text,
        count_value: text,
        count_basis: text,
        abundance_text: text,
        identification_status: text,
        location_visibility: text,
        notes: text,
      })
      .strict(),
  })
  .strict();

export function createDraftId(): string {
  return crypto.randomUUID();
}
export function createLinkOperationId(): string {
  return crypto.randomUUID();
}

function uuid(id: string): void {
  if (!z.uuid().safeParse(id).success) throw new OriginalVaultError("INVALID_INPUT");
}
function revision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new OriginalVaultError("INVALID_INPUT");
}
export function parseDraftContent(value: DraftContent): DraftContent {
  const parsed = contentSchema.safeParse(value);
  if (!parsed.success) throw new OriginalVaultError("INVALID_INPUT");
  return parsed.data;
}
const content = parseDraftContent;
function equalContent(a: DraftContent, b: DraftContent): boolean {
  // The schema produces a fixed key order, independent of caller serialization.
  const shape = (v: DraftContent) =>
    content({ survey_id: v.survey_id, session_id: v.session_id, form_values: v.form_values });
  return JSON.stringify(shape(a)) === JSON.stringify(shape(b));
}
function owned<T extends ActiveNamespace>(row: T, owner: ActiveNamespace): T {
  if (!sameBinding(row, owner)) throw new OriginalVaultError("INTEGRITY");
  return row;
}

export async function withDraftStore<T>(
  namespace: ActiveNamespace,
  mode: "r" | "rw",
  operation: (db: FieldQueueDb, owner: ActiveNamespace, token: ContextToken) => Promise<T>,
): Promise<T> {
  return withVault(namespace, mode === "r" ? "READ_FAILED" : "SAVE_FAILED", (db, owner, token) =>
    db.transaction(
      mode,
      [
        db.observation_drafts,
        db.draft_original_links,
        db.local_photo_state,
        db.local_originals,
        db.original_blobs,
        db.original_cleanups,
        db.captured_sync,
        db.custody_journals,
        db.custody_switch_seals,
      ],
      async (tx) => {
        ensureCurrent(owner, token);
        const unregister = installationRuntime.registerLocalAbort(token, () => tx.abort());
        try {
          if (mode === "rw") await assertCustodyWritable(db, owner);
          const result = await operation(db, owner, token);
          ensureCurrent(owner, token);
          return result;
        } finally {
          unregister();
        }
      },
    ),
  );
}
const access = withDraftStore;

export async function readDraftRecord(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  draftId: string,
): Promise<ObservationDraft | null> {
  const row = await db.observation_drafts.get(namespacedRecordId(owner, draftId));
  return row ? owned(row, owner) : null;
}
const draft = readDraftRecord;
async function requireDraft(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  draftId: string,
): Promise<ObservationDraft> {
  const row = await draft(db, owner, draftId);
  if (!row) throw new OriginalVaultError("INVALID_INPUT");
  return row;
}
export async function requireDraftOriginal(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  localId: LocalOriginalId,
  allowPurged = false,
): Promise<LocalOriginal> {
  const id = namespacedRecordId(owner, localId);
  const row = await db.local_originals.get(id);
  const binary = await db.original_blobs.get(id);
  if (!row && !binary) throw new OriginalVaultError("INVALID_INPUT");
  if (
    allowPurged &&
    row &&
    ownsOriginal(row, owner) &&
    (await readCleanup(db, owner, row, binary))?.phase === "purged"
  )
    return row;
  if (
    !row ||
    !binary ||
    row.local_id !== localId ||
    !ownsOriginal(row, owner) ||
    !sameNamespace(binary, owner) ||
    binary.local_id !== localId ||
    binary.blob.size !== row.size_bytes ||
    binary.blob.type !== row.mime_type
  ) {
    throw new OriginalVaultError("INTEGRITY");
  }
  // Existing original state remains untouched. A sidecar is an additional full
  // binding assertion, never authority to reassign/adopt an original.
  const photo = await db.local_photo_state.get(id);
  if (photo) owned(photo, owner);
  return row;
}
const requireOriginal = requireDraftOriginal;
export async function readDraftLinks(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  draftId: string,
): Promise<DraftOriginalLink[]> {
  const rows = await db.draft_original_links
    .where("draft_key")
    .equals(namespacedRecordId(owner, draftId))
    .toArray();
  return rows.map((row) => owned(row, owner));
}
const links = readDraftLinks;
function requireEditing(row: ObservationDraft): void {
  if (row.state !== "editing" || row.v2_capture?.commit) throw new DraftConflictError("STATE");
}
async function bump(db: FieldQueueDb, row: ObservationDraft): Promise<void> {
  await db.observation_drafts.put({ ...row, revision: row.revision + 1, updated_at: Date.now() });
}

export async function createDraft(
  namespace: ActiveNamespace,
  draftId: string,
  supplied: DraftContent,
) {
  uuid(draftId);
  const value = content(supplied);
  return access(namespace, "rw", async (db, owner) => {
    const existing = await draft(db, owner, draftId);
    if (existing) {
      // Pre-fix rows cannot prove their initial input after edits. Never infer
      // a creation receipt from current values or rewrite a successful draft.
      if (!existing.creation_input) throw new OriginalVaultError("INTEGRITY");
      if (!equalContent(existing.creation_input, value))
        throw new DraftConflictError("OPERATION_REUSE");
      return { draft: existing, created: false };
    }
    const now = Date.now();
    const row: ObservationDraft = {
      ...owner,
      ...value,
      id: namespacedRecordId(owner, draftId),
      draft_id: draftId,
      creation_input: { ...value, form_values: { ...value.form_values } },
      state: "editing",
      revision: 0,
      created_at: now,
      updated_at: now,
    };
    await db.observation_drafts.add(row);
    return { draft: row, created: true };
  });
}

export async function getDraft(namespace: ActiveNamespace, draftId: string) {
  uuid(draftId);
  return access(namespace, "r", (db, owner) => draft(db, owner, draftId));
}

export async function listDrafts(namespace: ActiveNamespace): Promise<ObservationDraft[]> {
  return access(namespace, "r", async (db, owner) => {
    const rows = await db.observation_drafts
      .where("[installation_id+auth_context_id+participant_id+created_at]")
      .between(
        namespaceRange(owner, Dexie.minKey as unknown as IDBValidKey),
        namespaceRange(owner, Dexie.maxKey as unknown as IDBValidKey),
        true,
        true,
      )
      .toArray();
    return rows.map((row) => owned(row, owner));
  });
}

export async function updateDraft(
  namespace: ActiveNamespace,
  draftId: string,
  expectedRevision: number,
  supplied: DraftContent,
) {
  uuid(draftId);
  revision(expectedRevision);
  const value = content(supplied);
  return access(namespace, "rw", async (db, owner) => {
    const row = await requireDraft(db, owner, draftId);
    requireEditing(row);
    if (row.revision !== expectedRevision) throw new DraftConflictError("REVISION");
    if (equalContent(row, value)) return row;
    const next: ObservationDraft = {
      ...row,
      ...value,
      revision: row.revision + 1,
      updated_at: Date.now(),
    };
    await db.observation_drafts.put(next);
    return next;
  });
}

export interface AttachOriginalInput {
  link_operation_id: string;
  draft_id: string;
  local_original_id: LocalOriginalId;
  display_order: number;
  provenance: "user_selection";
  expected_revision: number;
}

/** One transaction serializes competing tabs, including draft revision/order. */
export async function attachOriginal(namespace: ActiveNamespace, supplied: AttachOriginalInput) {
  const input = Object.freeze({ ...supplied });
  uuid(input.link_operation_id);
  uuid(input.draft_id);
  parseLocalOriginalId(input.local_original_id);
  revision(input.expected_revision);
  revision(input.display_order);
  if (input.provenance !== "user_selection") throw new OriginalVaultError("INVALID_INPUT");
  return access(namespace, "rw", async (db, owner) => {
    const row = await requireDraft(db, owner, input.draft_id);
    await requireOriginal(db, owner, input.local_original_id);
    const id = namespacedRecordId(owner, input.link_operation_id);
    const existing = await db.draft_original_links.get(id);
    if (existing) {
      owned(existing, owner);
      if (
        existing.draft_id !== input.draft_id ||
        existing.local_original_id !== input.local_original_id ||
        existing.display_order !== input.display_order ||
        existing.provenance !== input.provenance
      ) {
        throw new DraftConflictError("OPERATION_REUSE");
      }
      // A late attach retry must never resurrect a detached event.
      return { link: existing, created: false };
    }
    requireEditing(row);
    const originalKey = namespacedRecordId(owner, input.local_original_id);
    if ((await db.local_photo_state.get(originalKey))?.preview_attachment)
      throw new DraftConflictError("ORIGINAL_LINKED");
    const active = await db.draft_original_links
      .where("active_original_key")
      .equals(originalKey)
      .first();
    if (active) {
      owned(active, owner);
      throw new DraftConflictError("ORIGINAL_LINKED");
    }
    if (row.revision !== input.expected_revision) throw new DraftConflictError("REVISION");
    const orderKey = `${row.id}:${input.display_order}`;
    const occupied = await db.draft_original_links
      .where("active_order_key")
      .equals(orderKey)
      .first();
    if (occupied) {
      owned(occupied, owner);
      throw new DraftConflictError("ORDER");
    }
    const link: DraftOriginalLink = {
      ...owner,
      id,
      link_operation_id: input.link_operation_id,
      draft_id: input.draft_id,
      local_original_id: input.local_original_id,
      draft_key: row.id,
      original_key: originalKey,
      display_order: input.display_order,
      provenance: input.provenance,
      selected_at: Date.now(),
      detached_at: null,
      detach_operation_id: null,
      active_original_key: originalKey,
      active_order_key: orderKey,
    };
    await db.draft_original_links.add(link);
    await bump(db, row);
    return { link, created: true };
  });
}

export async function detachOriginal(
  namespace: ActiveNamespace,
  linkOperationId: string,
  detachOperationId: string,
  expectedRevision: number,
) {
  uuid(linkOperationId);
  uuid(detachOperationId);
  revision(expectedRevision);
  return access(namespace, "rw", async (db, owner) => {
    const link = await db.draft_original_links.get(namespacedRecordId(owner, linkOperationId));
    if (!link) throw new OriginalVaultError("INVALID_INPUT");
    owned(link, owner);
    const row = await requireDraft(db, owner, link.draft_id);
    await requireOriginal(db, owner, link.local_original_id);
    if (link.detach_operation_id === detachOperationId) return { link, changed: false };
    requireEditing(row);
    if (link.detached_at !== null) throw new DraftConflictError("OPERATION_REUSE");
    const detachKey = namespacedRecordId(owner, detachOperationId);
    if (await db.draft_original_links.where("detach_key").equals(detachKey).first()) {
      throw new DraftConflictError("OPERATION_REUSE");
    }
    if (row.revision !== expectedRevision) throw new DraftConflictError("REVISION");
    const next: DraftOriginalLink = {
      ...link,
      detached_at: Date.now(),
      detach_operation_id: detachOperationId,
      detach_key: detachKey,
    };
    delete next.active_original_key;
    delete next.active_order_key;
    await db.draft_original_links.put(next);
    await bump(db, row);
    return { link: next, changed: true };
  });
}

/** History can be inspected separately; the default contains only active selections. */
export async function listDraftOriginals(
  namespace: ActiveNamespace,
  draftId: string,
  includeDetached = false,
) {
  uuid(draftId);
  return access(namespace, "r", async (db, owner) => {
    const row = await draft(db, owner, draftId);
    if (!row) return [];
    const rows = await links(db, owner, draftId);
    for (const link of rows) await requireOriginal(db, owner, link.local_original_id, true);
    return rows
      .filter((link) => includeDetached || link.detached_at === null)
      .sort((a, b) => a.display_order - b.display_order || a.selected_at - b.selected_at);
  });
}

export async function listUnlinkedOriginals(namespace: ActiveNamespace): Promise<LocalOriginal[]> {
  return access(namespace, "r", async (db, owner) => {
    const originals = await db.local_originals
      .where("[installation_id+auth_context_id+participant_id+received_at]")
      .between(
        namespaceRange(owner, Dexie.minKey as unknown as IDBValidKey),
        namespaceRange(owner, Dexie.maxKey as unknown as IDBValidKey),
        true,
        true,
      )
      .toArray();
    const result: LocalOriginal[] = [];
    for (const original of originals) {
      await requireOriginal(db, owner, original.local_id, true);
      const active = await db.draft_original_links
        .where("active_original_key")
        .equals(original.id)
        .first();
      if (active) {
        owned(active, owner);
        await requireDraft(db, owner, active.draft_id);
      } else result.push(original);
    }
    return result;
  });
}

export async function getPhotoState(namespace: ActiveNamespace, localId: LocalOriginalId) {
  parseLocalOriginalId(localId);
  return access(namespace, "r", async (db, owner) => {
    const original = await requireOriginal(db, owner, localId);
    const state = await db.local_photo_state.get(original.id);
    if (state) owned(state, owner);
    const active = await db.draft_original_links
      .where("active_original_key")
      .equals(original.id)
      .first();
    if (active) {
      owned(active, owner);
      await requireDraft(db, owner, active.draft_id);
    }
    return {
      intent: state?.intent ?? "unreviewed",
      revision: state?.revision ?? 0,
      selection: active ? ("selected_for_draft" as const) : ("unlinked" as const),
      export_attempts: state?.export_attempts ?? [],
    };
  });
}

/** Persist the attachment before network I/O; the Vault receipt remains immutable. */
export function savePreviewAttachment(
  namespace: ActiveNamespace,
  localId: LocalOriginalId,
  next: import("./types").PreviewAttachment,
) {
  return access(namespace, "rw", async (db, owner) => {
    const original = await requireOriginal(db, owner, localId);
    if (await db.draft_original_links.where("active_original_key").equals(original.id).first())
      throw new DraftConflictError("ORIGINAL_LINKED");
    const photo = await db.local_photo_state.get(original.id);
    const old = photo?.preview_attachment;
    if (
      old &&
      (old.operationId !== next.operationId ||
        old.observationId !== next.observationId ||
        old.mediaId !== next.mediaId ||
        (old.intent && JSON.stringify(old.intent) !== JSON.stringify(next.intent)) ||
        (old.receipt && JSON.stringify(old.receipt) !== JSON.stringify(next.receipt)))
    )
      throw new DraftConflictError("OPERATION_REUSE");
    await db.local_photo_state.put({
      ...owner,
      intent: "unreviewed",
      ...photo,
      id: original.id,
      local_original_id: localId,
      revision: (photo?.revision ?? 0) + 1,
      updated_at: Date.now(),
      preview_attachment: next,
    });
    return next;
  });
}
export function listPreviewAttachments(namespace: ActiveNamespace, observationId: string) {
  return access(namespace, "r", async (db, owner) => {
    const rows = await db.local_photo_state
      .filter((p) => sameBinding(p, owner) && p.preview_attachment?.observationId === observationId)
      .toArray();
    return Promise.all(
      rows.map(async (p) => ({
        original: await requireOriginal(db, owner, p.local_original_id),
        attachment: p.preview_attachment!,
      })),
    );
  });
}

/** Organizing intent is independent of Gallery, purge, delivery and sharing. */
export async function setPhotoIntent(
  namespace: ActiveNamespace,
  localId: LocalOriginalId,
  intent: LocalPhotoState["intent"],
  expectedRevision: number,
) {
  parseLocalOriginalId(localId);
  revision(expectedRevision);
  if (!["unreviewed", "photo_only"].includes(intent)) throw new OriginalVaultError("INVALID_INPUT");
  return access(namespace, "rw", async (db, owner) => {
    const original = await requireOriginal(db, owner, localId);
    const active = await db.draft_original_links
      .where("active_original_key")
      .equals(original.id)
      .first();
    if (active) {
      owned(active, owner);
      throw new DraftConflictError("PHOTO_LINKED");
    }
    const existing = await db.local_photo_state.get(original.id);
    if (existing) owned(existing, owner);
    if ((existing?.revision ?? 0) !== expectedRevision) throw new DraftConflictError("REVISION");
    if ((existing?.intent ?? "unreviewed") === intent) return existing ?? null;
    const next: LocalPhotoState = {
      ...existing,
      ...owner,
      id: original.id,
      local_original_id: localId,
      intent,
      revision: expectedRevision + 1,
      updated_at: Date.now(),
    };
    await db.local_photo_state.put(next);
    return next;
  });
}

/** Photo-copy journal only: does not isolate, resolve custody, dispatch or delete. */
export async function journalPhotoExport(
  namespace: ActiveNamespace,
  localId: LocalOriginalId,
  operationId: string,
  event: "prepare" | "requested" | "failed" | "user_confirmed",
) {
  parseLocalOriginalId(localId);
  uuid(operationId);
  if (!["prepare", "requested", "failed", "user_confirmed"].includes(event))
    throw new OriginalVaultError("INVALID_INPUT");
  return access(namespace, "rw", async (db, owner) => {
    const original = await requireOriginal(db, owner, localId);
    const existing = await db.local_photo_state.get(original.id);
    if (existing) owned(existing, owner);
    const attempts = existing?.export_attempts ?? [];
    const previous = attempts.find((attempt) => attempt.operation_id === operationId);
    if (!previous && event !== "prepare") throw new DraftConflictError("STATE");
    if (previous && event === "prepare") return previous;
    const nextAttempt = previous
      ? { ...previous }
      : {
          operation_id: operationId,
          prepared_at: Date.now(),
          handoff: "pending" as const,
          user_confirmed_at: null,
        };
    if (event === "user_confirmed") {
      if (nextAttempt.handoff !== "requested") throw new DraftConflictError("STATE");
      nextAttempt.user_confirmed_at ??= Date.now();
    } else if (event === "requested" || event === "failed") {
      if (nextAttempt.handoff !== "pending" && nextAttempt.handoff !== event)
        throw new DraftConflictError("STATE");
      nextAttempt.handoff = event;
    }
    await db.local_photo_state.put({
      ...existing,
      ...owner,
      id: original.id,
      local_original_id: localId,
      intent: existing?.intent ?? "unreviewed",
      revision: (existing?.revision ?? 0) + 1,
      updated_at: Date.now(),
      export_attempts: previous
        ? attempts.map((attempt) => (attempt.operation_id === operationId ? nextAttempt : attempt))
        : [...attempts, nextAttempt],
    });
    return nextAttempt;
  });
}
