"use client";

import { validateDiscardTerminals } from "./discard-terminal";

import Dexie from "dexie";
import { assertCustodyWritable } from "@/lib/custody/protection";
import { z } from "zod";
import { normalizedObservationFieldsSchema } from "@/lib/field/schemas";
import { installationRuntime, sameBinding, type ContextToken } from "@/lib/installation/runtime";
import {
  ensureCurrent,
  OriginalVaultError,
  parseLocalOriginalId,
  withVault,
} from "@/lib/original-vault/vault";
import type { LocalOriginalId } from "@/lib/original-vault/types";
import {
  namespacedRecordId,
  namespaceColumns,
  namespaceRange,
  sameNamespace,
  type ActiveNamespace,
  type FieldQueueDb,
  type MediaPayload,
  type QueueItem,
} from "@/lib/queue/db";
import {
  DraftConflictError,
  parseDraftContent,
  readDraftLinks,
  readDraftRecord,
  requireDraftOriginal,
} from "./store";
import type {
  DraftCommit,
  DraftCommitInput,
  DraftMediaOperation,
  DraftOriginalLink,
  DraftQueueReceipt,
  ObservationDraft,
} from "./types";
import { validateV2Capture } from "./v2-contract";

const inputSchema = z
  .object({
    draft_id: z.uuid(),
    expected_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    link_operation_ids: z.array(z.uuid()).max(1001),
    payload: normalizedObservationFieldsSchema.extend({ survey_id: z.uuid() }).strict(),
  })
  .strict()
  .refine(
    ({ payload: p }) =>
      (p.count_basis === "not_counted") === (p.count_value === null) &&
      (p.presence !== "absent" || (p.count_value ?? 0) === 0),
  );
function input(value: DraftCommitInput): DraftCommitInput {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) throw new OriginalVaultError("INVALID_INPUT");
  return parsed.data;
}
function integrity(condition: unknown): asserts condition {
  if (!condition) throw new OriginalVaultError("INTEGRITY");
}
function equal(a: unknown, b: unknown): boolean {
  // Only schema-parsed or locally constructed, fixed-order metadata reach here.
  return JSON.stringify(a) === JSON.stringify(b);
}
async function originalRecord(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  localId: LocalOriginalId,
  allowPurged = false,
) {
  // IDs read from persistent associations are evidence, not trusted caller input.
  try {
    parseLocalOriginalId(localId);
  } catch {
    throw new OriginalVaultError("INTEGRITY");
  }
  const row = await requireDraftOriginal(db, owner, localId, allowPurged).catch((error) => {
    if (error instanceof OriginalVaultError && error.code === "INVALID_INPUT")
      throw new OriginalVaultError("INTEGRITY");
    throw error;
  });
  const binary = await db.original_blobs.get(row.id);
  // requireDraftOriginal has already verified the immutable terminal when
  // recovering metadata for an intentionally absent binary.
  if (!allowPurged || binary !== undefined) integrity(binary?.blob instanceof Blob);
  integrity(
    row.storage_state === "saved" && Number.isSafeInteger(row.size_bytes) && row.size_bytes > 0,
  );
  integrity(Number.isSafeInteger(row.received_at) && row.received_at >= 0);
  integrity(["capture_input", "file_picker"].includes(row.received_via));
  integrity(row.original_filename === null || typeof row.original_filename === "string");
  integrity(
    row.file_last_modified === null ||
      (Number.isSafeInteger(row.file_last_modified) &&
        row.file_last_modified >= 0 &&
        !Number.isNaN(new Date(row.file_last_modified).getTime())),
  );
  return row;
}
function validateDraft(row: ObservationDraft, owner: ActiveNamespace): void {
  integrity(sameBinding(row, owner) && z.uuid().safeParse(row.draft_id).success);
  integrity(row.id === namespacedRecordId(owner, row.draft_id));
  integrity(Number.isSafeInteger(row.revision) && row.revision >= 0);
  integrity(["editing", "committing", "queued", "local_saved"].includes(row.state));
  if (row.state === "local_saved") integrity(row.v2_capture?.commit);
  integrity(Number.isSafeInteger(row.created_at) && Number.isSafeInteger(row.updated_at));
  integrity(row.created_at >= 0 && row.updated_at >= 0);
  integrity(row.creation_input);
  try {
    parseDraftContent(row.creation_input);
    parseDraftContent({
      survey_id: row.survey_id,
      session_id: row.session_id,
      form_values: row.form_values,
    });
  } catch {
    throw new OriginalVaultError("INTEGRITY");
  }
}
export function validateDraftOriginalLink(
  link: DraftOriginalLink,
  owner: ActiveNamespace,
  row: ObservationDraft,
): void {
  integrity(sameBinding(link, owner) && z.uuid().safeParse(link.link_operation_id).success);
  integrity(link.id === namespacedRecordId(owner, link.link_operation_id));
  integrity(link.draft_id === row.draft_id && link.draft_key === row.id);
  integrity(link.original_key === namespacedRecordId(owner, link.local_original_id));
  integrity(Number.isSafeInteger(link.display_order) && link.display_order >= 0);
  integrity(link.provenance === "user_selection" && Number.isSafeInteger(link.selected_at));
  if (link.detached_at === null) {
    integrity(link.detach_operation_id === null && link.detach_key === undefined);
    integrity(link.active_original_key === link.original_key);
    integrity(link.active_order_key === `${row.id}:${link.display_order}`);
  } else {
    integrity(
      Number.isSafeInteger(link.detached_at) &&
        z.uuid().safeParse(link.detach_operation_id).success,
    );
    integrity(link.detach_key === namespacedRecordId(owner, link.detach_operation_id!));
    integrity(link.active_original_key === undefined && link.active_order_key === undefined);
  }
}
async function selections(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  row: ObservationDraft,
  allowPurged = false,
) {
  const links = await readDraftLinks(db, owner, row.draft_id);
  const selected: Omit<DraftMediaOperation, "media_client_sync_id">[] = [];
  for (const link of links) {
    validateDraftOriginalLink(link, owner, row);
    const original = await originalRecord(db, owner, link.local_original_id, allowPurged);
    if (link.detached_at !== null) continue;
    integrity(link.display_order <= 1000);
    const payload: MediaPayload = {
      mime_type: original.mime_type,
      size_bytes: original.size_bytes,
      original_filename: original.original_filename,
      device_file_time:
        original.file_last_modified === null
          ? null
          : new Date(original.file_last_modified).toISOString(),
      display_order: link.display_order,
      media_role: "original",
      evidence_kind: null,
      source_local_id: null,
      captured_at: null,
      captured_at_source: null,
    };
    selected.push({
      link_operation_id: link.link_operation_id,
      local_original_id: original.local_id,
      original_key: original.id,
      payload,
    });
  }
  selected.sort((a, b) => a.payload.display_order - b.payload.display_order);
  integrity(new Set(selected.map((m) => m.local_original_id)).size === selected.length);
  integrity(new Set(selected.map((m) => m.payload.display_order)).size === selected.length);
  return { links, selected };
}

async function access<T>(
  namespace: ActiveNamespace,
  token: ContextToken | null,
  mode: "r" | "rw",
  operation: (db: FieldQueueDb, owner: ActiveNamespace) => Promise<T>,
): Promise<T> {
  if (!token) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  ensureCurrent(namespace, token);
  return withVault(namespace, mode === "r" ? "READ_FAILED" : "SAVE_FAILED", (db, owner) =>
    db.transaction(
      mode,
      [
        db.observation_drafts,
        db.draft_original_links,
        db.local_photo_state,
        db.local_originals,
        db.original_blobs,
        db.original_cleanups,
        db.draft_commits,
        db.queue_items,
        db.custody_journals,
        db.custody_switch_seals,
        db.captured_sync,
        db.observation_discards,
        db.media_blobs,
        db.tus_resume,
      ],
      async (tx) => {
        ensureCurrent(owner, token);
        const unregister = installationRuntime.registerLocalAbort(token, () => tx.abort());
        try {
          if (mode === "rw") await assertCustodyWritable(db, owner);
          const value = await operation(db, owner);
          ensureCurrent(owner, token);
          return value;
        } finally {
          unregister();
        }
      },
    ),
  );
}
function operationKeys(owner: ActiveNamespace, record: DraftCommit): string[] {
  return [
    record.observation_client_sync_id,
    ...record.media.map((m) => m.media_client_sync_id),
  ].map((id) => namespacedRecordId(owner, id));
}
function receipt(record: DraftCommit): DraftQueueReceipt {
  return {
    draft_id: record.draft_id,
    observation_client_sync_id: record.observation_client_sync_id,
    media_client_sync_ids: record.media.map((m) => m.media_client_sync_id),
    state: "queued",
    dispatch: "held",
  };
}
async function validateCommit(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  row: ObservationDraft,
  record: DraftCommit | undefined,
  selected: Awaited<ReturnType<typeof selections>>["selected"],
  custody?: { isolatedQueueIds: ReadonlySet<string>; allowSynced: boolean },
) {
  if (row.v2_capture) {
    integrity(!record);
    return;
  }
  if (row.state === "editing") {
    integrity(!record);
    return;
  }
  integrity(record && sameBinding(record, owner));
  integrity(record.id === row.id && record.draft_id === row.draft_id);
  let canonical: DraftCommitInput;
  try {
    canonical = input(record.input);
  } catch {
    throw new OriginalVaultError("INTEGRITY");
  }
  integrity(equal(canonical, record.input));
  integrity(canonical.draft_id === row.draft_id && canonical.expected_revision === row.revision);
  integrity(canonical.payload.survey_id === row.survey_id);
  integrity(
    equal(
      record.draft_content,
      parseDraftContent({
        survey_id: row.survey_id,
        session_id: row.session_id,
        form_values: row.form_values,
      }),
    ),
  );
  integrity(
    equal(
      canonical.link_operation_ids,
      selected.map((m) => m.link_operation_id),
    ),
  );
  integrity(
    equal(
      record.media.map((m) => ({
        link_operation_id: m.link_operation_id,
        local_original_id: m.local_original_id,
        original_key: m.original_key,
        payload: m.payload,
      })),
      selected,
    ),
  );
  const ids = [
    record.observation_client_sync_id,
    ...record.media.map((m) => m.media_client_sync_id),
  ];
  integrity(ids.every((id) => z.uuid().safeParse(id).success));
  integrity(new Set(ids).size === ids.length && !ids.includes(row.draft_id));
  integrity(!ids.some((id) => selected.some((m) => m.local_original_id === id)));
  integrity(equal(record.operation_keys, operationKeys(owner, record)));
  integrity(Number.isSafeInteger(record.prepared_at));
  integrity(
    (row.state === "committing" && record.phase === "prepared" && record.committed_at === null) ||
      (row.state === "queued" &&
        record.phase === "committed" &&
        Number.isSafeInteger(record.committed_at)),
  );
  const rows = await db.queue_items.bulkGet(record.operation_keys);
  if (record.phase === "prepared") {
    integrity(rows.every((item) => !item));
    return;
  }
  for (const [i, item] of rows.entries()) {
    integrity(item && sameNamespace(item, owner));
    integrity(item.id === record.operation_keys[i] && item.local_id === ids[i]);
    integrity(item.kind === (i === 0 ? "observation" : "media"));
    integrity(item.parent_local_id === (i === 0 ? null : record.observation_client_sync_id));
    integrity(item.survey_id === canonical.payload.survey_id);
    if (custody?.isolatedQueueIds.has(item.id)) {
      integrity(["exported", "quarantined"].includes(item.disposition));
      integrity(item.state !== "synced" && item.state !== "syncing");
    } else if (custody?.allowSynced && item.disposition === "active" && item.state === "synced") {
      integrity(typeof item.server_id === "string" && item.server_id.length > 0);
      if (i > 0) integrity(item.observation_server_id === rows[0]?.server_id);
    } else {
      integrity(item.disposition === "draft_held" && item.state === "pending");
      integrity(item.server_id === null && item.observation_server_id === null);
    }
    integrity(equal(item.payload, i === 0 ? canonical.payload : record.media[i - 1].payload));
  }
}

/** Persist all IDs and freeze the confirmed revision BEFORE any Queue insertion. */
export async function prepareDraftCommit(
  namespace: ActiveNamespace,
  token: ContextToken | null,
  supplied: DraftCommitInput,
): Promise<DraftCommit> {
  const value = input(supplied);
  return access(namespace, token, "rw", async (db, owner) => {
    const row = await readDraftRecord(db, owner, value.draft_id);
    if (!row) throw new OriginalVaultError("INVALID_INPUT");
    validateDraft(row, owner);
    const { selected } = await selections(db, owner, row);
    if (row.v2_capture) throw new DraftConflictError("STATE");
    const existing = await db.draft_commits.get(row.id);
    await validateCommit(db, owner, row, existing, selected);
    if (existing) {
      if (!equal(existing.input, value)) throw new DraftConflictError("OPERATION_REUSE");
      return existing;
    }
    if (row.revision !== value.expected_revision) throw new DraftConflictError("REVISION");
    if (
      !equal(
        value.link_operation_ids,
        selected.map((m) => m.link_operation_id),
      )
    )
      throw new DraftConflictError("OPERATION_REUSE");
    if (row.survey_id !== value.payload.survey_id) throw new OriginalVaultError("INVALID_INPUT");
    const record: DraftCommit = {
      ...owner,
      id: row.id,
      draft_id: row.draft_id,
      phase: "prepared",
      input: value,
      draft_content: parseDraftContent({
        survey_id: row.survey_id,
        session_id: row.session_id,
        form_values: row.form_values,
      }),
      observation_client_sync_id: crypto.randomUUID(),
      media: selected.map((selection) => ({
        ...selection,
        media_client_sync_id: crypto.randomUUID(),
      })),
      operation_keys: [],
      prepared_at: Date.now(),
      committed_at: null,
    };
    record.operation_keys = operationKeys(owner, record);
    const reserved = [row.draft_id, ...selected.map((m) => m.local_original_id)];
    const ids = [
      record.observation_client_sync_id,
      ...record.media.map((m) => m.media_client_sync_id),
    ];
    integrity(new Set(ids).size === ids.length && !ids.some((id) => reserved.includes(id)));
    integrity((await db.queue_items.bulkGet(record.operation_keys)).every((item) => !item));
    await db.draft_commits.add(record);
    await db.observation_drafts.put({ ...row, state: "committing", updated_at: Date.now() });
    return record;
  });
}

/** Atomic LOCAL Queue acceptance only. No legacy enqueue, Blob copy or dispatch. */
export async function commitDraftToQueue(
  namespace: ActiveNamespace,
  token: ContextToken | null,
  supplied: DraftCommitInput,
): Promise<DraftQueueReceipt> {
  const value = input(supplied);
  return access(namespace, token, "rw", async (db, owner) => {
    const row = await readDraftRecord(db, owner, value.draft_id);
    if (!row) throw new OriginalVaultError("INVALID_INPUT");
    validateDraft(row, owner);
    const { selected } = await selections(db, owner, row);
    if (row.v2_capture) throw new DraftConflictError("STATE");
    const record = await db.draft_commits.get(row.id);
    await validateCommit(db, owner, row, record, selected);
    if (!record) throw new DraftConflictError("STATE");
    if (!equal(record.input, value)) throw new DraftConflictError("OPERATION_REUSE");
    if (record.phase === "committed") return receipt(record);
    const now = Date.now();
    const payloads = [record.input.payload, ...record.media.map((m) => m.payload)];
    const rows: QueueItem[] = payloads.map((payload, i) => ({
      ...namespaceColumns(owner),
      id: record.operation_keys[i],
      local_id:
        i === 0 ? record.observation_client_sync_id : record.media[i - 1].media_client_sync_id,
      kind: i === 0 ? "observation" : "media",
      parent_local_id: i === 0 ? null : record.observation_client_sync_id,
      survey_id: record.input.payload.survey_id,
      server_id: null,
      observation_server_id: null,
      state: "pending",
      disposition: "draft_held",
      attempts: 0,
      next_attempt_at: now,
      last_error_category: null,
      last_error_message: null,
      label: i === 0 ? "観察" : "写真",
      payload,
      created_at: now,
      updated_at: now,
    }));
    await db.queue_items.bulkAdd(rows);
    await db.draft_commits.put({ ...record, phase: "committed", committed_at: now });
    await db.observation_drafts.put({ ...row, state: "queued", updated_at: now });
    return receipt(record);
  });
}

/** One binding-checked snapshot. Metadata only; no automatic adoption, writes or server calls. */
export async function recoverLocalDrafts(namespace: ActiveNamespace) {
  return access(namespace, installationRuntime.captureLocal(namespace), "r", (db, owner) =>
    readDraftRecoverySnapshot(db, owner),
  );
}

/** Targeted cleanup must not make an unrelated broken draft block every item.
 * Reuse the same record validators; callers still inspect cross-record references. */
export async function readDiscardCandidate(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  draftId: string,
) {
  await validateDiscardTerminals(db, owner);
  const row = await db.observation_drafts.get(namespacedRecordId(owner, draftId));
  integrity(row);
  validateDraft(row, owner);
  const { links, selected } = await selections(db, owner, row);
  validateV2Capture(row, links);
  const commit = await db.draft_commits.get(row.id);
  await validateCommit(db, owner, row, commit, selected);
  return { draft: row, links, commit: commit ?? null };
}

/** Internal only: requires a coordinated, binding-checked transaction. */
export async function readDraftRecoverySnapshot(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  custody?: { isolatedQueueIds: ReadonlySet<string>; allowSynced: boolean },
) {
  await validateDiscardTerminals(db, owner);
  const drafts = await db.observation_drafts
    .where("[installation_id+auth_context_id+participant_id+created_at]")
    .between(
      namespaceRange(owner, Dexie.minKey as unknown as IDBValidKey),
      namespaceRange(owner, Dexie.maxKey as unknown as IDBValidKey),
      true,
      true,
    )
    .toArray();
  for (const row of await db.observation_drafts.toArray()) {
    if (sameNamespace(row, owner)) integrity(drafts.some((draft) => draft.id === row.id));
  }
  const recovered = [];
  const seenLinks = new Set<string>();
  const seenOriginals = new Set<string>();
  for (const row of drafts) {
    validateDraft(row, owner);
    const { links, selected } = await selections(db, owner, row, true);
    validateV2Capture(row, links);
    for (const link of links) {
      seenLinks.add(link.id);
      if (link.detached_at === null) seenOriginals.add(link.original_key);
    }
    const commit = await db.draft_commits.get(row.id);
    await validateCommit(db, owner, row, commit, selected, custody);
    recovered.push({ draft: row, links, commit: commit ?? null });
  }
  // Full-table checks are internal to this installation. Only this namespace
  // can be returned; orphaned sidecars must not silently disappear from recovery.
  for (const link of await db.draft_original_links.toArray()) {
    if (sameNamespace(link, owner)) integrity(sameBinding(link, owner) && seenLinks.has(link.id));
  }
  for (const record of await db.draft_commits.toArray()) {
    if (sameNamespace(record, owner))
      integrity(sameBinding(record, owner) && drafts.some((row) => row.id === record.id));
  }
  const originals = await db.local_originals
    .where("[installation_id+auth_context_id+participant_id+received_at]")
    .between(
      namespaceRange(owner, Dexie.minKey as unknown as IDBValidKey),
      namespaceRange(owner, Dexie.maxKey as unknown as IDBValidKey),
      true,
      true,
    )
    .toArray();
  const unlinked = [];
  for (const original of await db.local_originals.toArray()) {
    if (sameNamespace(original, owner)) integrity(originals.some((row) => row.id === original.id));
  }
  // Keys only: find orphaned binaries without returning foreign bytes/metadata.
  const prefix = namespacedRecordId(owner, "");
  for (const key of await db.original_blobs.toCollection().primaryKeys()) {
    if (key.startsWith(prefix)) integrity(originals.some((row) => row.id === key));
  }
  for (const original of originals) {
    await originalRecord(db, owner, original.local_id, true);
    if (seenOriginals.has(original.id)) continue;
    const photo = await db.local_photo_state.get(original.id);
    integrity(
      !photo ||
        (sameBinding(photo, owner) &&
          photo.local_original_id === original.local_id &&
          ["unreviewed", "photo_only"].includes(photo.intent) &&
          Number.isSafeInteger(photo.revision) &&
          photo.revision >= 0),
    );
    if (photo?.preview_attachment) continue;
    unlinked.push({
      original,
      intent: photo?.intent ?? "unreviewed",
      revision: photo?.revision ?? 0,
    });
  }
  for (const photo of await db.local_photo_state.toArray()) {
    if (sameNamespace(photo, owner)) {
      integrity(
        sameBinding(photo, owner) &&
          photo.id === namespacedRecordId(owner, photo.local_original_id),
      );
      integrity(
        ["unreviewed", "photo_only"].includes(photo.intent) &&
          Number.isSafeInteger(photo.revision) &&
          photo.revision >= 0 &&
          Number.isSafeInteger(photo.updated_at),
      );
      await originalRecord(db, owner, photo.local_original_id, true);
    }
  }
  return { drafts: recovered, unlinked };
}
