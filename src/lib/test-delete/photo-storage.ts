import "server-only";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { verifyImage, prepareThumbnail } from "../media/thumbnail/prepare";
import { extractVideoFrame } from "../media/thumbnail/video";

const file = z.object({ bucket: z.literal("v2-media"), path: z.string().min(1) });
export const photoManifest = z.object({
  kind: z.literal("t0_photo"),
  media_id: z.uuid(),
  observation_id: z.uuid(),
  original: file.extend({
    size: z.number().int().positive().max(47185920),
    mime: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  thumbnail: file,
});
export type PhotoManifest = z.infer<typeof photoManifest>;
export type ThumbnailProof = { size: number; mime: string; sha256: string };

/** Exact DB-derived keys only. Official Storage API removes bytes; SQL never
 * deletes Storage metadata. Only the documented missing-object response is absence. */
export function createPhotoStorage(url: string, key: string, transport = fetch) {
  const base = new URL(url);
  if (
    !key ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password ||
    (base.protocol !== "https:" &&
      !(base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname)))
  )
    throw new Error("storage_unavailable");
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Accept-Encoding": "identity" };
  async function get(path: string, signal: AbortSignal) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const response = await transport(
      `${base.origin}/storage/v1/object/authenticated/v2-media/${encoded}`,
      {
        headers,
        signal,
        cache: "no-store",
        redirect: "error",
      },
    );
    if (response.status === 200) return response;
    // Storage uses HTTP 400 with JSON statusCode=404 on some supported versions.
    // A proxy 404, auth error or arbitrary 400 is never an absence observation.
    const body = (await response.json().catch(() => null)) as {
      statusCode?: string | number;
      error?: string;
      code?: string;
    } | null;
    if (
      [400, 404].includes(response.status) &&
      String(body?.statusCode) === "404" &&
      (body?.error === "not_found" || body?.error === "Not Found" || body?.code === "NoSuchKey")
    )
      return null;
    throw new Error("storage_unknown");
  }
  async function inspect(
    manifest: PhotoManifest,
    proof: ThumbnailProof | undefined,
    signal: AbortSignal,
  ) {
    let generated = proof;
    const original = await get(manifest.original.path, signal);
    if (original) {
      const bytes = await verifyImage(
        original,
        {
          size: manifest.original.size,
          mime: manifest.original.mime,
          sha: manifest.original.sha256,
        },
        signal,
      );
      if (!generated) {
        const pixels = manifest.original.mime.startsWith("video/")
          ? await extractVideoFrame(bytes, manifest.original.mime, signal)
          : bytes;
        const thumb = await prepareThumbnail(pixels, signal);
        generated = {
          size: thumb.evidence.size,
          mime: "image/webp",
          sha256: thumb.evidence.sha256,
        };
      }
    }
    const thumbnail = await get(manifest.thumbnail.path, signal);
    if (thumbnail) {
      if (!generated) {
        await thumbnail.body?.cancel();
        throw new Error("thumbnail_identity_unknown");
      }
      await verifyImage(
        thumbnail,
        { size: generated.size, mime: generated.mime, sha: generated.sha256 },
        signal,
      );
    }
    return { originalPresent: !!original, thumbnailPresent: !!thumbnail, thumbnail: generated };
  }
  return {
    inspect,
    async remove(
      manifest: PhotoManifest,
      signal: AbortSignal,
      record?: (event: {
        api_remove: "acknowledged" | "unknown";
        object: "original" | "thumbnail";
      }) => Promise<void>,
    ) {
      signal.throwIfAborted();
      const client = createClient(base.origin, key, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: {
          fetch: (input, init) =>
            transport(input, {
              ...init,
              cache: "no-store",
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
              redirect: "error",
            }),
        },
      });
      for (const object of ["original", "thumbnail"] as const) {
        let acknowledged = false;
        try {
          const { error } = await client.storage.from("v2-media").remove([manifest[object].path]);
          acknowledged = !error;
        } catch {
          /* A lost response is never a deletion acknowledgement. */
        }
        await record?.({ api_remove: acknowledged ? "acknowledged" : "unknown", object });
        signal.throwIfAborted();
        if (!acknowledged) throw new Error("storage_remove_unknown");
      }
    },
  };
}
