import type { ExtractedMetadata } from "./types";

/** A usable pixel count, matching the server's positive integer domain. */
export function positiveDimension(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** ExifReader exposes scalar or single-element values. Descriptions are used
 * only when no value exists, and only a complete decimal integer is accepted.
 * Never recover an invalid value from a possibly rounded display description.
 */
export function dimensionFromTag(
  tag: { value?: unknown; description?: unknown } | undefined,
): number | null {
  let value = tag?.value ?? tag?.description;
  if (Array.isArray(value)) {
    if (value.length !== 1) return null;
    value = value[0];
  }
  if (typeof value === "string") {
    const decimal = value.trim();
    if (!/^[0-9]+$/.test(decimal)) return null;
    value = Number(decimal);
  }
  return positiveDimension(value);
}

/** Outbound-only compatibility for legacy dimension projections. Unknown or
 * unusable projections become null; raw evidence and all other fields survive.
 * This does not mutate the persisted extraction or re-read the original Blob.
 */
export function normalizeExtractionDimensions(
  extraction: ExtractedMetadata | null | undefined,
): ExtractedMetadata | null {
  if (extraction == null) return null;
  return {
    ...extraction,
    exif_width: positiveDimension(extraction.exif_width),
    exif_height: positiveDimension(extraction.exif_height),
  };
}
