import Dexie, { type EntityTable } from "dexie";
import {
  installOriginalCleanupFence,
  type OriginalCleanup,
} from "@/lib/original-vault/cleanup-terminal";
import { installDiscardFence, type ObservationDiscard } from "@/lib/local-drafts/discard-terminal";
import type { CapturedSync } from "@/lib/local-drafts/split-sync-types";
import type { CustodyJournal, CustodySwitchSeal } from "@/lib/custody/types";
import type { ObservationFields } from "@/lib/field/schemas";
import type { ExtractedMetadata } from "@/lib/media/metadata/types";
import type { LocalOriginal, OriginalBlob } from "@/lib/original-vault/types";
import type {
  ObservationDraft,
  DraftOriginalLink,
  LocalPhotoState,
  DraftCommit,
} from "@/lib/local-drafts/types";
import type {
  CaptureTimeSource,
  MediaRole,
  ParticipantAuthKind,
} from "@/lib/supabase/database.types";

/** Immutable namespace issued for one installation + canonical binding epoch. */
export interface ActiveNamespace {
  installation_id: string;
  auth_context_id: string;
  participant_id: string;
  binding_id: string;
  binding_epoch: number;
  auth_kind: ParticipantAuthKind;
}

export type NamespaceColumns = Pick<
  ActiveNamespace,
  "installation_id" | "auth_context_id" | "participant_id"
>;

export type QueueState = "pending" | "syncing" | "failed" | "synced";
export type QueueDisposition = "active" | "exported" | "quarantined" | "draft_held";
export type QueueKind = "observation" | "media";

export type ErrorCategory =
  | "NETWORK"
  | "AUTHENTICATION"
  | "VALIDATION"
  | "STORAGE"
  | "READ_ONLY"
  | "TARGET_UNVERIFIED"
  | "SYNC_CONFLICT"
  | "MEDIA_UNSUPPORTED"
  | "UNKNOWN";

export interface ObservationPayload extends ObservationFields {
  survey_id: string;
}

export interface MediaPayload {
  mime_type: string;
  size_bytes: number;
  original_filename: string | null;
  device_file_time: string | null;
  display_order: number;
  media_role?: MediaRole;
  evidence_kind?: string | null;
  source_local_id?: string | null;
  captured_at?: string | null;
  captured_at_source?: CaptureTimeSource | null;
  width?: number | null;
  height?: number | null;
  duration_ms?: number | null;
  extraction?: ExtractedMetadata | null;
  derivative?: {
    state: "pending" | "complete" | "unsupported" | "not_applicable";
    completed_kinds: ("preview" | "thumbnail")[];
  };
}

export interface QueueItem extends NamespaceColumns {
  /** Scheduling provenance only, never server authority. Missing legacy values stay unknown. */
  recorded_authz_version?: 2;
  /** Namespace-qualified primary key. local_id remains the server idempotency id. */
  id: string;
  local_id: string;
  kind: QueueKind;
  parent_local_id: string | null;
  survey_id: string;
  server_id: string | null;
  observation_server_id: string | null;
  state: QueueState;
  disposition: QueueDisposition;
  attempts: number;
  next_attempt_at: number;
  last_error_category: ErrorCategory | null;
  last_error_message: string | null;
  label: string;
  payload: ObservationPayload | MediaPayload;
  created_at: number;
  updated_at: number;
}

export interface MediaBlob extends NamespaceColumns {
  id: string;
  local_id: string;
  blob: Blob;
  mime: string;
  size: number;
}

/** Secret resumable-upload state. Never include this store in diagnostics/export. */
export interface TusResumeRecord extends NamespaceColumns {
  id: string;
  fingerprint: string;
  local_id: string;
  upload: {
    size: number | null;
    metadata: Record<string, string>;
    creationTime: string;
    uploadUrl: string | null;
    parallelUploadUrls: string[] | null;
  };
  created_at: number;
  updated_at: number;
}

export type SwitchJournalKind = "discard" | "export" | "claim_rekey";
export type SwitchJournalPhase = "prepared" | "committed" | "failed";

export interface SwitchJournal extends NamespaceColumns {
  migration_id: string;
  source_namespace: ActiveNamespace;
  target_namespace: ActiveNamespace | null;
  operation_kind: SwitchJournalKind;
  schema_version: 1;
  expected_queue_ids: string[];
  phase: SwitchJournalPhase;
  /** Future server-confirmed, non-secret claim receipt. Never a claim secret. */
  server_claim_receipt: string | null;
  created_at: number;
  updated_at: number;
}

const DB_PREFIX = "satoyama-field-queue-v2-";
export const LEGACY_DB_NAME = "satoyama-field-queue";

export function namespaceColumns(namespace: ActiveNamespace): NamespaceColumns {
  return {
    installation_id: namespace.installation_id,
    auth_context_id: namespace.auth_context_id,
    participant_id: namespace.participant_id,
  };
}

export function namespaceKey(namespace: NamespaceColumns): string {
  return `${namespace.installation_id}:${namespace.auth_context_id}:${namespace.participant_id}`;
}

export function namespacedRecordId(namespace: NamespaceColumns, localId: string): string {
  return `${namespaceKey(namespace)}:${localId}`;
}

export function sameNamespace(a: NamespaceColumns, b: NamespaceColumns): boolean {
  return (
    a.installation_id === b.installation_id &&
    a.auth_context_id === b.auth_context_id &&
    a.participant_id === b.participant_id
  );
}

export function namespaceRange(namespace: NamespaceColumns, suffix: IDBValidKey): IDBValidKey[] {
  return [namespace.installation_id, namespace.auth_context_id, namespace.participant_id, suffix];
}

export class FieldQueueDb extends Dexie {
  queue_items!: EntityTable<QueueItem, "id">;
  media_blobs!: EntityTable<MediaBlob, "id">;
  tus_resume!: EntityTable<TusResumeRecord, "id">;
  switch_journals!: EntityTable<SwitchJournal, "migration_id">;
  local_originals!: EntityTable<LocalOriginal, "id">;
  original_blobs!: EntityTable<OriginalBlob, "id">;
  original_cleanups!: EntityTable<OriginalCleanup, "id">;
  observation_drafts!: EntityTable<ObservationDraft, "id">;
  draft_original_links!: EntityTable<DraftOriginalLink, "id">;
  local_photo_state!: EntityTable<LocalPhotoState, "id">;
  draft_commits!: EntityTable<DraftCommit, "id">;
  custody_journals!: EntityTable<CustodyJournal, "id">;
  custody_switch_seals!: EntityTable<CustodySwitchSeal, "id">;
  captured_sync!: EntityTable<CapturedSync, "id">;
  observation_discards!: EntityTable<ObservationDiscard, "id">;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      queue_items:
        "&id, local_id, [installation_id+auth_context_id+participant_id+local_id], [installation_id+auth_context_id+participant_id+state], [installation_id+auth_context_id+participant_id+survey_id], [installation_id+auth_context_id+participant_id+parent_local_id], [installation_id+auth_context_id+participant_id+created_at]",
      media_blobs: "&id, local_id, [installation_id+auth_context_id+participant_id+local_id]",
      tus_resume:
        "&id, fingerprint, [installation_id+auth_context_id+participant_id+fingerprint], [installation_id+auth_context_id+participant_id+local_id]",
      switch_journals:
        "&migration_id, [installation_id+auth_context_id+participant_id+phase], operation_kind",
    });
    // Additive only: preserve v1 stores/indexes/rows; no Queue-to-vault migration.
    // The foundation is inactive: no UI or dispatcher writes/reads these stores.
    this.version(2).stores({
      local_originals: "&id, [installation_id+auth_context_id+participant_id+received_at]",
      original_blobs: "&id",
    });
    // Metadata only. The six existing stores and all original bytes are untouched.
    this.version(3).stores({
      observation_drafts: "&id, [installation_id+auth_context_id+participant_id+created_at]",
      draft_original_links:
        "&id, draft_key, original_key, &active_original_key, &active_order_key, &detach_key",
      local_photo_state: "&id",
    });
    // C: metadata only. Held Queue rows cannot dispatch in current or old tabs.
    // LF-D1b must supply the Vault reader before any separate release of the hold.
    this.version(4).stores({
      draft_commits: "&id, &*operation_keys",
    });
    // D: additive metadata journal only; no byte copy, backfill or purge.
    this.version(5).stores({
      custody_journals: "&id, [installation_id+auth_context_id+participant_id+created_at]",
      custody_switch_seals: "&id",
    });
    // VLF-B: additive synchronization evidence; old stores and bytes untouched.
    this.version(6).stores({ captured_sync: "&id" });
    this.version(7).stores({ observation_discards: "&id, &operation_id, *blocked_keys" });
    this.version(8).stores({ original_cleanups: "&id, &operation_id" });
    installDiscardFence(this);
    installOriginalCleanupFence(this);
  }
}

const instances = new Map<string, FieldQueueDb>();

/** One database per installation. A namespace is mandatory even to open it. */
export function getQueueDb(namespace: ActiveNamespace): FieldQueueDb {
  const installationId = namespace.installation_id;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      installationId,
    )
  ) {
    throw new Error("invalid_installation_namespace");
  }
  let db = instances.get(installationId);
  if (!db) {
    db = new FieldQueueDb(`${DB_PREFIX}${installationId}`);
    instances.set(installationId, db);
  }
  return db;
}

export async function queueItemsForNamespace(
  db: FieldQueueDb,
  namespace: ActiveNamespace,
): Promise<QueueItem[]> {
  return db.queue_items
    .where("[installation_id+auth_context_id+participant_id+created_at]")
    .between(
      namespaceRange(namespace, Dexie.minKey as unknown as IDBValidKey),
      namespaceRange(namespace, Dexie.maxKey as unknown as IDBValidKey),
      true,
      true,
    )
    .toArray();
}

export async function detectLegacyDatabase(): Promise<"absent" | "present" | "unknown"> {
  if (typeof indexedDB === "undefined") return "unknown";
  const list = indexedDB.databases?.bind(indexedDB);
  if (!list) return "unknown";
  try {
    const databases = await list();
    return databases.some((entry) => entry.name === LEGACY_DB_NAME) ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

export function closeQueueDatabasesForTests(): void {
  for (const db of instances.values()) db.close();
  instances.clear();
}
