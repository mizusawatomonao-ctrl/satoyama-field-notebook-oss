/** Fixed vocabulary only: never serialize an SDK error, message, URL or response body. */
export const MEDIA_SYNC_STAGES = [
  "PREPARE_AUTH",
  "PREPARE_REGISTER",
  "PREPARE_EXTRACTION",
  "PREPARE_ACTION",
  "LOCAL_BLOB_READ",
  "DERIVATIVE_GENERATE",
  "DERIVATIVE_PREPARE",
  "DERIVATIVE_UPLOAD",
  "DERIVATIVE_CONFIRM",
  "DIRECT_UPLOAD",
  "TUS_AUTH",
  "TUS_UPLOAD",
  "CONFIRM_AUTH",
  "CONFIRM_STORAGE",
  "CONFIRM_UPDATE",
  "CONFIRM_ACTION",
  "LOCAL_COMMIT",
] as const;
export type MediaSyncStage = (typeof MEDIA_SYNC_STAGES)[number];
export const MEDIA_SYNC_CODES = [
  "http_error",
  "network_error",
  "session_missing",
  "auth_error",
  "permission_denied",
  "constraint_violation",
  "check_violation",
  "not_null_violation",
  "numeric_out_of_range",
  "string_too_long",
  "invalid_unicode",
  "invalid_text_representation",
  "invalid_datetime",
  "server_error",
  "unexpected_response",
  "unknown_error",
  "idb_read_failed",
  "idb_write_failed",
  "blob_missing",
  "blob_read_failed",
  "blob_size_mismatch",
  "object_missing",
  "validation_error",
  "unsupported_media",
] as const;
export type MediaSyncCode = (typeof MEDIA_SYNC_CODES)[number];
const EXTRACTION_DATABASE_CODES = new Map<string, MediaSyncCode>([
  ["23514", "check_violation"],
  ["23502", "not_null_violation"],
  ["22003", "numeric_out_of_range"],
  ["22001", "string_too_long"],
  ["22P05", "invalid_unicode"],
  ["22P02", "invalid_text_representation"],
  ["22007", "invalid_datetime"],
  ["22008", "invalid_datetime"],
]);
export interface MediaSyncDiagnostic {
  stage: MediaSyncStage;
  code: MediaSyncCode;
  httpStatus?: number;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
function status(value: unknown): number | undefined {
  // StorageApiError.statusCode is a string in some SDK versions. Never parse message text.
  const n = typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599 ? n : undefined;
}

/** Reconstruct, rather than spread, across every trust/persistence boundary. */
export function readMediaDiagnostic(value: unknown): MediaSyncDiagnostic | null {
  const d = record(value);
  if (
    !MEDIA_SYNC_STAGES.includes(d.stage as MediaSyncStage) ||
    !MEDIA_SYNC_CODES.includes(d.code as MediaSyncCode)
  )
    return null;
  const httpStatus = status(d.httpStatus);
  return {
    stage: d.stage as MediaSyncStage,
    code: d.code as MediaSyncCode,
    ...(httpStatus === undefined ? {} : { httpStatus }),
  };
}

export function mediaDiagnostic(
  stage: MediaSyncStage,
  error?: unknown,
  fallback: MediaSyncCode = "unknown_error",
): MediaSyncDiagnostic {
  const e = record(error);
  let httpStatus = status(e.status) ?? status(e.statusCode);
  if (stage === "PREPARE_EXTRACTION") {
    // Extraction errors use structured fields only. Never read message/details/hint,
    // including through the generic network or TUS classifiers below.
    const structuredCode = typeof e.code === "string" ? e.code : undefined;
    const mapped =
      structuredCode === undefined ? undefined : EXTRACTION_DATABASE_CODES.get(structuredCode);
    const known = MEDIA_SYNC_CODES.includes(structuredCode as MediaSyncCode)
      ? (structuredCode as MediaSyncCode)
      : structuredCode === "42501"
        ? "permission_denied"
        : structuredCode === "23503" || structuredCode === "23505"
          ? "constraint_violation"
          : undefined;
    return {
      stage,
      code: mapped ?? known ?? (httpStatus === undefined ? fallback : "http_error"),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
  }
  // tus-js-client exposes status via its response wrapper; no URL/body is read.
  const response = record(e.originalResponse);
  if (httpStatus === undefined && typeof response.getStatus === "function") {
    try {
      httpStatus = status(response.getStatus.call(e.originalResponse));
    } catch {
      /* unavailable */
    }
  }
  let code = fallback;
  const original = record(e.originalError);
  const network = [e, original].some(
    (x) =>
      x.name === "AuthRetryableFetchError" ||
      x.name === "NetworkError" ||
      (x.name === "TypeError" &&
        ["Failed to fetch", "fetch failed", "Load failed", "Network request failed"].includes(
          x.message as string,
        )),
  );
  if (httpStatus !== undefined) code = "http_error";
  else if (network) code = "network_error";
  else if (e.code === "42501") code = "permission_denied";
  else if (["23503", "23505", "23514", "22003"].includes(e.code as string))
    code = "constraint_violation";
  else if (e.name === "AuthSessionMissingError") code = "session_missing";
  else if (e.__NEXT_ERROR_CODE === "E394") code = "unexpected_response";
  return { stage, code, ...(httpStatus === undefined ? {} : { httpStatus }) };
}

export function formatMediaDiagnostic(diagnostic: MediaSyncDiagnostic): string {
  const d = readMediaDiagnostic(diagnostic)!;
  return `${d.stage}:${d.code === "http_error" && d.httpStatus !== undefined ? `http_${d.httpStatus}` : d.code}${d.code !== "http_error" && d.httpStatus !== undefined ? ` (http_${d.httpStatus})` : ""}`;
}

/** Internal carrier; its message contains only the safe diagnostic, never the original error. */
export class MediaSyncError extends Error {
  constructor(public readonly diagnostic: MediaSyncDiagnostic) {
    super(formatMediaDiagnostic(diagnostic));
  }
}
