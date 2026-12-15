import { z } from "zod";
import { ALLOWED_MIME_TYPES } from "../validate";

export const PREVIEW_MAX_BYTES = 768 * 1024;
export function ownerPreviewEnabled() {
  return typeof document === "undefined"
    ? process.env.V2_PREVIEW_ONLY_ENABLED === "true"
    : document.documentElement.dataset.ownerPreview === "true";
}
export const previewProfile = z.enum(["photo-webp-v1", "poster-webp-v1"]);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const dimension = z.number().int().min(1).max(1600);
export const previewIntent = z
  .strictObject({
    observationId: z.uuid(),
    mediaId: z.uuid(),
    operationId: z.uuid(),
    sourceId: z.uuid(),
    sourceMime: z.string().refine((mime) => ALLOWED_MIME_TYPES.includes(mime)),
    sourceSize: z
      .number()
      .int()
      .positive()
      .max(32 * 1024 * 1024),
    sourceSha: sha,
    profile: previewProfile,
    sha256: sha,
    size: z.number().int().positive().max(PREVIEW_MAX_BYTES),
    width: dimension,
    height: dimension,
    consent: z.literal("owner-preview-only"),
  })
  .refine(
    (v) =>
      v.sha256 !== v.sourceSha &&
      v.profile === (v.sourceMime.startsWith("video/") ? "poster-webp-v1" : "photo-webp-v1"),
  );
export type PreviewIntent = z.infer<typeof previewIntent>;
export const previewReceipt = z.strictObject({
  state: z.literal("preview_finalized"),
  mediaId: z.uuid(),
  operationId: z.uuid(),
  sourceId: z.uuid(),
  observationId: z.uuid(),
  profile: previewProfile,
  sha256: sha,
  size: z.number().int().positive().max(PREVIEW_MAX_BYTES),
  width: dimension,
  height: dimension,
  mime: z.literal("image/webp"),
  finalizedAt: z.iso.datetime({ offset: true }),
});
export type PreviewReceipt = z.infer<typeof previewReceipt>;
export function matchesPreview(receipt: PreviewReceipt, intent: PreviewIntent) {
  return (
    receipt.mediaId === intent.mediaId &&
    receipt.operationId === intent.operationId &&
    receipt.sourceId === intent.sourceId &&
    receipt.observationId === intent.observationId &&
    receipt.profile === intent.profile &&
    receipt.sha256 === intent.sha256 &&
    receipt.size === intent.size &&
    receipt.width === intent.width &&
    receipt.height === intent.height
  );
}
