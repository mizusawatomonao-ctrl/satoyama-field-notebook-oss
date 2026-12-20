import "server-only";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { z } from "zod";
import { IMAGE_DERIVATIVE_PROFILES } from "../image-derivatives";
import { hashBytes, safeWebp } from "./media-verification";
import { derivativeKind, sha256 } from "./contract";

export const disposalStorageLocator = z.object({
  bucket: z.enum(["media", "v2-media", "v2-previews"]),
  path: z
    .string()
    .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
    .refine((path) => !path.split("/").some((part) => part === "." || part === "..")),
});
const locator = disposalStorageLocator.extend({ bucket: z.enum(["media", "v2-media"]) });
const display = locator.extend({
  kind: derivativeKind,
  size: z
    .number()
    .int()
    .min(1)
    .max(2 * 1024 * 1024),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export const retirementManifest = locator.extend({
  media: z.uuid(),
  observation: z.uuid(),
  survey: z.uuid(),
  lineage: z.enum(["native", "legacy"]),
  sha256,
  size: z.number().int().positive(),
  mime: z.string(),
  type: z.enum(["image", "video"]),
  displays: z.array(display).min(1).max(3),
});
export type RetirementManifest = z.infer<typeof retirementManifest>;
export const disposalStorageObject = disposalStorageLocator.extend({
  size: z.number().int().positive(),
  mime: z.string().min(1),
  sha256,
});
type ExactObject = z.infer<typeof disposalStorageObject>;

/** Private PC process only. All locators come from an acknowledged, current
 * DB result. API and manifest outputs never include them. */
export function createRetirementStorage(url: string, key: string, transport = fetch) {
  const base = new URL(url);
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
    throw new Error("storage_unavailable");

  async function get(object: z.infer<typeof disposalStorageLocator>, signal: AbortSignal) {
    const path = object.path.split("/").map(encodeURIComponent).join("/");
    const response = await transport(
      `${base.origin}/storage/v1/object/authenticated/${object.bucket}/${path}`,
      {
        headers: { apikey: key, Authorization: `Bearer ${key}`, "Accept-Encoding": "identity" },
        cache: "no-store",
        redirect: "error",
        signal,
      },
    );
    if (response.status === 200) return response;
    // The known Storage response is distinguishable from a proxy 404 or
    // a refusal. Consume only a bounded error document.
    try {
      if ([400, 404].includes(response.status) && response.body) {
        let message = "";
        const decoder = new TextDecoder();
        for await (const part of response.body as ReadableStream<Uint8Array> &
          AsyncIterable<Uint8Array>) {
          message += decoder.decode(part, { stream: true });
          if (message.length > 1024) throw new Error("storage_unknown");
        }
        const result = JSON.parse(message + decoder.decode());
        if (
          String(result.statusCode) === "404" &&
          ((result.error === "not_found" && result.message === "Object not found") ||
            result.code === "NoSuchKey")
        )
          return null;
      }
    } finally {
      await response.body?.cancel().catch(() => {});
    }
    throw new Error("storage_unknown");
  }

  async function bytes(
    response: Response,
    size: number,
    mime: string,
    signal: AbortSignal,
    capture?: (part: Uint8Array<ArrayBuffer>) => Promise<void>,
  ) {
    try {
      if (
        !response.body ||
        response.headers.has("content-range") ||
        ![null, "identity"].includes(response.headers.get("content-encoding")) ||
        response.headers.get("content-type")?.split(";")[0] !== mime ||
        response.headers.get("content-length") !== String(size)
      )
        throw new Error("storage_representation_changed");
      return await hashBytes(response.body, size, () => signal.throwIfAborted(), capture);
    } finally {
      await response.body?.cancel().catch(() => {});
    }
  }

  async function inspectExact(object: ExactObject, signal: AbortSignal) {
    const response = await get(object, signal);
    if (!response) return "absent" as const;
    const digest = await bytes(response, object.size, object.mime, signal);
    return digest === object.sha256 ? ("match" as const) : ("different" as const);
  }
  async function removeExact(object: z.infer<typeof locator>, claim: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const client = createClient(base.origin, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        headers: { "x-sfn-retirement-claim": claim },
        fetch: (input, init) =>
          transport(input, {
            ...init,
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          }),
      },
    });
    const { error } = await client.storage.from(object.bucket).remove([object.path]);
    if (error) throw new Error("storage_remove_unknown");
  }
  return {
    original: inspectExact,
    inspectExact,
    async isAbsent(object: z.infer<typeof disposalStorageLocator>, signal: AbortSignal) {
      const response = await get(disposalStorageLocator.parse(object), signal);
      await response?.body?.cancel();
      return response === null;
    },
    async removeDisposal(object: ExactObject, claim: string, signal: AbortSignal) {
      const exact = disposalStorageObject.parse(object);
      const path = exact.path.split("/").map(encodeURIComponent).join("/");
      const response = await transport(`${base.origin}/storage/v1/object/${exact.bucket}/${path}`, {
        method: "DELETE",
        headers: { apikey: key, Authorization: `Bearer ${key}`, "x-sfn-disposal-claim": claim },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        cache: "no-store",
        redirect: "error",
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error("storage_remove_unknown");
    },
    async displays(manifest: RetirementManifest, signal: AbortSignal) {
      const hashes: Record<string, string> = {};
      for (const item of manifest.displays) {
        if (item.bucket === manifest.bucket && item.path === manifest.path)
          throw new Error("display_is_original");
        const response = await get(item, signal);
        if (!response) throw new Error("display_missing");
        const chunks: Uint8Array[] = [];
        hashes[item.kind] = await bytes(response, item.size, "image/webp", signal, async (part) => {
          chunks.push(part);
        });
        const data = Buffer.concat(chunks);
        const profile =
          IMAGE_DERIVATIVE_PROFILES[item.kind === "preview" ? "preview" : "thumbnail"];
        const allowIccProfile = manifest.lineage === "legacy";
        if (!safeWebp(data, profile.maxLongEdge, { allowIccProfile }))
          throw new Error("display_unverified");
        const { info } = await sharp(data, { limitInputPixels: profile.maxLongEdge ** 2 })
          .raw()
          .toBuffer({ resolveWithObject: true });
        signal.throwIfAborted();
        if (info.width !== item.width || info.height !== item.height)
          throw new Error("display_size_changed");
      }
      return hashes;
    },
    async removeOriginal(manifest: RetirementManifest, claim: string, signal: AbortSignal) {
      await removeExact(manifest, claim, signal);
    },
  };
}
