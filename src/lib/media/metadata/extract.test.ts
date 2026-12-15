import { execFileSync } from "node:child_process";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { buildJpeg } from "../../../../tests/fixtures/jpeg-exif";
import { extractFromBuffer, isHeic } from "./extract";

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

describe("extractFromBuffer (exifreader adapter)", () => {
  it("reads external JPEG metadata with the C CLI's Node bundle and still rejects unreadable bytes", async () => {
    const bundle = await build({
      entryPoints: [path.resolve("src/lib/media/metadata/extract.ts")],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      packages: "external",
    });
    const dated = Array.from(buildJpeg({ dateTimeOriginal: "2026:08:23 10:00:39" }));
    const stripped = Array.from(buildJpeg(null));
    // Use Node's import implementation, outside the Vitest module runner.
    const output = execFileSync(process.execPath, ["--input-type=module", "-"], {
      encoding: "utf8",
      input: `
        import assert from "node:assert/strict";
        import { createRequire } from "node:module";
        const entry = { exports: {} };
        new Function("require", "module", "exports", ${JSON.stringify(bundle.outputFiles[0].text)})(
          createRequire(import.meta.url), entry, entry.exports,
        );
        const read = (bytes) => entry.exports.extractMetadataTags({
          buffer: Uint8Array.from(bytes).buffer, filename: null, lastModified: null, strict: true,
        });
        const dated = await read(${JSON.stringify(dated)});
        const stripped = await read(${JSON.stringify(stripped)});
        await assert.rejects(() => read(new TextEncoder().encode("not a jpeg")));
        console.log(JSON.stringify({ dated, stripped }));
      `,
    });
    const { dated: datedMetadata, stripped: strippedMetadata } = JSON.parse(output);
    expect(datedMetadata).toMatchObject({ datetime_original_raw: "2026:08:23 10:00:39" });
    expect(strippedMetadata).toMatchObject({
      datetime_original_raw: null,
      exif_width: 1,
      exif_height: 1,
    });
  });

  it("reads DateTimeOriginal, OffsetTimeOriginal, GPS, camera and lens facts from a real EXIF block", async () => {
    const jpeg = buildJpeg({
      dateTimeOriginal: "2026:08:23 10:00:39",
      offsetTimeOriginal: "+09:00",
      gps: { lat: 35.8565, lon: 139.3243, alt: 120.5 },
      make: "OPPO",
      model: "OPPO Reno A",
      focalLengthMm: 3.99,
      fNumber: 1.7,
      width: 3456,
      height: 4608,
    });
    const meta = await extractFromBuffer({
      buffer: toArrayBuffer(jpeg),
      filename: "IMG20260823100039.jpg",
      lastModified: Date.UTC(2026, 8, 1),
    });
    expect(meta.extractor).toBe("client/exifreader");
    expect(meta.extractor_version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(meta.datetime_original_raw).toBe("2026:08:23 10:00:39");
    expect(meta.offset_time_original_raw).toBe("+09:00");
    expect(meta.gps_latitude).toBeCloseTo(35.8565, 3);
    expect(meta.gps_longitude).toBeCloseTo(139.3243, 3);
    expect(meta.gps_altitude_m).toBeCloseTo(120.5, 1);
    expect(meta.make).toBe("OPPO");
    expect(meta.model).toBe("OPPO Reno A");
    expect(meta.focal_length_mm).toBeCloseTo(3.99, 2);
    expect(meta.f_number).toBeCloseTo(1.7, 2);
    expect(meta.exif_width).toBe(3456);
    expect(meta.exif_height).toBe(4608);
    expect(meta.filename_datetime_raw).toBe("20260823100039");
    expect(meta.filename_pattern).toBe("img_yyyymmddhhmmss");
    expect(meta.file_last_modified).toBe("2026-09-01T00:00:00.000Z");
    expect(meta.checksum_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(meta.raw_tags)).toContain("DateTimeOriginal");
    expect(Object.keys(meta.raw_tags)).not.toContain("MakerNote");
  });

  it("a stripped file yields no EXIF evidence but still a filename candidate and checksum", async () => {
    const meta = await extractFromBuffer({
      buffer: toArrayBuffer(buildJpeg(null)),
      filename: "IMG20260823100039.jpg",
      lastModified: null,
    });
    expect(meta.datetime_original_raw).toBeNull();
    expect(meta.gps_latitude).toBeNull();
    expect(meta.filename_datetime_raw).toBe("20260823100039");
    expect(meta.file_last_modified).toBeNull();
    expect(meta.raw_tags).toEqual({});
    expect(meta.exif_width).toBe(1);
    expect(meta.exif_height).toBe(1);
    expect(meta.checksum_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("zero EXIF dimensions fall back to the JPEG header without rewriting raw evidence", async () => {
    const meta = await extractFromBuffer({
      buffer: toArrayBuffer(buildJpeg({ width: 0, height: 0 })),
      filename: null,
      lastModified: null,
    });
    expect(meta.exif_width).toBe(1);
    expect(meta.exif_height).toBe(1);
    expect(meta.raw_tags.PixelXDimension).toBe("0");
    expect(meta.raw_tags.PixelYDimension).toBe("0");
  });

  it("non-image bytes do not throw", async () => {
    const meta = await extractFromBuffer({
      buffer: new TextEncoder().encode("not a jpeg").buffer as ArrayBuffer,
      filename: "notes.txt",
      lastModified: null,
    });
    expect(meta.datetime_original_raw).toBeNull();
    expect(meta.exif_width).toBeNull();
    expect(meta.exif_height).toBeNull();
  });

  it("detects HEIC by type or extension", () => {
    expect(isHeic({ type: "image/heic", name: "x.jpg" })).toBe(true);
    expect(isHeic({ type: "", name: "IMG_0001.HEIC" })).toBe(true);
    expect(isHeic({ type: "image/jpeg", name: "IMG_0001.jpg" })).toBe(false);
  });
});
