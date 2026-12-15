import type { z } from "zod";

// These are schema field names, never values supplied by a caller. In particular,
// raw_tags record keys can contain private text and must not be echoed.
const mediaFields = new Set([
  "client_sync_id",
  "observation_id",
  "mime_type",
  "size_bytes",
  "original_filename",
  "device_file_time",
  "display_order",
  "media_role",
  "evidence_kind",
  "source_media_asset_id",
  "captured_at",
  "captured_at_source",
  "width",
  "height",
  "duration_ms",
  "extraction",
]);
const extractionFields = new Set([
  "extractor",
  "extractor_version",
  "datetime_original_raw",
  "offset_time_original_raw",
  "subsec_time_original_raw",
  "gps_latitude",
  "gps_longitude",
  "gps_altitude_m",
  "gps_img_direction",
  "make",
  "model",
  "focal_length_mm",
  "f_number",
  "exif_width",
  "exif_height",
  "orientation",
  "file_last_modified",
  "filename_datetime_raw",
  "filename_pattern",
  "filename_time_basis",
  "raw_tags",
  "checksum_sha256",
]);
const codes = new Set([
  "invalid_type",
  "too_big",
  "too_small",
  "invalid_format",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "invalid_value",
  "custom",
]);
const MAX_ISSUES = 8;

function safePath(path: PropertyKey[]): string {
  const first = path[0];
  if (typeof first !== "string" || !mediaFields.has(first)) return "media";
  if (first !== "extraction") return first;
  const second = path[1];
  return typeof second === "string" && extractionFields.has(second)
    ? `extraction.${second}`
    : "extraction";
}

/** Only fixed labels cross the action/queue boundary; no issue messages, input,
 * nested errors, filenames, GPS values, timestamps, identifiers or raw tag keys.
 * Bounded even when validation produces many issues. No logging side effects.
 */
export function mediaValidationMessage(issues: readonly z.core.$ZodIssue[]): string {
  const details = issues.slice(0, MAX_ISSUES).map((issue) => {
    const code = codes.has(issue.code) ? issue.code : "invalid";
    return `${safePath(issue.path)}:${code}`;
  });
  if (issues.length > MAX_ISSUES) details.push("more");
  return `メディア情報が不正です [prepareMediaUpload.schema: ${details.join(", ") || "media:invalid"}]`;
}

/** Accept only the existing fixed schema vocabulary, not arbitrary server/error text. */
export function safeMediaValidationMessage(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1000) return null;
  const prefix = "メディア情報が不正です [prepareMediaUpload.schema: ";
  if (!value.startsWith(prefix) || !value.endsWith("]")) return null;
  const details = value.slice(prefix.length, -1).split(", ");
  if (!details.length || details.length > MAX_ISSUES + 1) return null;
  const valid = details.every((detail, index) => {
    if (detail === "more") return index === MAX_ISSUES;
    const [path, code, extra] = detail.split(":");
    if (extra !== undefined || !(codes.has(code) || code === "invalid")) return false;
    return (
      path === "media" ||
      mediaFields.has(path) ||
      (path.startsWith("extraction.") && extractionFields.has(path.slice("extraction.".length)))
    );
  });
  return valid ? `${prefix}${details.join(", ")}]` : null;
}
