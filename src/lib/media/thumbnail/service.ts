import "server-only";
import { privateHeaders, refusal, UUID } from "../delivery/protocol";
import type { createUploadDb } from "../native-v2/db";
import type { createUploadIdentityVerifier } from "../native-v2/identity";
import type { UploadIdentity } from "../native-v2/protocol";
import type { createThumbnailStorage } from "./prepare";

type ThumbnailDependencies = {
  verify: ReturnType<typeof createUploadIdentityVerifier>;
  allowsAccount(subject: string): boolean;
  db: Pick<ReturnType<typeof createUploadDb>, "thumbnailSource" | "registerThumbnail">;
  storage: ReturnType<typeof createThumbnailStorage>;
};

const maxConcurrentBuilds = 2;
const activeBuilds = new Set<string>();

export async function ensureThumbnail(
  request: Request,
  mediaId: string,
  deps: ThumbnailDependencies,
) {
  if (
    request.method !== "POST" ||
    !UUID.test(mediaId) ||
    new URL(request.url).search ||
    ![null, "same-origin"].includes(request.headers.get("sec-fetch-site"))
  )
    return refusal(400);

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
  const ready = () => new Response(null, { status: 204, headers: privateHeaders() });
  try {
    // Node-backed route handlers can expose an empty POST as a stream.
    // Accept EOF only, with at most one read and no buffering.
    if (request.body) {
      const reader = request.body.getReader();
      const cancel = () => void reader.cancel().catch(() => {});
      signal.addEventListener("abort", cancel, { once: true });
      try {
        signal.throwIfAborted();
        const first = await reader.read();
        signal.throwIfAborted();
        if (!first.done) return refusal(400);
      } finally {
        signal.removeEventListener("abort", cancel);
        cancel();
        reader.releaseLock();
      }
    }
    const identity = await deps.verify(request, signal);
    if (identity.anonymous || !identity.authSessionId || !deps.allowsAccount(identity.subject))
      return refusal();
    const sameIdentity = (current: UploadIdentity) =>
      current.subject === identity.subject &&
      current.binding === identity.binding &&
      current.authSessionId === identity.authSessionId &&
      current.expiresAt === identity.expiresAt &&
      !current.anonymous;
    const source = await deps.db.thumbnailSource(identity, mediaId, signal);
    signal.throwIfAborted();
    if (source.ready) return ready();
    if (activeBuilds.size >= maxConcurrentBuilds || activeBuilds.has(mediaId)) return refusal(503);
    activeBuilds.add(mediaId);
    try {
      const thumbnail = await deps.storage.prepare(source, signal);
      const current = await deps.verify(request, signal);
      if (!sameIdentity(current)) return refusal();
      const beforeWrite = await deps.db.thumbnailSource(current, mediaId, signal);
      if (beforeWrite.ready) return ready();
      if (
        beforeWrite.originalPath !== source.originalPath ||
        beforeWrite.originalSha !== source.originalSha ||
        beforeWrite.originalSize !== source.originalSize ||
        beforeWrite.originalMime !== source.originalMime ||
        beforeWrite.thumbnailPath !== source.thumbnailPath
      )
        return refusal();
      signal.throwIfAborted();
      await deps.storage.store(source, thumbnail, signal);
      const finalIdentity = await deps.verify(request, signal);
      if (!sameIdentity(finalIdentity)) return refusal();
      await deps.db.registerThumbnail(
        finalIdentity,
        mediaId,
        source.thumbnailPath,
        thumbnail.evidence,
        signal,
      );
      return ready();
    } finally {
      activeBuilds.delete(mediaId);
    }
  } catch {
    return refusal();
  }
}
