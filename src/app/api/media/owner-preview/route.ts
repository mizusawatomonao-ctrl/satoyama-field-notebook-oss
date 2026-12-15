import { z } from "zod";
import { createUploadDb, uploadDbConfig } from "@/lib/media/native-v2/db";
import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import { uploadRefusal } from "@/lib/media/native-v2/protocol";
import { verifyImage } from "@/lib/media/thumbnail/prepare";
import { previewIntent, previewReceipt, matchesPreview } from "@/lib/media/owner-preview/contract";
import { measurePreview, readPreviewBody } from "@/lib/media/owner-preview/verify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = {
  "Cache-Control": "private, no-store",
  Vary: "Authorization, x-installation-id, x-auth-context-id",
  "X-Content-Type-Options": "nosniff",
};
const snapshot = z.strictObject({ path: z.string(), receipt: previewReceipt.nullable() });
const json = (v: unknown) => Response.json(v, { headers });
async function handle(request: Request) {
  if (process.env.V2_PREVIEW_ONLY_ENABLED !== "true" || request.headers.has("range"))
    return uploadRefusal();
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
    const credential = process.env.OWNER_PREVIEW_STORAGE_TOKEN;
    if (!credential) return uploadRefusal(503);
    const claims = JSON.parse(Buffer.from(credential.split(".")[1], "base64url").toString());
    if (claims.role !== "anon" || claims.sfn_storage_scope !== "owner_preview_v1")
      return uploadRefusal(503);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]);
    const verify = createUploadIdentityVerifier(url, key);
    const identity = await verify(request, signal);
    if (identity.anonymous || !identity.authSessionId) return uploadRefusal();
    const db = createUploadDb(uploadDbConfig());
    const params = new URL(request.url).searchParams;
    const observation = z.uuid().parse(params.get("observation"));
    const storage = (path: string, init: RequestInit = {}) =>
      fetch(new URL("/storage/v1/object/" + path, url), {
        ...init,
        headers: { apikey: key, Authorization: "Bearer " + credential, ...init.headers },
        cache: "no-store",
        redirect: "error",
        signal,
      });
    const execute = (action: Parameters<typeof db.preview>[2], data: unknown) =>
      db.preview(identity, observation, action, data, signal);
    if (request.method === "GET") {
      const media = params.get("media");
      if (!media) return json(await execute("list", {}));
      if (params.get("kind") !== "preview") return uploadRefusal();
      const data = { mediaId: z.uuid().parse(media) };
      const { receipt, path } = snapshot.parse(await execute("read", data));
      if (
        !receipt ||
        receipt.mediaId !== media ||
        receipt.observationId !== observation ||
        path !== media + "/" + receipt.operationId + ".webp"
      )
        return uploadRefusal();
      const response = await storage("authenticated/v2-previews/" + path);
      const bytes = await verifyImage(
        response,
        { size: receipt.size, mime: receipt.mime, sha: receipt.sha256 },
        signal,
      );
      const release = snapshot.parse(await execute("release", data));
      if (release.path !== path || !release.receipt || release.receipt.sha256 !== receipt.sha256)
        return uploadRefusal();
      const etag = '"sfn1-' + Buffer.from(receipt.sha256, "hex").toString("base64url") + '"';
      const metadata = {
        ...headers,
        "Content-Type": "image/webp",
        "Content-Length": String(bytes.length),
        ETag: etag,
      };
      if (request.headers.get("if-none-match") === etag)
        return new Response(null, { status: 304, headers: metadata });
      return new Response(new Uint8Array(bytes), { headers: metadata });
    }
    const intent = previewIntent.parse(
      JSON.parse(request.headers.get("x-preview-intent") ?? "null"),
    );
    if (intent.observationId !== observation) return uploadRefusal(400);
    const recover = params.get("action") === "inspect";
    if (!recover) {
      if ((await execute("authorize", intent)) !== true) return uploadRefusal();
      const bytes = await readPreviewBody(request, signal);
      const measured = await measurePreview(bytes);
      if (
        measured.sha256 !== intent.sha256 ||
        measured.size !== intent.size ||
        measured.width !== intent.width ||
        measured.height !== intent.height
      )
        return uploadRefusal(400);
      const prepared = snapshot.parse(await execute("prepare", intent));
      if (prepared.path !== intent.mediaId + "/" + intent.operationId + ".webp")
        return uploadRefusal();
      if (!prepared.receipt) {
        const result = await storage("v2-previews/" + prepared.path, {
          method: "POST",
          headers: {
            "Content-Type": "image/webp",
            "x-upsert": "false",
            "Cache-Control": "no-store",
          },
          body: new Uint8Array(bytes),
        });
        await result.body?.cancel();
      }
    }
    const current = snapshot.parse(await execute("inspect", intent));
    if (current.path !== intent.mediaId + "/" + intent.operationId + ".webp")
      return uploadRefusal();
    const stored = await storage("authenticated/v2-previews/" + current.path);
    await verifyImage(
      stored,
      { size: intent.size, sha: intent.sha256, mime: "image/webp" },
      signal,
    );
    const final = snapshot.parse(await execute("finish", intent));
    if (!final.receipt || final.path !== current.path || !matchesPreview(final.receipt, intent))
      return uploadRefusal(503);
    return json(final.receipt);
  } catch {
    return uploadRefusal(request.method === "POST" ? 503 : 404);
  }
}
export const POST = handle;
export const GET = handle;
export function HEAD() {
  return uploadRefusal(405);
}
