import "server-only";

const MAX_BYTES = 128 * 1024;
const MAX_ENTRIES = 64;
const LIFETIME_MS = 60_000;

type CacheEntry = { bytes: Uint8Array<ArrayBuffer>; expires: number; etag: string | null };
const cached = new Map<string, CacheEntry>();

export function getCachedThumbnail(key: string): Response | undefined {
  const entry = cached.get(key);
  if (!entry) return;
  cached.delete(key);
  if (entry.expires <= Date.now()) return;
  cached.set(key, entry);
  return new Response(entry.bytes, {
    headers: {
      "Content-Type": "image/webp",
      "Content-Length": String(entry.bytes.byteLength),
      ...(entry.etag ? { ETag: entry.etag } : {}),
    },
  });
}

/** Collect the already-authorized stream as it is consumed. Prepare never pulls bytes. */
export function cacheThumbnailWhileReading(key: string, response: Response): Response {
  const size = Number(response.headers.get("content-length"));
  if (
    !response.body ||
    response.status !== 200 ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_BYTES ||
    response.headers.get("content-type") !== "image/webp" ||
    response.headers.has("content-range") ||
    ![null, "identity"].includes(response.headers.get("content-encoding"))
  )
    return response;

  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            if (offset === size) {
              if (!cached.has(key) && cached.size >= MAX_ENTRIES)
                cached.delete(cached.keys().next().value!);
              cached.set(key, {
                bytes,
                expires: Date.now() + LIFETIME_MS,
                etag: response.headers.get("etag"),
              });
            }
            reader.releaseLock();
            controller.close();
            return;
          }
          const end = offset + chunk.value.byteLength;
          if (end <= size) bytes.set(chunk.value, offset);
          offset = end;
          controller.enqueue(chunk.value);
        } catch (error) {
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel() {
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { status: response.status, headers: response.headers });
}
