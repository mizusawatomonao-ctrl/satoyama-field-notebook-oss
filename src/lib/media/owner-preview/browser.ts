"use client";

import { generateImageDerivatives } from "../image-derivatives";
import { generateVideoPoster } from "../video-poster";
import { NativeMediaContext } from "../native-v2/browser";
import { originalDigest } from "../native-v2/operation";
import type { OriginalReceipt } from "@/lib/original-vault/types";
import { previewIntent, previewReceipt, matchesPreview, type PreviewIntent } from "./contract";
type Source = OriginalReceipt & { size_bytes: number; checksum_sha256: string };

// Chromium may wrap its opaque canvas output in VP8X and attach an ICC
// profile. Keep just the single newly encoded frame in a simple WebP container.
async function stripCanvasProfile(encoded: Blob) {
  const bytes = await encoded.arrayBuffer(),
    view = new DataView(bytes);
  const tag = (n: number) => String.fromCharCode(...new Uint8Array(bytes, n, 4));
  if (
    bytes.byteLength < 20 ||
    tag(0) !== "RIFF" ||
    tag(8) !== "WEBP" ||
    view.getUint32(4, true) !== bytes.byteLength - 8
  )
    throw new Error("invalid_canvas_preview");
  let frame: ArrayBuffer | undefined;
  for (let offset = 12; offset < bytes.byteLength;) {
    const kind = tag(offset),
      size = view.getUint32(offset + 4, true);
    const end = offset + 8 + size + (size % 2);
    if (end > bytes.byteLength) throw new Error("invalid_canvas_preview");
    if (kind === "VP8 " || kind === "VP8L") {
      if (frame) throw new Error("multiple_canvas_frames");
      frame = bytes.slice(offset, end);
    } else if (kind !== "VP8X" && kind !== "ICCP") throw new Error("unexpected_canvas_chunk");
    offset = end;
  }
  if (!frame) throw new Error("missing_canvas_frame");
  const header = bytes.slice(0, 12);
  new DataView(header).setUint32(4, frame.byteLength + 4, true);
  return new Blob([header, frame], { type: "image/webp" });
}

export async function generateOwnerPreview(
  blob: Blob,
  source: Source,
  observationId: string,
  mediaId: string,
  operationId: string,
) {
  if (
    blob.type !== source.mime_type ||
    blob.size !== source.size_bytes ||
    (await originalDigest(blob)) !== source.checksum_sha256
  )
    throw new Error("original_proof_mismatch");
  const video = blob.type.startsWith("video/");
  const pixels = video ? await generateVideoPoster(blob) : blob;
  const [image] = await generateImageDerivatives(pixels, ["preview"]);
  const still = await stripCanvasProfile(image.blob);
  const intent = previewIntent.parse({
    observationId,
    mediaId,
    operationId,
    sourceId: source.local_id,
    sourceMime: source.mime_type,
    sourceSize: source.size_bytes,
    sourceSha: source.checksum_sha256,
    profile: video ? "poster-webp-v1" : "photo-webp-v1",
    sha256: await originalDigest(still),
    size: still.size,
    width: image.width,
    height: image.height,
    consent: "owner-preview-only",
  });
  return { intent, blob: still };
}

export async function dispatchOwnerPreview(
  context: NativeMediaContext,
  intent: PreviewIntent,
  preview?: Blob,
) {
  previewIntent.parse(intent);
  if (
    preview &&
    (preview.type !== "image/webp" ||
      preview.size !== intent.size ||
      (await originalDigest(preview)) !== intent.sha256)
  )
    throw new Error("preview_identity_mismatch");
  const headers = await context.headers();
  context.assertCurrent();
  const response = await fetch(
    "/api/media/owner-preview?observation=" +
      intent.observationId +
      (preview ? "" : "&action=inspect"),
    {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: context.signal,
      headers: {
        ...headers,
        "x-preview-intent": JSON.stringify(intent),
        ...(preview ? { "Content-Type": "image/webp" } : {}),
      },
      body: preview,
    },
  );
  if (!response.ok) throw new Error("preview_uncertain");
  const receipt = previewReceipt.parse(await response.json());
  context.assertCurrent();
  if (!matchesPreview(receipt, intent)) throw new Error("preview_uncertain");
  return receipt;
}
