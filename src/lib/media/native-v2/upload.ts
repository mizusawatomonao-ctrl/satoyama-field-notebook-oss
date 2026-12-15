import type { SupabaseClient } from "@supabase/supabase-js";
import { NATIVE_MAX_BYTES, type Reservation, type UploadResult } from "./contract";

/** U3 supplies the current bound API caller. No Queue, TUS, implicit booking,
 * deletion or overwrite. Retain the original until the receipt is acknowledged. */
export async function uploadNativeOriginal(
  blob: Blob,
  reservation: Reservation,
  deps: {
    storage: SupabaseClient["storage"];
    reconcile(): Promise<UploadResult>;
    finalize(): Promise<UploadResult>;
    resume?(): Promise<UploadResult>;
    beforeUpload?(): void;
  },
): Promise<UploadResult> {
  const uncertain: UploadResult = { status: "uncertain" };
  if (
    reservation.storage_bucket !== "v2-media" ||
    blob.size < 1 ||
    blob.size > NATIVE_MAX_BYTES ||
    blob.size !== reservation.expected_size_bytes ||
    blob.type !== reservation.expected_mime_type
  )
    return uncertain;
  try {
    // WebCrypto has no streaming digest API. U3 must measure this bounded client
    // allocation on the target phone; the server verifier hashes a stream.
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    if (sha256 !== reservation.expected_sha256) return uncertain;
    let known = await deps.reconcile();
    if (known.status === "finalized" || known.status === "deleted") return known;
    if (known.status === "expired" && deps.resume) known = await deps.resume();
    if (known.status === "finalized" || known.status === "deleted") return known;
    if (known.status === "expired") return known;
    if (known.status === "resume_expired") return known;
    if (known.status !== "missing" && known.status !== "matched" && known.status !== "resumable")
      return uncertain;
    if (
      known.reservation.id !== reservation.id ||
      known.reservation.operation_id !== reservation.operation_id ||
      known.reservation.storage_path !== reservation.storage_path
    )
      return uncertain;
    if (known.status === "missing" || known.status === "resumable") {
      // Synchronous runtime guard, outside the transport-error catch: a frozen
      // identity must never start an upload or fall through to finalization.
      deps.beforeUpload?.();
      try {
        await deps.storage.from("v2-media").upload(reservation.storage_path, blob, {
          contentType: reservation.expected_mime_type,
          upsert: false,
          cacheControl: "0",
        });
      } catch {
        /* Unknown HTTP outcome: only the server can establish what exists. */
      }
    }
    return await deps.finalize();
  } catch {
    return uncertain;
  }
}
