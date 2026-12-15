import type { ActiveNamespace } from "@/lib/queue/db";

/** Durable fence for stale tabs whose invalidation messages are delayed. */
export interface CustodySwitchSeal extends ActiveNamespace {
  id: string;
  operation_id: string;
  state: "completion_unknown" | "completed";
  created_at: number;
  admitted_runtime_ids: string[];
}

export interface ExportFile {
  file_id: string;
  kind: "manifest" | "original" | "legacy_media";
  record_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  checksum_sha256: string;
  attempt_id: string | null;
  attempts: number;
  handoff: "not_requested" | "unknown" | "requested" | "failed";
}

/** Metadata only. Internal frozen fingerprint is NEVER an export format. */
export interface CustodyJournal extends ActiveNamespace {
  id: string;
  operation_id: string;
  schema_version: 1;
  kind: "export" | "discard";
  phase: "prepared" | "trash_marked" | "isolated" | "purged" | "cancelled";
  frozen_inventory: string;
  queue_ids: string[];
  draft_ids: string[];
  original_ids: string[];
  files: ExportFile[];
  manifest_json: string | null;
  confirmation: "USER-CONFIRMED" | null;
  confirmed_at: number | null;
  /** Explicit first discard action and a separately supplied second action. */
  loss_acknowledged_at: number | null;
  created_at: number;
  updated_at: number;
}
