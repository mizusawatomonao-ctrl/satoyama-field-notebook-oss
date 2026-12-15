import { describe, expect, it } from "vitest";
import { serializeExtractionEvidence, type EscapedEvidenceText } from "./evidence-serialization";
import { extractFromBuffer } from "./extract";
import { buildJpeg } from "../../../../tests/fixtures/jpeg-exif";

function decode(value: EscapedEvidenceText): string {
  expect(value.encoding).toBe("utf16-code-units-hex-v1");
  return value.value
    .match(/.{4}/g)!
    .map((unit) => String.fromCharCode(parseInt(unit, 16)))
    .join("");
}

describe("PostgreSQL-safe raw evidence serialization", () => {
  it.each(["GPS\u0000", "\u0000", "before\uD800after", "\uDC00", "\uD800\uD800", "日本語😀\u0000"])(
    "preserves incompatible UTF-16 exactly in a tagged representation (%j)",
    (source) => {
      const local = Object.freeze({ raw_tags: Object.freeze({ GPSProcessingMethod: source }) });
      const outbound = serializeExtractionEvidence(local);
      expect(local.raw_tags.GPSProcessingMethod).toBe(source);
      expect(outbound.raw_tags).not.toBe(local.raw_tags);
      expect(decode(outbound.raw_tags.GPSProcessingMethod as EscapedEvidenceText)).toBe(source);
      expect(JSON.parse(JSON.stringify(outbound))).toEqual(outbound);
      expect(JSON.stringify(outbound)).not.toMatch(
        /\\u(?:0000|d[89ab][0-9a-f]{2}|d[cdef][0-9a-f]{2})/i,
      );
    },
  );

  it("leaves ordinary strings, literal escapes, emoji, whitespace and numbers unchanged", () => {
    const raw_tags = {
      Make: "  日本語 camera  ",
      Model: "😀",
      Software: "literal \\u0000",
      GPSProcessingMethod: "utf16-code-units-hex-v1",
      Orientation: 1,
    };
    expect(serializeExtractionEvidence({ raw_tags }).raw_tags).toEqual(raw_tags);
    const encoded = serializeExtractionEvidence({ raw_tags: { Software: "\u0000" } }).raw_tags
      .Software;
    expect(encoded).not.toEqual("\\u0000");
    expect(encoded).not.toEqual(JSON.stringify(encoded));
  });

  it("does not truncate or delete tags, or modify other extraction fields", () => {
    const raw_tags = Object.fromEntries(
      Array.from({ length: 34 }, (_, i) => [`tag${i}`, "\u0000".repeat(200)]),
    );
    const extraction = Object.freeze({
      raw_tags: Object.freeze(raw_tags),
      checksum_sha256: "a".repeat(64),
      make: "Camera",
      model: "Model",
      datetime_original_raw: "synthetic\u0000",
      focal_length_mm: 3.99,
      f_number: 1.7,
      exif_width: 4608,
      exif_height: 3456,
    });
    const outbound = serializeExtractionEvidence(extraction);
    expect({ ...outbound, raw_tags: extraction.raw_tags }).toEqual(extraction);
    expect(Object.keys(outbound.raw_tags)).toEqual(Object.keys(raw_tags));
    for (const key of Object.keys(raw_tags))
      expect(decode(outbound.raw_tags[key] as EscapedEvidenceText)).toBe(raw_tags[key]);
  });

  it("serializes actual synthetic GPSProcessingMethod output without changing checksum or JPEG bytes", async () => {
    const jpeg = buildJpeg({ gpsProcessingMethod: "GPS\u0000", make: "Synthetic" });
    const before = Buffer.from(jpeg);
    const buffer = jpeg.buffer.slice(
      jpeg.byteOffset,
      jpeg.byteOffset + jpeg.byteLength,
    ) as ArrayBuffer;
    const local = await extractFromBuffer({ buffer, filename: null, lastModified: null });
    expect(local.raw_tags.GPSProcessingMethod).toBe("GPS\u0000");
    const outbound = serializeExtractionEvidence(local);
    expect(decode(outbound.raw_tags.GPSProcessingMethod as EscapedEvidenceText)).toBe("GPS\u0000");
    expect(outbound.checksum_sha256).toBe(local.checksum_sha256);
    expect(jpeg).toEqual(before);
  });
});
