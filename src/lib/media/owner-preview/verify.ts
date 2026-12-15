import { createHash } from "node:crypto";
import sharp from "sharp";
import { PREVIEW_MAX_BYTES } from "./contract";

// The canvas profiles render opaque WebP. Accept only a single VP8/VP8L
// bitstream. Reject metadata chunks, animation, unconsumed RIFF bytes and
// extension containers this profile does not generate.
export async function measurePreview(bytes: Buffer) {
  if (
    bytes.length < 21 ||
    bytes.length > PREVIEW_MAX_BYTES ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString("ascii", 8, 12) !== "WEBP" ||
    !["VP8 ", "VP8L"].includes(bytes.toString("ascii", 12, 16))
  )
    throw new Error("invalid_preview");
  const payload = bytes.readUInt32LE(16);
  if (20 + payload + (payload % 2) !== bytes.length) throw new Error("invalid_preview");
  const image = sharp(bytes, { limitInputPixels: 1600 * 1600, failOn: "warning" });
  const m = await image.metadata();
  if (
    m.format !== "webp" ||
    !m.width ||
    !m.height ||
    Math.max(m.width, m.height) > 1600 ||
    (m.pages ?? 1) !== 1 ||
    m.exif ||
    m.icc ||
    m.xmp ||
    m.iptc
  )
    throw new Error("invalid_preview");
  await image.raw().toBuffer(); // Decode every scanline before admission.
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    width: m.width,
    height: m.height,
  };
}

export async function readPreviewBody(request: Request, signal: AbortSignal) {
  if (
    request.headers.get("content-type") !== "image/webp" ||
    Number(request.headers.get("content-length")) > PREVIEW_MAX_BYTES
  )
    throw new Error("invalid_preview");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("missing_preview");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PREVIEW_MAX_BYTES) throw new Error("oversize_preview");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
