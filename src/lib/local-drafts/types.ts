import type { ObservationFields } from "@/lib/field/schemas";
import type { ActiveNamespace, MediaPayload, ObservationPayload } from "@/lib/queue/db";
import type { LocalOriginalId } from "@/lib/original-vault/types";

/** Raw, incomplete form inputs. No scientific adoption or server receipt state. */
export type DraftFormValues = Partial<Record<keyof ObservationFields, string | null>>;

export interface DraftContent {
  survey_id: string | null;
  session_id: string | null;
  form_values: DraftFormValues;
}

export interface ObservationDraft extends ActiveNamespace, DraftContent {
  id: string;
  draft_id: string;
  /** Immutable creation receipt, independent of subsequent edits and selections. */
  readonly creation_input: DraftContent;
  state: "editing" | "committing" | "queued" | "local_saved";
  revision: number;
  created_at: number;
  updated_at: number;
  /** VLF-A local acceptance only. Never an LF-C/v1 delivery operation. */
  v2_capture?: {
    media_custody?: "owner_preview";
    version: 1;
    observation_local_id: string;
    commit: null | {
      operation_id: string;
      committed_at: number;
      runtime_id: string;
      generation: number;
      link_operation_ids: string[];
      payload: ObservationPayload;
    };
  };
}

/** One selection event. Detach annotates it; reselection requires a new ID. */
export interface DraftOriginalLink extends ActiveNamespace {
  id: string;
  link_operation_id: string;
  draft_id: string;
  local_original_id: LocalOriginalId;
  draft_key: string;
  original_key: string;
  display_order: number;
  provenance: "user_selection";
  selected_at: number;
  detached_at: number | null;
  detach_operation_id: string | null;
  /** Absent after detach: unique indexes constrain only active links. */
  active_original_key?: string;
  active_order_key?: string;
  detach_key?: string;
}

export interface PreviewAttachment {
  observationId: string;
  mediaId: string;
  operationId: string;
  intent?: import("@/lib/media/owner-preview/contract").PreviewIntent;
  receipt?: import("@/lib/media/owner-preview/contract").PreviewReceipt;
}
export interface LocalPhotoState extends ActiveNamespace {
  preview_attachment?: PreviewAttachment;
  id: string;
  local_original_id: LocalOriginalId;
  intent: "unreviewed" | "photo_only";
  revision: number;
  updated_at: number;
  /** Additive sidecar journal; never a custody resolution or OS receipt. */
  export_attempts?: PhotoExportAttempt[];
}

export interface PhotoExportAttempt {
  operation_id: string;
  prepared_at: number;
  handoff: "pending" | "requested" | "failed";
  user_confirmed_at: number | null;
}

/** Frozen confirmation snapshot; these metadata never contain a second Blob. */
export interface DraftCommitInput {
  draft_id: string;
  expected_revision: number;
  /** Ordered selection events explicitly confirmed by the caller. */
  link_operation_ids: string[];
  payload: ObservationPayload;
}

export interface DraftMediaOperation {
  media_client_sync_id: string;
  link_operation_id: string;
  local_original_id: LocalOriginalId;
  original_key: string;
  payload: MediaPayload;
}

export interface DraftCommit extends ActiveNamespace {
  id: string;
  draft_id: string;
  phase: "prepared" | "committed";
  input: DraftCommitInput;
  draft_content: DraftContent;
  observation_client_sync_id: string;
  media: DraftMediaOperation[];
  /** Unique multi-entry index prevents operation reuse across drafts. */
  operation_keys: string[];
  prepared_at: number;
  committed_at: number | null;
}

export interface DraftQueueReceipt {
  draft_id: string;
  observation_client_sync_id: string;
  media_client_sync_ids: string[];
  state: "queued";
  /** Local acceptance only, never a server receipt or permission to dispatch. */
  dispatch: "held";
}
