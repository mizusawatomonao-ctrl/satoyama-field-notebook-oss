import "server-only";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { extractVideoFrame } from "./video";
import { THUMBNAIL_MAX_EDGE, THUMBNAIL_WEBP_QUALITY } from "../derivatives";
import { THUMBNAIL_MAX_BYTES, type ThumbnailSource } from "./contract";

const badImage = () => new Error("native_v2_thumbnail_unavailable");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function verifyImage(
  response: Response,
  expected: { size: number; mime: string; sha: string },
  signal: AbortSignal,
): Promise<Buffer> {
  const reader = response.body?.getReader();
  try {
    if (
      !reader ||
      response.status !== 200 ||
      Number(response.headers.get("content-length")) !== expected.size ||
      response.headers.get("content-type")?.split(";")[0].trim() !== expected.mime ||
      response.headers.has("content-range") ||
      ![null, "identity"].includes(response.headers.get("content-encoding"))
    )
      throw badImage();

    const bytes = Buffer.allocUnsafe(expected.size);
    let offset = 0;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > bytes.length) throw badImage();
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    if (offset !== bytes.length || sha256(bytes) !== expected.sha) throw badImage();
    return bytes;
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

export async function prepareThumbnail(bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const { data, info } = await sharp(bytes, { limitInputPixels: 64_000_000, failOn: "warning" })
    .rotate()
    .resize(THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: THUMBNAIL_WEBP_QUALITY })
    .toBuffer({ resolveWithObject: true });
  signal.throwIfAborted();
  if (data.byteLength < 1 || data.byteLength > THUMBNAIL_MAX_BYTES) throw badImage();
  return {
    data: new Uint8Array(data),
    evidence: { width: info.width, height: info.height, size: info.size, sha256: sha256(data) },
  };
}

/** Server-only PUT-equivalent creation. Duplicate or unknown writes are reconciled by exact GET. */
export function createThumbnailStorage(projectUrl: string, key: string, transport = fetch) {
  const base = new URL(projectUrl);
  if (
    !key ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password ||
    (base.protocol !== "https:" &&
      !(base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname)))
  )
    throw badImage();

  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Accept-Encoding": "identity" };
  function request(path: string, init: RequestInit) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return transport(`${base.origin}/storage/v1/object/${encoded}`, {
      ...init,
      cache: "no-store",
      redirect: "error",
    });
  }
  return {
    async prepare(source: ThumbnailSource, signal: AbortSignal) {
      const response = await request(`authenticated/v2-media/${source.originalPath}`, {
        headers,
        signal,
      });
      const original = await verifyImage(
        response,
        {
          size: source.originalSize,
          mime: source.originalMime,
          sha: source.originalSha,
        },
        signal,
      );
      const pixels = source.originalMime.startsWith("video/")
        ? await extractVideoFrame(original, source.originalMime, signal)
        : original;
      return prepareThumbnail(pixels, signal);
    },
    async store(
      source: ThumbnailSource,
      thumbnail: Awaited<ReturnType<typeof prepareThumbnail>>,
      signal: AbortSignal,
    ) {
      const path = `v2-media/${source.thumbnailPath}`;
      const { data, evidence } = thumbnail;
      const outcome = await request(path, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "image/webp",
          "Cache-Control": "no-store",
          "x-upsert": "false",
          "x-metadata": Buffer.from(JSON.stringify({ sha256: evidence.sha256 })).toString("base64"),
        },
        body: data,
        signal,
      }).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof TypeError) return undefined;
        throw error;
      });
      await outcome?.body?.cancel().catch(() => {});
      const response = await request(`authenticated/${path}`, { headers, signal });
      await verifyImage(
        response,
        {
          size: evidence.size,
          mime: "image/webp",
          sha: evidence.sha256,
        },
        signal,
      );
    },
  };
}
