import { createHash, createHmac, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { expect, vi } from "vitest";
import { admin } from "./m4-delivery";
import { originalBytes } from "./r3-upload";
import type { FinalizationFixture } from "./r3-finalization";
import { DATABASE_URL } from "../rls/config";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "../stack/config";
import { POST as reconcileOriginal } from "../../src/app/api/media/native-v2/route";
import { dedicatedDeliveryCaller } from "./m4b-server";
import { deliver } from "../../src/lib/media/delivery/protocol";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createStoragePreparer } from "../../src/lib/media/delivery/storage";
import { registerDelivery } from "../../src/lib/media/delivery/control";
import { GET, POST } from "../../src/app/api/media/owner-preview/route";

export async function checkOwnerPreviewStack(
  f: FinalizationFixture,
  server: SupabaseClient,
  creator: SupabaseClient,
  headers: Record<string, string>,
  viewer: Record<string, string>,
  other: Record<string, string>,
  original: { mediaId: string; reservationId: string; operationId: string; sha256: string },
) {
  // This global gate belongs to the explicitly disposable loopback fixture.
  expect(process.env.PREVIEW_DISPOSABLE_STACK).toBe("true");
  for (const target of [DATABASE_URL, SUPABASE_URL])
    expect(new URL(target).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const path = f.reservation.storage_path,
    oldBucket = server.storage.from("v2-media");
  const signed = await oldBucket.createSignedUploadUrl(path);
  expect(signed.error).toBeNull();
  const media = randomUUID(),
    op = randomUUID(),
    key = media + "/" + op + ".webp",
    unregisteredKey = media + "/" + randomUUID() + ".webp";
  const previewBucket = server.storage.from("v2-previews");
  const closed = await admin.query(
    "update private.native_media_admission set mode='preview_only' where mode='accept_original'",
  );
  expect(closed.rowCount).toBe(1);
  try {
    const sample = new Blob([new Uint8Array(originalBytes)], { type: "image/jpeg" });
    expect(
      (await oldBucket.uploadToSignedUrl(path, signed.data!.token, sample)).error,
    ).not.toBeNull();
    expect((await creator.storage.from("v2-media").upload(path, sample)).error).not.toBeNull();
    expect((await oldBucket.download(path)).error).not.toBeNull();

    // A two-minute token limited to the preview worker on this synthetic project.
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const claims =
      part({ alg: "HS256", typ: "JWT" }) +
      "." +
      part({
        role: "anon",
        sfn_storage_scope: "owner_preview_v1",
        exp: Math.floor(Date.now() / 1000) + 120,
      });
    const signature = createHmac("sha256", process.env.PREVIEW_LOCAL_JWT_SECRET!)
      .update(claims)
      .digest("base64url");
    const workerToken = claims + "." + signature;
    vi.stubEnv("OWNER_PREVIEW_STORAGE_TOKEN", workerToken);
    vi.stubEnv("V2_PREVIEW_ONLY_ENABLED", "true");
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "false");
    const history = await reconcileOriginal(
      new Request("http://localhost/api/media/native-v2", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "reconcile",
          reservationId: original.reservationId,
          operationId: original.operationId,
        }),
      }),
    );
    expect((await history.json()).receipt.media_asset_id).toBe(original.mediaId);
    const delivery = await dedicatedDeliveryCaller();
    try {
      const verify = createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY);
      const response = await deliver(
        new Request("http://localhost/api/media/" + original.mediaId + "/delivery?class=original", {
          headers,
        }),
        original.mediaId,
        {
          db: delivery.db,
          verify,
          accountActive: verify.accountActive,
          register: registerDelivery,
          prepare: createStoragePreparer(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!),
        },
      );
      expect(response.status).toBe(200);
      expect(
        createHash("sha256")
          .update(Buffer.from(await response.arrayBuffer()))
          .digest("hex"),
      ).toBe(original.sha256);
    } finally {
      await delivery.close();
    }
    const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: "green" } })
      .webp()
      .toBuffer();
    const intent = {
      mediaId: media,
      operationId: op,
      observationId: f.observation,
      sourceId: randomUUID(),
      sourceSha: "a1".repeat(32),
      sourceSize: 2048,
      sourceMime: "image/png",
      profile: "photo-webp-v1",
      size: bytes.length,
      width: 8,
      height: 6,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      consent: "owner-preview-only",
    };
    const url = "http://localhost/api/media/owner-preview?observation=" + f.observation;
    const post = (inspect = false) =>
      POST(
        new Request(url + (inspect ? "&action=inspect" : ""), {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "image/webp",
            "x-preview-intent": JSON.stringify(intent),
          },
          body: inspect ? undefined : new Uint8Array(bytes),
        }),
      );
    const issued = await post();
    expect(issued.status).toBe(200);
    const receipt = await issued.json();
    expect(receipt).toMatchObject({
      state: "preview_finalized",
      mediaId: media,
      sha256: intent.sha256,
    });
    expect(await (await post(true)).json()).toEqual(receipt);
    const read = (h: Record<string, string>) =>
      GET(new Request(url + "&media=" + media + "&kind=preview", { headers: h }));
    const delivered = await read(headers);
    expect(delivered.status).toBe(200);
    expect(Buffer.from(await delivered.arrayBuffer())).toEqual(bytes);
    expect((await read(viewer)).status).toBe(404);
    expect((await read(other)).status).toBe(404);
    expect(
      (await GET(new Request(url + "&media=" + media + "&kind=original", { headers }))).status,
    ).toBe(404);
    const own = creator.storage.from("v2-previews");
    const publicClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const worker = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: "Bearer " + workerToken } },
    }).storage.from("v2-previews");
    // Exercise the real metadata endpoint used before Hosted private downloads.
    expect((await worker.info(key)).error).toBeNull();
    expect(
      (await previewBucket.upload(unregisteredKey, bytes, { contentType: "image/webp" })).error,
    ).toBeNull();
    expect((await worker.info(unregisteredKey)).error).not.toBeNull();
    expect((await worker.list(media)).data ?? []).toHaveLength(0);
    expect((await worker.createSignedUrl(key, 10)).error).not.toBeNull();
    expect((await publicClient.storage.from("v2-previews").info(key)).error).not.toBeNull();
    expect((await own.info(key)).error).not.toBeNull();
    expect((await publicClient.storage.from("v2-previews").download(key)).error).not.toBeNull();
    expect(
      (
        await publicClient.storage
          .from("v2-previews")
          .upload(randomUUID(), bytes, { contentType: "image/webp" })
      ).error,
    ).not.toBeNull();
    expect((await own.download(key)).error).not.toBeNull();
    expect((await own.createSignedUrl(key, 10)).error).not.toBeNull();
    expect((await own.list(media)).data ?? []).toHaveLength(0);
    expect((await own.update(key, bytes, { contentType: "image/webp" })).error).not.toBeNull();
    expect(
      (await own.upload(randomUUID(), bytes, { contentType: "image/webp" })).error,
    ).not.toBeNull();
    expect((await own.remove([key])).data ?? []).toHaveLength(0);
    expect((await read(headers)).status).toBe(200);
  } finally {
    await admin.query("update private.native_media_admission set mode='accept_original'");
    await previewBucket.remove([key, unregisteredKey]);
    await admin.query("delete from private.owner_preview_releases where media_id=$1", [media]);
    await admin.query("delete from private.owner_preview_receipts where media_id=$1", [media]);
    await admin.query("delete from private.owner_preview_sources where media_id=$1", [media]);
    vi.stubEnv("V2_PREVIEW_ONLY_ENABLED", "false");
  }
}
