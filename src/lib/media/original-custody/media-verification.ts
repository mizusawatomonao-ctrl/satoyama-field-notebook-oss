import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

export async function hashBytes(
  stream: ReadableStream<Uint8Array>,
  expected: number,
  assertCurrent: () => void,
  write?: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
) {
  const hash = sha256.create();
  const reader = stream.getReader();
  let size = 0;
  try {
    for (;;) {
      assertCurrent();
      const { value, done } = await reader.read();
      assertCurrent();
      if (done) break;
      size += value.byteLength;
      if (size > expected) throw new Error("size_mismatch");
      hash.update(value);
      if (write) await write(new Uint8Array(value));
    }
    if (size !== expected) throw new Error("size_mismatch");
    return bytesToHex(hash.digest());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    hash.destroy();
  }
}

function boundedIccProfile(view: DataView, start: number, size: number) {
  const tagTableStart = 132;
  if (
    size < tagTableStart ||
    view.getUint32(start) !== size ||
    view.getUint32(start + 36) !== 0x61637370 // ICC profile signature, "acsp"
  )
    return false;

  const tagCount = view.getUint32(start + 128);
  const tagDataStart = tagTableStart + tagCount * 12;
  if (!tagCount || tagDataStart > size) return false;
  for (let entry = start + tagTableStart; entry < start + tagDataStart; entry += 12) {
    const offset = view.getUint32(entry + 4);
    const length = view.getUint32(entry + 8);
    if (offset < tagDataStart || !length || length > size - offset) return false;
  }
  return true;
}

// Inspect every chunk before decode to reject EXIF, XMP, animation and unsafe dimensions.
export function safeWebp(
  bytes: Uint8Array,
  maxEdge: number,
  { allowIccProfile = false }: { allowIccProfile?: boolean } = {},
) {
  if (bytes.length < 30) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (i: number) => String.fromCharCode(...bytes.subarray(i, i + 4));
  const u24 = (i: number) => bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16);
  if (tag(0) !== "RIFF" || dv.getUint32(4, true) !== bytes.length - 8 || tag(8) !== "WEBP")
    return false;
  const iccFlag = 0x20;
  const allowedFlags = 0x10 | (allowIccProfile ? iccFlag : 0);
  let iccChunkOffset: number | undefined;
  let hasIccProfile = false;
  let dimensions = false;
  let picture = false;
  for (let i = 12; i < bytes.length;) {
    if (bytes.length - i < 8) return false;
    const offset = i;
    const name = tag(i),
      size = dv.getUint32(i + 4, true),
      start = i + 8;
    i = start + size + (size % 2);
    if (i > bytes.length) return false;
    if (name === "VP8X") {
      if (
        start !== 20 ||
        size !== 10 ||
        (bytes[start] & ~allowedFlags) !== 0 ||
        u24(start + 4) >= maxEdge ||
        u24(start + 7) >= maxEdge
      )
        return false;
      dimensions = true;
      if (bytes[start] & iccFlag) iccChunkOffset = i;
    } else if (name === "ICCP") {
      // The ICC flag requires one ICCP chunk immediately after VP8X.
      if (offset !== iccChunkOffset || !boundedIccProfile(dv, start, size)) return false;
      hasIccProfile = true;
    } else if (name === "ALPH") {
      if (!dimensions || picture) return false;
    } else if (name === "VP8 " || name === "VP8L") {
      if (picture) return false;
      picture = true;
      if (name === "VP8 ") {
        if (
          size < 10 ||
          bytes[start + 3] !== 157 ||
          bytes[start + 4] !== 1 ||
          bytes[start + 5] !== 42 ||
          (dv.getUint16(start + 6, true) & 0x3fff) > maxEdge ||
          (dv.getUint16(start + 8, true) & 0x3fff) > maxEdge
        )
          return false;
      } else {
        if (size < 5 || bytes[start] !== 47) return false;
        const flags = dv.getUint32(start + 1, true);
        if ((flags & 0x3fff) >= maxEdge || ((flags >>> 14) & 0x3fff) >= maxEdge) return false;
      }
    } else {
      return false;
    }
  }
  return picture && (iccChunkOffset === undefined || hasIccProfile);
}
