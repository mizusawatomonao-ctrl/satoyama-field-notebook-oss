/**
 * Media validation shared by the client (before queueing) and the server
 * (before issuing a storage path). Limits are configuration, not constants:
 * the effective per-file ceiling comes from MEDIA_MAX_BYTES (server) and is
 * mirrored to the client through NEXT_PUBLIC_MEDIA_MAX_BYTES; the default is
 * the verified project-wide Storage limit (50 MB). Nothing hard-codes 200 MB.
 */

export const IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;
export const VIDEO_MIME_TYPES = ["video/mp4", "video/webm"] as const;
export const ALLOWED_MIME_TYPES: readonly string[] = [...IMAGE_MIME_TYPES, ...VIDEO_MIME_TYPES];

/** Supabase Storage: standard upload up to 6 MB, resumable (TUS) above. */
export const DIRECT_UPLOAD_MAX_BYTES = 6 * 1024 * 1024;
/** TUS chunk size required by Supabase Storage. */
export const TUS_CHUNK_BYTES = 6 * 1024 * 1024;

/** Verified project-wide Storage cap (local config.toml 50MiB; Free plan 50 MB). */
export const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

export function resolveMediaMaxBytes(raw: string | undefined): number {
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MEDIA_MAX_BYTES;
}

export type MediaKind = "image" | "video";

export function mediaKindOf(mime: string): MediaKind | null {
  if ((IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return "image";
  if ((VIDEO_MIME_TYPES as readonly string[]).includes(mime)) return "video";
  return null;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

export function extensionFor(mime: string): string {
  return EXTENSIONS[mime] ?? "bin";
}

export type MediaValidation =
  | { ok: true; kind: MediaKind }
  | { ok: false; reason: "unsupported_type" | "too_large" | "empty"; message: string };

export function validateMedia(mime: string, sizeBytes: number, maxBytes: number): MediaValidation {
  const kind = mediaKindOf(mime);
  if (!kind) {
    return {
      ok: false,
      reason: "unsupported_type",
      message: `対応していないファイル形式です（${mime || "不明"}）。JPEG/PNG/WebP/HEIC、MP4/WebM のみ添付できます。`,
    };
  }
  if (!(sizeBytes > 0)) {
    return { ok: false, reason: "empty", message: "空のファイルは添付できません。" };
  }
  if (sizeBytes > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      message: `ファイルが大きすぎます（${formatBytes(sizeBytes)}）。上限は ${formatBytes(maxBytes)} です。`,
    };
  }
  return { ok: true, kind };
}

export function uploadStrategyFor(sizeBytes: number): "direct" | "resumable" {
  return sizeBytes > DIRECT_UPLOAD_MAX_BYTES ? "resumable" : "direct";
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** Server-generated object key; the first segment must be the owner id (storage RLS). */
export function buildStoragePath(
  ownerId: string,
  observationId: string,
  clientSyncId: string,
  mime: string,
): string {
  return `${ownerId}/observations/${observationId}/${clientSyncId}.${extensionFor(mime)}`;
}
