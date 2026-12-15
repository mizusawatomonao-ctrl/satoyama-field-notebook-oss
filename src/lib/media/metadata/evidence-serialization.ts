/** JSONB cannot represent NUL or lone UTF-16 surrogates. Valid surrogate pairs
 * (including emoji) are not matched in Unicode mode and stay unchanged. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/** An object cannot collide with an original tag value (always string/number).
 * Each four hex digits preserves one JS UTF-16 code unit, including lone
 * surrogates. Decode in groups of four with String.fromCharCode(parseInt(unit, 16)).
 * Hex bounds expansion to 4x rather than 6x for JSON escapes; no evidence is cut.
 */
export type EscapedEvidenceText = {
  encoding: "utf16-code-units-hex-v1";
  value: string;
};
export type StoredRawTags = Record<string, string | number | EscapedEvidenceText>;

/** Apply only after input validation, on the server insert copy. The local
 * extraction, checksum, projections and immutable original are never changed.
 * Other text columns keep their existing validation/DB constraints: this does
 * not rewrite camera/time projections or bypass failures in those columns.
 */
export function serializeExtractionEvidence<
  T extends { raw_tags: Record<string, string | number> },
>(extraction: T): Omit<T, "raw_tags"> & { raw_tags: StoredRawTags } {
  const raw_tags = Object.fromEntries(
    Object.entries(extraction.raw_tags).map(([key, value]) => [
      key,
      typeof value === "string" && (value.includes("\u0000") || LONE_SURROGATE.test(value))
        ? {
            encoding: "utf16-code-units-hex-v1" as const,
            value: value
              .split("")
              .map((unit) => unit.charCodeAt(0).toString(16).padStart(4, "0"))
              .join(""),
          }
        : value,
    ]),
  );
  return { ...extraction, raw_tags };
}
