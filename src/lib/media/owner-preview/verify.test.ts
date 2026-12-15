import { createHash } from "node:crypto";
import sharp from "sharp";
import { expect, it } from "vitest";
import { measurePreview, readPreviewBody } from "./verify";
import { PREVIEW_MAX_BYTES, previewIntent } from "./contract";

async function sample(width = 40) {
  return sharp({ create: { width, height: 16, channels: 3, background: "#327f62" } })
    .webp()
    .toBuffer();
}
it("fully decodes one opaque still and measures immutable input", async () => {
  const bytes = await sample(),
    original = Buffer.from(bytes);
  expect(await measurePreview(bytes)).toEqual({
    width: 40,
    height: 16,
    size: bytes.length,
    sha256: createHash("sha256").update(original).digest("hex"),
  });
  expect(bytes).toEqual(original);
});
it("refuses EXIF, multiple frames, unsupported container data, oversize dimensions and invalid pixels", async () => {
  const bytes = await sample();
  const withExif = await sharp(bytes)
    .withExif({ IFD0: { Artist: "fixture" } })
    .webp()
    .toBuffer();
  const animated = await sharp(Buffer.concat([Buffer.alloc(12), Buffer.alloc(12, 255)]), {
    raw: { width: 2, height: 4, pageHeight: 2, channels: 3 },
  })
    .webp({ delay: [100, 100] })
    .toBuffer();
  for (const invalid of [
    withExif,
    animated,
    await sample(1601),
    Buffer.concat([bytes, Buffer.from([0])]),
    await sharp(bytes).png().toBuffer(),
    bytes.subarray(0, 26),
    Buffer.alloc(PREVIEW_MAX_BYTES + 1),
  ]) {
    await expect(measurePreview(invalid)).rejects.toThrow();
  }
});
it("enforces wire MIME and the actual request byte limit without Content-Length", async () => {
  for (const [mime, body] of [
    ["image/webp", new Uint8Array(PREVIEW_MAX_BYTES + 1)],
    ["video/mp4", new Uint8Array(8)],
  ] as const) {
    await expect(
      readPreviewBody(
        new Request("http://local", { method: "POST", headers: { "Content-Type": mime }, body }),
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  }
});
it("rejects an original digest supplied as the preview digest", () => {
  const id = crypto.randomUUID(),
    sha = "ab".repeat(32);
  expect(
    previewIntent.safeParse({
      observationId: id,
      mediaId: id,
      operationId: id,
      sourceId: id,
      sourceSize: 23,
      sourceMime: "image/webp",
      sourceSha: sha,
      sha256: sha,
      profile: "photo-webp-v1",
      size: 23,
      width: 1,
      height: 1,
      consent: "owner-preview-only",
    }).success,
  ).toBe(false);
});
