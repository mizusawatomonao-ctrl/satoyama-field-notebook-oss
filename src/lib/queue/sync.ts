"use client";

import type { Table } from "dexie";
import { assertBindingWritable } from "@/lib/custody/protection";

import {
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  queueItemsForNamespace,
  sameNamespace,
  type ActiveNamespace,
  type ErrorCategory,
  type FieldQueueDb,
  type MediaPayload,
  type ObservationPayload,
  type QueueItem,
} from "./db";
import { installationRuntime, sameBinding, type ContextToken } from "@/lib/installation/runtime";
import {
  categorize,
  isDue,
  markFailed,
  markRetryNow,
  markSynced,
  markSyncing,
  parentSatisfied,
} from "./state";
import {
  confirmImageDerivativeUpload,
  confirmMediaUpload,
  prepareImageDerivativeUpload,
  prepareMediaUpload,
  syncObservation,
  queueSurveyVersion,
} from "@/lib/field/sync-actions";
import { uploadDerivative, uploadOriginal } from "@/lib/media/upload";
import { validateMedia, uploadStrategyFor } from "@/lib/media/validate";
import {
  MediaSyncError,
  mediaDiagnostic,
  readMediaDiagnostic,
  formatMediaDiagnostic,
  type MediaSyncStage,
} from "@/lib/media/sync-diagnostics";
import { safeMediaValidationMessage } from "@/lib/media/validation-diagnostics";
import { V1_READ_ONLY_MESSAGE } from "@/lib/field/v1-read-only";
import { TEST_DELETE_REPLAY_MESSAGE } from "@/lib/test-delete/contract";
import { ARCHIVED_WRITE_MESSAGE } from "@/lib/field/archive-recovery";
import type { ExtractedMetadata } from "@/lib/media/metadata/types";
import { normalizeExtractionDimensions } from "@/lib/media/metadata/dimensions";
import type { CaptureTimeSource, MediaRole } from "@/lib/supabase/database.types";
import { generateImageDerivatives, ImageDerivativeError } from "@/lib/media/image-derivatives";

/**
 * Queue write path + single-flight sync loop.
 *
 * Order: observations first (server action, idempotent on client_sync_id),
 * then media whose parent observation is synced (register → upload → confirm).
 * Nothing is deleted on failure; items stay visible with an error category.
 */

/** Every public Queue mutation joins the installation switch lock. */
async function coordinatedQueueWrite<T>(
  namespace: ActiveNamespace,
  operation: () => Promise<T>,
  additionalTables?: (db: FieldQueueDb) => Table[],
): Promise<T> {
  let issuedToken: ContextToken | null = null;
  const result = await installationRuntime.withDispatchLock(namespace, async (token) => {
    issuedToken = token;
    const db = getQueueDb(namespace);
    return db.transaction(
      "rw",
      [
        db.queue_items,
        db.media_blobs,
        db.draft_commits,
        db.custody_switch_seals,
        ...(additionalTables?.(db) ?? []),
      ],
      async (tx) => {
        const unregister = installationRuntime.registerAbort(token, () => tx.abort());
        try {
          if (!installationRuntime.isCurrent(token)) throw new Error("queue_context_changed");
          await assertBindingWritable(db, namespace);
          const value = await operation();
          if (!installationRuntime.isCurrent(token)) throw new Error("queue_context_changed");
          return { value };
        } finally {
          unregister();
        }
      },
    );
  });
  if (!result || !issuedToken || !installationRuntime.isCurrent(issuedToken))
    throw new Error("queue_context_changed");
  return result.value;
}

export interface EnqueueMediaFile {
  /** Pre-assigned local id (= client_sync_id) so evidence can reference its original. */
  local_id?: string;
  blob: Blob;
  mime: string;
  size: number;
  name: string | null;
  lastModified: number | null;
  media_role?: MediaRole;
  evidence_kind?: string | null;
  source_local_id?: string | null;
  captured_at?: string | null;
  captured_at_source?: CaptureTimeSource | null;
  width?: number | null;
  height?: number | null;
  duration_ms?: number | null;
  extraction?: ExtractedMetadata | null;
}

export interface EnqueueResult {
  observationLocalId: string;
  mediaLocalIds: string[];
  rejected: { name: string | null; message: string }[];
}

/**
 * Append originals after the best known server snapshot and local reservations.
 * Other devices may reserve the same display_order: it is presentation metadata,
 * not identity. Readers break ties by created_at then id. Global strictly-last
 * ordering is not guaranteed; existing rows/orders are never rewritten.
 */
export async function enqueueObservationMedia(
  namespace: ActiveNamespace,
  target: { observationId: string; surveyId: string; maxDisplayOrder: number },
  files: EnqueueMediaFile[],
  maxBytes: number,
  recordedAuthzVersion?: 2,
): Promise<string[]> {
  return coordinatedQueueWrite(namespace, async () => {
    if (!files.length) throw new Error("写真・動画を選んでください。");
    if (
      !Number.isInteger(target.maxDisplayOrder) ||
      target.maxDisplayOrder < -1 ||
      target.maxDisplayOrder > 1000
    )
      throw new Error("添付順序を確認できません。ページを再読み込みしてください。");
    for (const file of files) {
      if (
        (file.media_role && file.media_role !== "original") ||
        file.source_local_id ||
        file.evidence_kind
      )
        throw new Error("この画面では原本の写真・動画のみ追加できます。");
      const validation = validateMedia(file.mime, file.size, maxBytes);
      if (!validation.ok) throw new Error(validation.message);
    }
    const db = getQueueDb(namespace);
    return db.transaction("rw", db.queue_items, db.media_blobs, async () => {
      const local = await queueItemsForNamespace(db, namespace);
      // Include failed, pending and synced entries: a server-page snapshot can be stale.
      let order = target.maxDisplayOrder;
      for (const item of local) {
        if (item.kind === "media" && item.observation_server_id === target.observationId)
          order = Math.max(order, (item.payload as MediaPayload).display_order);
      }
      if (!Number.isInteger(order) || order + files.length > 1000)
        throw new Error("添付順序の上限に達したため追加できません。");
      const ids: string[] = [];
      for (const file of files) {
        // Never reuse an import-supplied ID or an existing original's object key.
        const localId = crypto.randomUUID();
        const now = Date.now();
        const payload: MediaPayload = {
          mime_type: file.mime,
          size_bytes: file.size,
          original_filename: file.name,
          device_file_time: file.lastModified ? new Date(file.lastModified).toISOString() : null,
          display_order: ++order,
          media_role: "original",
          evidence_kind: null,
          source_local_id: null,
          captured_at: file.captured_at ?? null,
          captured_at_source: file.captured_at_source ?? null,
          width: file.width ?? null,
          height: file.height ?? null,
          duration_ms: file.duration_ms ?? null,
          extraction: file.extraction ?? null,
        };
        await db.queue_items.add({
          ...namespaceColumns(namespace),
          id: namespacedRecordId(namespace, localId),
          local_id: localId,
          kind: "media",
          recorded_authz_version: recordedAuthzVersion,
          parent_local_id: null,
          survey_id: target.surveyId,
          server_id: null,
          observation_server_id: target.observationId,
          state: "pending",
          disposition: "active",
          attempts: 0,
          next_attempt_at: now,
          last_error_category: null,
          last_error_message: null,
          label: file.name ?? "写真・動画",
          payload,
          created_at: now,
          updated_at: now,
        });
        await db.media_blobs.add({
          ...namespaceColumns(namespace),
          id: namespacedRecordId(namespace, localId),
          local_id: localId,
          blob: file.blob,
          mime: file.mime,
          size: file.size,
        });
        ids.push(localId);
      }
      return ids;
    });
  });
}

export async function enqueueObservation(
  namespace: ActiveNamespace,
  payload: ObservationPayload,
  files: EnqueueMediaFile[],
  maxBytes: number,
  recordedAuthzVersion?: 2,
  observationLocalId = crypto.randomUUID(),
): Promise<EnqueueResult> {
  return coordinatedQueueWrite(namespace, async () => {
    const db = getQueueDb(namespace);
    const now = Date.now();
    const label =
      payload.current_vernacular_name || payload.current_scientific_name || "（名前未記入）";
    const items: QueueItem[] = [
      {
        ...namespaceColumns(namespace),
        id: namespacedRecordId(namespace, observationLocalId),
        local_id: observationLocalId,
        kind: "observation",
        recorded_authz_version: recordedAuthzVersion,
        parent_local_id: null,
        survey_id: payload.survey_id,
        server_id: null,
        observation_server_id: null,
        state: "pending",
        disposition: "active",
        attempts: 0,
        next_attempt_at: now,
        last_error_category: null,
        last_error_message: null,
        label,
        payload,
        created_at: now,
        updated_at: now,
      },
    ];
    const blobs: import("./db").MediaBlob[] = [];
    const rejected: EnqueueResult["rejected"] = [];
    let order = 0;
    for (const file of files) {
      const v = validateMedia(file.mime, file.size, maxBytes);
      if (!v.ok) {
        rejected.push({ name: file.name, message: v.message });
        continue;
      }
      const localId = file.local_id ?? crypto.randomUUID();
      const mediaPayload: MediaPayload = {
        mime_type: file.mime,
        size_bytes: file.size,
        original_filename: file.name,
        device_file_time: file.lastModified ? new Date(file.lastModified).toISOString() : null,
        display_order: order++,
        media_role: file.media_role ?? "original",
        evidence_kind: file.evidence_kind ?? null,
        source_local_id: file.source_local_id ?? null,
        captured_at: file.captured_at ?? null,
        captured_at_source: file.captured_at_source ?? null,
        width: file.width ?? null,
        height: file.height ?? null,
        duration_ms: file.duration_ms ?? null,
        extraction: file.extraction ?? null,
      };
      items.push({
        ...namespaceColumns(namespace),
        id: namespacedRecordId(namespace, localId),
        local_id: localId,
        kind: "media",
        recorded_authz_version: recordedAuthzVersion,
        parent_local_id: observationLocalId,
        survey_id: payload.survey_id,
        server_id: null,
        observation_server_id: null,
        state: "pending",
        disposition: "active",
        attempts: 0,
        next_attempt_at: now,
        last_error_category: null,
        last_error_message: null,
        label:
          (file.media_role === "supporting_evidence" ? "補助証拠: " : "") +
          (file.name ?? (v.kind === "video" ? "動画" : "写真")),
        payload: mediaPayload,
        created_at: now,
        updated_at: now,
      });
      blobs.push({
        ...namespaceColumns(namespace),
        id: namespacedRecordId(namespace, localId),
        local_id: localId,
        blob: file.blob,
        mime: file.mime,
        size: file.size,
      });
    }
    await db.transaction("rw", db.queue_items, db.media_blobs, async () => {
      await db.queue_items.bulkAdd(items);
      if (blobs.length) await db.media_blobs.bulkAdd(blobs);
    });
    return {
      observationLocalId,
      mediaLocalIds: items.filter((i) => i.kind === "media").map((i) => i.local_id),
      rejected,
    };
  });
}

export async function retryItem(namespace: ActiveNamespace, localId: string): Promise<void> {
  return coordinatedQueueWrite(namespace, async () => {
    const db = getQueueDb(namespace);
    const now = Date.now();
    await db.transaction("rw", db.queue_items, async () => {
      const item = await db.queue_items.get(namespacedRecordId(namespace, localId));
      if (
        !item ||
        item.disposition !== "active" ||
        item.state === "synced" ||
        item.state === "syncing"
      )
        return;
      await db.queue_items.put(markRetryNow(item, now));
      // Retrying a media item also re-arms its failed parent, if any.
      if (item.parent_local_id) {
        const parent = await db.queue_items.get(
          namespacedRecordId(namespace, item.parent_local_id),
        );
        if (parent && parent.disposition === "active" && parent.state === "failed")
          await db.queue_items.put(markRetryNow(parent, now));
      }
    });
  });
}

export async function retryAllFailed(namespace: ActiveNamespace): Promise<void> {
  return coordinatedQueueWrite(namespace, async () => {
    const db = getQueueDb(namespace);
    const now = Date.now();
    const failed = (await queueItemsForNamespace(db, namespace)).filter(
      (item) => item.state === "failed" && item.disposition === "active",
    );
    await db.queue_items.bulkPut(failed.map((i) => markRetryNow(i, now)));
  });
}

/** Remove only unreferenced, safely completed rows older than `olderThanMs`. */
export async function pruneSynced(
  namespace: ActiveNamespace,
  olderThanMs = 7 * 24 * 60 * 60 * 1000,
): Promise<void> {
  // A historic `synced` bit alone is not authority to discard an unknown/v1
  // target. Resolve outside the IDB transaction and retain newly appearing IDs.
  const token = installationRuntime.capture(namespace);
  if (!token) throw new Error("queue_context_changed");
  await assertBindingWritable(getQueueDb(namespace), namespace);
  const writable = new Set<string>();
  for (const id of new Set(
    (await queueItemsForNamespace(getQueueDb(namespace), namespace)).map((row) => row.survey_id),
  )) {
    try {
      if ((await queueSurveyVersion(id)) === 2) writable.add(id);
    } catch {
      /* retain */
    }
    if (!installationRuntime.isCurrent(token)) return;
  }
  return coordinatedQueueWrite(
    namespace,
    async () => {
      const db = getQueueDb(namespace);
      const cutoff = Date.now() - olderThanMs;
      const protectedKeys = new Set(
        (await db.draft_commits.toArray()).flatMap((row) => row.operation_keys),
      );
      // Include canonical keys even if a damaged row is missing an indexed date.
      // Never enumerate foreign Blob bytes or return reference metadata to callers.
      const prefix = namespacedRecordId(namespace, "");
      const rows = [
        ...new Map(
          [
            ...(await queueItemsForNamespace(db, namespace)),
            ...(await db.queue_items.where(":id").startsWith(prefix).toArray()),
          ].map((row) => [row.id, row]),
        ).values(),
      ];
      const requireIntegrity = (valid: unknown) => {
        if (!valid) throw new Error("queue_prune_integrity");
      };
      for (const item of rows) {
        requireIntegrity(
          sameNamespace(item, namespace) &&
            typeof item.local_id === "string" &&
            item.local_id.length > 0 &&
            item.id === namespacedRecordId(namespace, item.local_id),
        );
        requireIntegrity(item.kind === "observation" || item.kind === "media");
        requireIntegrity(item.payload && typeof item.payload === "object");
        const references = [item.parent_local_id];
        if (item.kind === "media")
          references.push((item.payload as MediaPayload).source_local_id ?? null);
        for (const localId of references) {
          if (localId === null) continue;
          requireIntegrity(typeof localId === "string" && localId.length > 0);
          protectedKeys.add(namespacedRecordId(namespace, localId));
          // Legacy rows lack historical full-binding provenance. Retain BOTH
          // ends rather than infer authority for atomic graph cleanup from the
          // current runtime or sameNamespace alone. I1 does not rewrite any ID.
          protectedKeys.add(item.id);
        }
      }
      for (const record of await db.tus_resume.toArray()) {
        if (!sameNamespace(record, namespace)) {
          requireIntegrity(!record.id.startsWith(prefix));
          continue;
        }
        requireIntegrity(
          record.id.startsWith(prefix) &&
            typeof record.local_id === "string" &&
            record.local_id.length > 0,
        );
        protectedKeys.add(namespacedRecordId(namespace, record.local_id));
      }
      for (const record of await db.custody_journals.toArray()) {
        if (!sameNamespace(record, namespace)) {
          requireIntegrity(!record.id.startsWith(prefix));
          continue;
        }
        requireIntegrity(sameBinding(record, namespace) && Array.isArray(record.queue_ids));
        for (const id of record.queue_ids) {
          requireIntegrity(typeof id === "string" && id.startsWith(prefix));
          protectedKeys.add(id);
        }
      }
      for (const record of await db.switch_journals.toArray()) {
        if (!sameNamespace(record, namespace)) continue;
        requireIntegrity(
          sameBinding(record.source_namespace, namespace) &&
            Array.isArray(record.expected_queue_ids),
        );
        for (const localId of record.expected_queue_ids) {
          requireIntegrity(typeof localId === "string" && localId.length > 0);
          protectedKeys.add(namespacedRecordId(namespace, localId));
        }
      }
      const stale = rows.filter(
        (item) =>
          writable.has(item.survey_id) &&
          item.recorded_authz_version === 2 &&
          item.state === "synced" &&
          item.disposition === "active" &&
          typeof item.server_id === "string" &&
          item.server_id.length > 0 &&
          item.last_error_category === null &&
          item.last_error_message === null &&
          !protectedKeys.has(item.id) &&
          Number.isSafeInteger(item.updated_at) &&
          item.updated_at < cutoff,
      );
      if (stale.length === 0) return;
      const ids: string[] = [];
      for (const item of stale) {
        if (item.kind === "media") {
          const derivative = (item.payload as MediaPayload).derivative;
          if (
            derivative &&
            !["complete", "unsupported", "not_applicable"].includes(derivative.state)
          )
            continue;
        }
        const binary = await db.media_blobs.get(item.id);
        if (
          binary &&
          (item.kind !== "media" ||
            !sameNamespace(binary, namespace) ||
            binary.id !== item.id ||
            binary.local_id !== item.local_id ||
            !(binary.blob instanceof Blob) ||
            binary.size !== binary.blob.size ||
            binary.mime !== binary.blob.type ||
            binary.size !== (item.payload as MediaPayload).size_bytes ||
            binary.mime !== (item.payload as MediaPayload).mime_type)
        )
          continue;
        ids.push(item.id);
      }
      await db.transaction("rw", db.queue_items, db.media_blobs, async () => {
        await db.queue_items.bulkDelete(ids);
        await db.media_blobs.bulkDelete(ids);
      });
    },
    (db) => [db.tus_resume, db.custody_journals, db.switch_journals],
  );
}

/** Reset items left in `syncing` by a killed app so they become due again. */
export async function recoverInterrupted(namespace: ActiveNamespace): Promise<void> {
  return coordinatedQueueWrite(namespace, async () => {
    const db = getQueueDb(namespace);
    // A remount is not evidence that this runtime's active run was interrupted.
    // Cross-tab dispatch/switch exclusion is enforced by InstallationRuntime.
    await db.transaction("rw", db.queue_items, async () => {
      if (inFlight) return;
      const stuck = (await queueItemsForNamespace(db, namespace)).filter(
        (item) => item.state === "syncing" && item.disposition === "active",
      );
      if (!inFlight && stuck.length)
        await db.queue_items.bulkPut(stuck.map((i) => markRetryNow(i, Date.now())));
    });
  });
}

let inFlight: Promise<void> | null = null;
let rerunRequested = false;
const progress = new Map<string, number>();
const listeners = new Set<() => void>();
let syncRevision = 0;

/** Stable between queue/progress notifications; never depends on wall-clock time. */
export function getSyncSnapshot(): number {
  return syncRevision;
}

export function onSyncProgress(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function getUploadProgress(localId: string): number | undefined {
  return progress.get(localId);
}
function notify() {
  syncRevision++;
  for (const l of listeners) l();
}

/** One active drain; overlapping triggers coalesce into a follow-up scan. */
export function runSync(namespace: ActiveNamespace): Promise<void> {
  if (inFlight) {
    rerunRequested = true;
    return inFlight;
  }
  rerunRequested = false;
  inFlight = Promise.resolve().then(async () => {
    let failed = false;
    let failure: unknown;
    try {
      await installationRuntime.withDispatchLock(namespace, async (token) => {
        await assertBindingWritable(getQueueDb(namespace), namespace);
        for (;;) {
          try {
            await syncOnce(namespace, token);
          } catch (error) {
            failed = true;
            failure = error;
          }
          if (!rerunRequested) break;
          rerunRequested = false;
        }
      });
      if (failed) throw failure;
    } finally {
      // Release inside the drain: no settled-drain / pending-finally gap.
      inFlight = null;
    }
  });
  return inFlight;
}

async function syncOnce(namespace: ActiveNamespace, token: ContextToken): Promise<void> {
  if (!installationRuntime.isCurrent(token)) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const db = getQueueDb(namespace);
  const now = Date.now();
  const due = (await queueItemsForNamespace(db, namespace))
    .filter((i) => isDue(i, now))
    .sort((a, b) => a.created_at - b.created_at);

  // Classify before claiming or calling any ingestion/upload action. Unknown
  // targets remain retained and require explicit retry; they are never v2.
  const writable = new Set<string>();
  for (const surveyId of new Set(due.map((item) => item.survey_id))) {
    let version: 1 | 2 | null = null;
    try {
      version = await queueSurveyVersion(surveyId);
    } catch {
      /* retain */
    }
    if (!(await installationRuntime.waitForCurrent(token))) return;
    await db.transaction("rw", db.queue_items, async () => {
      for (const item of due.filter((row) => row.survey_id === surveyId)) {
        const fresh = await db.queue_items.get(item.id);
        if (!installationRuntime.isCurrent(token) || !fresh || !isDue(fresh, now)) continue;
        if (version === 2 && fresh.recorded_authz_version === 2) {
          writable.add(fresh.id);
          continue;
        }
        await db.queue_items.put(
          markFailed(
            fresh,
            version === 1 ? "READ_ONLY" : "TARGET_UNVERIFIED",
            version === 1
              ? V1_READ_ONLY_MESSAGE
              : "送信先の権限を確認できません。端末内データを保持しています。",
            now,
          ),
        );
      }
    });
    notify();
  }

  // Observations first, then media.
  for (const item of due.filter((i) => i.kind === "observation" && writable.has(i.id))) {
    if (!installationRuntime.isCurrent(token)) return;
    await processObservation(namespace, token, item);
  }
  const media = due.filter((i) => i.kind === "media" && writable.has(i.id));
  const isEvidence = (i: QueueItem) =>
    (i.payload as MediaPayload).media_role === "supporting_evidence";
  for (const item of [...media.filter((i) => !isEvidence(i)), ...media.filter(isEvidence)]) {
    if (!installationRuntime.isCurrent(token)) return;
    const parent = item.parent_local_id
      ? await db.queue_items.get(namespacedRecordId(namespace, item.parent_local_id))
      : null;
    if (!parentSatisfied(item, parent?.state ?? null)) continue;
    const observationId = item.observation_server_id ?? parent?.server_id ?? null;
    if (!observationId) continue;
    // Supporting evidence waits until the original it documents has a server id.
    const sourceLocalId = (item.payload as MediaPayload).source_local_id ?? null;
    let sourceServerId: string | null = null;
    if (sourceLocalId) {
      const source = await db.queue_items.get(namespacedRecordId(namespace, sourceLocalId));
      if (!source || source.state !== "synced" || !source.server_id) continue;
      sourceServerId = source.server_id;
    }
    await processMedia(namespace, token, item, observationId, sourceServerId);
  }
}

/** Claim the item (pending/failed → syncing). Returns false if someone else already did. */
async function claim(
  namespace: ActiveNamespace,
  token: ContextToken,
  localId: string,
): Promise<QueueItem | null> {
  const db = getQueueDb(namespace);
  return db.transaction("rw", db.queue_items, async () => {
    if (!installationRuntime.isCurrent(token)) return null;
    const fresh = await db.queue_items.get(namespacedRecordId(namespace, localId));
    if (!fresh || !isDue(fresh, Date.now())) return null;
    if (fresh.recorded_authz_version !== 2) return null;
    if (!sameNamespace(fresh, namespace)) return null;
    const claimed = markSyncing(fresh, Date.now());
    await db.queue_items.put(claimed);
    return claimed;
  });
}

async function processObservation(
  namespace: ActiveNamespace,
  token: ContextToken,
  item: QueueItem,
): Promise<void> {
  const db = getQueueDb(namespace);
  const claimed = await claim(namespace, token, item.local_id);
  if (!claimed) return;
  notify();
  try {
    const payload = claimed.payload as ObservationPayload;
    const result = await syncObservation({ ...payload, client_sync_id: claimed.local_id });
    if (!(await installationRuntime.waitForCurrent(token))) return;
    if (!result.ok && [V1_READ_ONLY_MESSAGE, TEST_DELETE_REPLAY_MESSAGE].includes(result.message)) {
      await db.queue_items.put(markFailed(claimed, "READ_ONLY", result.message, Date.now()));
      return;
    }
    if (!result.ok) throw new Error(`${result.category.toLowerCase()}: ${result.message}`);
    await db.queue_items.put(markSynced(claimed, result.id, Date.now()));
  } catch (error) {
    if (!(await installationRuntime.waitForCurrent(token))) return;
    const { category, message } = categorize(error);
    await db.queue_items.put(markFailed(claimed, category, message, Date.now()));
  } finally {
    notify();
  }
}

async function processMedia(
  namespace: ActiveNamespace,
  token: ContextToken,
  item: QueueItem,
  observationId: string,
  sourceMediaAssetId: string | null,
): Promise<void> {
  const db = getQueueDb(namespace);
  const claimed = await claim(namespace, token, item.local_id);
  if (!claimed) return;
  notify();
  let stage: MediaSyncStage = "PREPARE_ACTION";
  let resultCategory: ErrorCategory | undefined;
  let validationMessage: string | null = null;
  try {
    const payload = claimed.payload as MediaPayload;
    const prepared = await prepareMediaUpload({
      client_sync_id: claimed.local_id,
      observation_id: observationId,
      mime_type: payload.mime_type,
      size_bytes: payload.size_bytes,
      original_filename: payload.original_filename,
      device_file_time: payload.device_file_time,
      display_order: payload.display_order,
      media_role: payload.media_role ?? "original",
      evidence_kind: payload.evidence_kind ?? null,
      source_media_asset_id: sourceMediaAssetId,
      captured_at: payload.captured_at ?? null,
      captured_at_source: payload.captured_at_source ?? null,
      width: payload.width ?? null,
      height: payload.height ?? null,
      duration_ms: payload.duration_ms ?? null,
      extraction: normalizeExtractionDimensions(payload.extraction),
    });
    if (!(await installationRuntime.waitForCurrent(token))) return;
    if (!prepared.ok) {
      resultCategory = prepared.category;
      validationMessage =
        prepared.message === ARCHIVED_WRITE_MESSAGE || prepared.message === V1_READ_ONLY_MESSAGE
          ? prepared.message
          : safeMediaValidationMessage(prepared.message);
      throw new MediaSyncError(
        readMediaDiagnostic(prepared.diagnostic) ??
          mediaDiagnostic(
            stage,
            undefined,
            prepared.category === "VALIDATION"
              ? "validation_error"
              : prepared.category === "MEDIA_UNSUPPORTED"
                ? "unsupported_media"
                : "unknown_error",
          ),
      );
    }

    stage = "LOCAL_BLOB_READ";
    let stored = await db.media_blobs.get(claimed.id);
    if (!prepared.uploaded) {
      stage = "LOCAL_BLOB_READ";
      if (!stored) {
        resultCategory = "STORAGE";
        throw new MediaSyncError(mediaDiagnostic(stage, undefined, "blob_missing"));
      }
      stage = uploadStrategyFor(stored.blob.size) === "direct" ? "DIRECT_UPLOAD" : "TUS_UPLOAD";
      await uploadOriginal(
        namespace,
        token,
        claimed.local_id,
        prepared.id,
        { bucket: prepared.bucket, path: prepared.storage_path, mime: payload.mime_type },
        stored.blob,
        payload.size_bytes,
        (sent, total) => {
          progress.set(claimed.local_id, total ? sent / total : 0);
          notify();
        },
      );
      if (!(await installationRuntime.waitForCurrent(token))) return;
      stage = "CONFIRM_ACTION";
      const confirmed = await confirmMediaUpload({ media_id: prepared.id });
      if (!(await installationRuntime.waitForCurrent(token))) return;
      if (!confirmed.ok) {
        resultCategory = confirmed.category;
        if (
          confirmed.message === ARCHIVED_WRITE_MESSAGE ||
          confirmed.message === V1_READ_ONLY_MESSAGE
        )
          validationMessage = confirmed.message;
        throw new MediaSyncError(
          readMediaDiagnostic(confirmed.diagnostic) ??
            mediaDiagnostic(
              stage,
              undefined,
              confirmed.category === "VALIDATION" ? "validation_error" : "unknown_error",
            ),
        );
      }
    }

    const isOriginalImage =
      (payload.media_role ?? "original") === "original" && payload.mime_type.startsWith("image/");
    if (!isOriginalImage) {
      payload.derivative = { state: "not_applicable", completed_kinds: [] };
    } else {
      stage = "LOCAL_BLOB_READ";
      stored ??= await db.media_blobs.get(claimed.id);
      if (!stored) {
        resultCategory = "STORAGE";
        throw new MediaSyncError(mediaDiagnostic(stage, undefined, "blob_missing"));
      }
      // Durable checkpoint: after this point failures concern derivatives, never the original.
      payload.derivative ??= { state: "pending", completed_kinds: [] };
      await db.queue_items.put({
        ...claimed,
        server_id: prepared.id,
        observation_server_id: observationId,
        payload,
        updated_at: Date.now(),
      });
      try {
        stage = "DERIVATIVE_GENERATE";
        const generated = await generateImageDerivatives(stored.blob);
        if (!(await installationRuntime.waitForCurrent(token))) return;
        for (const derivative of generated) {
          const input = {
            media_id: prepared.id,
            observation_id: observationId,
            kind: derivative.kind,
            profile_version: derivative.profileVersion,
            mime_type: derivative.mimeType,
            width: derivative.width,
            height: derivative.height,
            byte_size: derivative.byteSize,
          } as const;
          stage = "DERIVATIVE_PREPARE";
          const derivativeTarget = await prepareImageDerivativeUpload(input);
          if (!(await installationRuntime.waitForCurrent(token))) return;
          if (!derivativeTarget.ok) {
            resultCategory = derivativeTarget.category;
            if (
              derivativeTarget.message === ARCHIVED_WRITE_MESSAGE ||
              derivativeTarget.message === V1_READ_ONLY_MESSAGE
            )
              validationMessage = derivativeTarget.message;
            throw new MediaSyncError(
              readMediaDiagnostic(derivativeTarget.diagnostic) ??
                mediaDiagnostic(
                  stage,
                  undefined,
                  derivativeTarget.category === "VALIDATION" ? "validation_error" : "unknown_error",
                ),
            );
          }
          if (!derivativeTarget.registered) {
            if (!derivativeTarget.uploaded) {
              stage = "DERIVATIVE_UPLOAD";
              await uploadDerivative(
                {
                  bucket: derivativeTarget.bucket,
                  path: derivativeTarget.storage_path,
                  mime: derivative.mimeType,
                },
                derivative.blob,
              );
              if (!(await installationRuntime.waitForCurrent(token))) return;
            }
            stage = "DERIVATIVE_CONFIRM";
            const registered = await confirmImageDerivativeUpload({
              ...input,
            });
            if (!(await installationRuntime.waitForCurrent(token))) return;
            if (!registered.ok) {
              resultCategory = registered.category;
              if (
                registered.message === ARCHIVED_WRITE_MESSAGE ||
                registered.message === V1_READ_ONLY_MESSAGE
              )
                validationMessage = registered.message;
              throw new MediaSyncError(
                readMediaDiagnostic(registered.diagnostic) ??
                  mediaDiagnostic(
                    stage,
                    undefined,
                    registered.category === "VALIDATION" ? "validation_error" : "unknown_error",
                  ),
              );
            }
          }
          if (!payload.derivative.completed_kinds.includes(derivative.kind))
            payload.derivative.completed_kinds.push(derivative.kind);
          await db.queue_items.put({
            ...claimed,
            server_id: prepared.id,
            payload,
            updated_at: Date.now(),
          });
        }
        payload.derivative.state = "complete";
      } catch (error) {
        if (error instanceof ImageDerivativeError) {
          payload.derivative.state = "unsupported";
        } else {
          throw error;
        }
      }
    }

    stage = "LOCAL_COMMIT";
    if (!(await installationRuntime.waitForCurrent(token))) return;
    await db.transaction("rw", db.queue_items, db.media_blobs, async () => {
      if (!installationRuntime.isCurrent(token)) return;
      await db.queue_items.put(
        markSynced({ ...claimed, observation_server_id: observationId }, prepared.id, Date.now()),
      );
      await db.media_blobs.delete(claimed.id);
    });
  } catch (error) {
    if (!(await installationRuntime.waitForCurrent(token))) return;
    const diagnostic =
      (error instanceof MediaSyncError && readMediaDiagnostic(error.diagnostic)) ||
      mediaDiagnostic(
        stage,
        error,
        stage === "LOCAL_BLOB_READ"
          ? "idb_read_failed"
          : stage === "LOCAL_COMMIT"
            ? "idb_write_failed"
            : "unknown_error",
      );
    const category =
      (validationMessage === V1_READ_ONLY_MESSAGE ? "READ_ONLY" : undefined) ??
      resultCategory ??
      (diagnostic.code === "network_error"
        ? "NETWORK"
        : diagnostic.stage.endsWith("_AUTH") || diagnostic.httpStatus === 401
          ? "AUTHENTICATION"
          : diagnostic.stage === "DIRECT_UPLOAD" || diagnostic.stage === "TUS_UPLOAD"
            ? "STORAGE"
            : categorize(error).category);
    // No raw Error/SDK/action text is persisted. Preserve only the earlier allowlisted schema diagnostic.
    const checkpoint = (await db.queue_items.get(claimed.id)) ?? claimed;
    const message = `${validationMessage ?? (checkpoint.server_id ? "派生画像の送信に失敗しました" : "送信に失敗しました")} [${formatMediaDiagnostic(diagnostic)}]`;
    await db.queue_items.put(
      markFailed(
        { ...checkpoint, observation_server_id: observationId },
        category,
        message,
        Date.now(),
      ),
    );
  } finally {
    progress.delete(claimed.local_id);
    notify();
  }
}
