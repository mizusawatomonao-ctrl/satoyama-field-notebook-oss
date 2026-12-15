import type { ActiveNamespace, NamespaceColumns } from "@/lib/queue/db";

declare const originalIdBrand: unique symbol;
export type LocalOriginalId = string & { readonly [originalIdBrand]: true };

/** The input control used; neither shutter proof nor an EXIF capture-time source. */
export type OriginalReceiptRoute = "capture_input" | "file_picker";

export interface OriginalReceipt {
  readonly local_id: LocalOriginalId;
  readonly received_via: OriginalReceiptRoute;
  /** Browser File receipt time, in device-clock epoch milliseconds. */
  readonly received_at: number;
  readonly mime_type: string;
  readonly original_filename: string | null;
  readonly file_last_modified: number | null;
}

export interface LocalOriginal extends NamespaceColumns, OriginalReceipt {
  readonly id: string;
  readonly binding_id: string;
  readonly binding_epoch: number;
  /** Present on new v3 saves only. Existing v2 rows are never backfilled. */
  readonly auth_kind?: ActiveNamespace["auth_kind"];
  readonly size_bytes: number;
  /** Only committed records exist. Failed writes have no saved record. */
  readonly storage_state: "saved";
  readonly checksum_sha256: string | null;
  readonly verification_state: "pending" | "verified" | "failed";
  readonly verification_error: "BLOB_READ_FAILED" | "HASH_FAILED" | "CHECKSUM_MISMATCH" | null;
  readonly verified_at: number | null;
  readonly verification_attempted_at: number | null;
}

/** One binary per namespace + original ID. No Queue ID or checksum-based dedup. */
export interface OriginalBlob extends NamespaceColumns {
  readonly id: string;
  readonly local_id: LocalOriginalId;
  readonly blob: Blob;
  /** Disposable display bytes, in the same deletion boundary as the original. */
  readonly thumbnail?: {
    readonly version: number;
    readonly sourceSha256: string;
    readonly blob: Blob;
  };
}
