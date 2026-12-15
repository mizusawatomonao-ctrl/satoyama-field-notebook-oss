"use client";

import { installationRuntime } from "@/lib/installation/runtime";
import { generateLocalPhotoThumbnail } from "@/lib/media/image-derivatives";
import { generateVideoPoster } from "@/lib/media/video-poster";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "@/lib/media/derivatives";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import { namespacedRecordId, sameNamespace, type ActiveNamespace } from "@/lib/queue/db";
import type { LocalOriginal } from "./types";
import { getLocalOriginal, ownsOriginal, withVault } from "./vault";
import { V2_VAULT_MAX_BYTES } from "./v2-intake";

export type ThumbnailOriginal = Pick<
  LocalOriginal,
  | "local_id"
  | "received_via"
  | "received_at"
  | "original_filename"
  | "file_last_modified"
  | "mime_type"
  | "size_bytes"
  | "checksum_sha256"
>;

export class LocalThumbnailError extends Error {
  constructor(readonly reason: "original" | "display" | "cancelled") {
    super("local_thumbnail_unavailable");
  }
}

/** Fixed immutable fields only; verification timestamps are not image identity. */
export function thumbnailSource(o: ThumbnailOriginal): ThumbnailOriginal {
  return {
    local_id: o.local_id,
    received_via: o.received_via,
    received_at: o.received_at,
    original_filename: o.original_filename,
    file_last_modified: o.file_last_modified,
    mime_type: o.mime_type,
    size_bytes: o.size_bytes,
    checksum_sha256: o.checksum_sha256,
  };
}

// Queue metadata only. At most one full read/decoder/canvas is active, even
// when capture and several sync panels are visible. Cached previews have no custody authority.
const MAX_LOCAL_PREVIEW_BYTES = 256 * 1024;
let tail: Promise<void> = Promise.resolve();
export function readLocalThumbnail(
  owner: ActiveNamespace,
  expected: ThumbnailOriginal,
  visible: () => boolean,
  localContinuation = false,
): Promise<Blob> {
  const token = localContinuation
    ? installationRuntime.captureLocal(owner)
    : installationRuntime.capture(owner);
  const check = () => {
    if (
      !token ||
      !(localContinuation
        ? installationRuntime.isLocalCurrent(token)
        : installationRuntime.isCurrent(token)) ||
      !visible()
    )
      throw new LocalThumbnailError("cancelled");
  };
  const task = tail.then(async () => {
    check();
    if (
      owner.auth_kind !== "permanent" ||
      !/^(image|video)\//.test(expected.mime_type) ||
      expected.size_bytes < 1 ||
      expected.size_bytes > V2_VAULT_MAX_BYTES ||
      !expected.checksum_sha256
    )
      throw new LocalThumbnailError("original");
    const saved = await getLocalOriginal(owner, expected.local_id).catch(() => {
      throw new LocalThumbnailError("original");
    });
    check();
    if (
      !saved ||
      saved.original.verification_state !== "verified" ||
      JSON.stringify(thumbnailSource(saved.original)) !== JSON.stringify(thumbnailSource(expected))
    )
      throw new LocalThumbnailError("original");
    const cached = saved.thumbnail;
    if (
      cached?.version === IMAGE_DERIVATIVE_PROFILE_VERSION &&
      cached.sourceSha256 === expected.checksum_sha256 &&
      cached.blob instanceof Blob &&
      cached.blob.type === "image/jpeg" &&
      cached.blob.size > 0 &&
      cached.blob.size <= MAX_LOCAL_PREVIEW_BYTES
    )
      return cached.blob;
    const digest = await saved.blob
      .arrayBuffer()
      .then(sha256Hex)
      .catch(() => {
        throw new LocalThumbnailError("original");
      });
    if (digest !== expected.checksum_sha256) throw new LocalThumbnailError("original");
    check();
    const blob = await (
      expected.mime_type.startsWith("video/")
        ? generateVideoPoster(saved.blob)
        : generateLocalPhotoThumbnail(saved.blob)
    ).catch(() => {
      throw new LocalThumbnailError("display");
    });
    check();
    if (blob.type !== "image/jpeg" || blob.size < 1 || blob.size > MAX_LOCAL_PREVIEW_BYTES)
      throw new LocalThumbnailError("display");
    await persistThumbnail(owner, expected, digest, blob, check).catch(() => {});
    check();
    return blob;
  });
  tail = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

async function persistThumbnail(
  owner: ActiveNamespace,
  expected: ThumbnailOriginal,
  digest: string,
  blob: Blob,
  check: () => void,
) {
  await withVault(owner, "SAVE_FAILED", async (db, namespace) => {
    const id = namespacedRecordId(namespace, expected.local_id);
    await db.transaction("rw", db.local_originals, db.original_blobs, async () => {
      const original = await db.local_originals.get(id);
      const binary = await db.original_blobs.get(id);
      check();
      if (
        !original ||
        !binary ||
        !ownsOriginal(original, namespace) ||
        !sameNamespace(binary, namespace) ||
        original.verification_state !== "verified" ||
        JSON.stringify(thumbnailSource(original)) !== JSON.stringify(thumbnailSource(expected)) ||
        binary.blob.size !== original.size_bytes ||
        binary.blob.type !== original.mime_type
      )
        return;
      await db.original_blobs.update(id, {
        thumbnail: { version: IMAGE_DERIVATIVE_PROFILE_VERSION, sourceSha256: digest, blob },
      });
    });
  });
}
