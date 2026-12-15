import type { ActiveNamespace } from "@/lib/queue/db";
import type { PreviewIntent, PreviewReceipt } from "@/lib/media/owner-preview/contract";
import type { OriginalReceipt } from "@/lib/original-vault/types";
import type { Intent, Reservation, Receipt, ResumeRequest } from "@/lib/media/native-v2/contract";

export interface CapturedMediaSync {
  link_operation_id: string;
  local_original_id: OriginalReceipt["local_id"];
  display_order: number;
  original: OriginalReceipt & { size_bytes: number; checksum_sha256: string };
  consented_at: number | null;
  state:
    | "unsent"
    | "sending"
    | "uncertain"
    | "refused"
    | "finalized"
    | "deleted"
    | "preview_unsent"
    | "preview_sending"
    | "preview_uncertain"
    | "preview_finalized";
  preview?: { intent: PreviewIntent; receipt: PreviewReceipt | null };
  original_check?: "failed" | null;
  intent: Intent | null;
  reservation: Reservation | null;
  receipt: Receipt | null;
  resume_requests?: ResumeRequest[];
}
/** Independent metadata only. Never contains a Blob, credential or v1 delivery row. */
export interface CapturedSync extends ActiveNamespace {
  id: string;
  version: 1;
  draft_id: string;
  observation_local_id: string;
  capture_json: string;
  body_state: "pending" | "syncing" | "uncertain" | "refused" | "synced";
  observation_server_id: string | null;
  body_attempted_at: number | null;
  body_confirmed_at: number | null;
  runtime_id: string;
  generation: number;
  media: CapturedMediaSync[];
}
