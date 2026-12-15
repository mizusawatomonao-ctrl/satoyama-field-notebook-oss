import "server-only";
import { createHash } from "node:crypto";
import { NATIVE_MAX_BYTES, type Reservation } from "./contract";

export type Evidence =
  | { outcome: "matched"; size: number; mime: string; sha256: string }
  | { outcome: "missing" | "uncertain" };

/** Trusted GET only; actual body bytes are hashed incrementally, never a Blob. */
export function createOriginalVerifier(projectUrl: string, key: string, transport = fetch) {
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
    throw new Error("native_media_unavailable");
  return async (r: Reservation, signal: AbortSignal): Promise<Evidence> => {
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (
        r.storage_bucket !== "v2-media" ||
        !/^[0-9a-f-]{36}\/native-v2\/[0-9a-f-]{36}$/.test(r.storage_path) ||
        r.storage_path.split("/")[2] !== r.id
      )
        return { outcome: "uncertain" };
      response = await transport(
        `${base.origin}/storage/v1/object/authenticated/v2-media/${r.storage_path}`,
        {
          headers: { apikey: key, Authorization: `Bearer ${key}`, "Accept-Encoding": "identity" },
          signal,
          redirect: "error",
          cache: "no-store",
        },
      );
      if ([400, 404].includes(response.status)) {
        // A generic gateway 404 is not proof of absence. Bound the error body.
        if (Number(response.headers.get("content-length")) > 1024) return { outcome: "uncertain" };
        reader = response.body?.getReader();
        let text = "";
        if (!reader) return { outcome: "uncertain" };
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder().decode(chunk.value);
          if (text.length > 1024) return { outcome: "uncertain" };
        }
        const error = JSON.parse(text);
        return String(error.statusCode) === "404" &&
          error.error === "not_found" &&
          error.message === "Object not found"
          ? { outcome: "missing" }
          : { outcome: "uncertain" };
      }
      const mime = response.headers.get("content-type")?.split(";")[0].trim();
      const size = Number(response.headers.get("content-length"));
      if (
        response.status !== 200 ||
        !response.body ||
        response.headers.has("content-range") ||
        ![null, "identity"].includes(response.headers.get("content-encoding")) ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > NATIVE_MAX_BYTES ||
        size !== r.expected_size_bytes ||
        mime !== r.expected_mime_type
      )
        return { outcome: "uncertain" };
      reader = response.body.getReader();
      const hash = createHash("sha256");
      let bytes = 0;
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > size) return { outcome: "uncertain" };
        hash.update(chunk.value);
      }
      const sha256 = hash.digest("hex");
      if (bytes !== size || sha256 !== r.expected_sha256) return { outcome: "uncertain" };
      return { outcome: "matched", size, mime, sha256 };
    } catch {
      return { outcome: "uncertain" };
    } finally {
      await reader?.cancel().catch(() => {});
      if (!reader) await response?.body?.cancel().catch(() => {});
    }
  };
}
