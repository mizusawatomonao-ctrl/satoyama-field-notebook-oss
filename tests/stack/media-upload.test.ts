import { randomBytes, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { Upload } from "tus-js-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";

/**
 * End-to-end media path against a real local Supabase stack, as the browser
 * would do it (user session + publishable key, no service role):
 *   1. two users sign up; A creates site → survey → observation;
 *   2. A registers a media_assets row and uploads a ~27 MB "MP4" via TUS
 *      (6 MB chunks) and a small JPEG via the standard upload;
 *   3. objects exist, sizes match, signed URLs work for A;
 *   4. B cannot list, download, sign or overwrite A's objects.
 * The MP4 body is random bytes: Storage validates the declared MIME type and
 * size, not codec content, which is what the app relies on.
 */

const SAMPLE_MP4_BYTES = 27 * 1024 * 1024;
const CHUNK = 6 * 1024 * 1024;

type Client = SupabaseClient;

async function signUp(label: string): Promise<{ client: Client; id: string; token: string }> {
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `${label}-${randomUUID().slice(0, 8)}@stack-test.local`;
  const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!stack-test" });
  if (error || !data.session || !data.user) throw new Error(`signUp failed: ${error?.message}`);
  return { client, id: data.user.id, token: data.session.access_token };
}

function tusUpload(
  token: string,
  bucket: string,
  objectName: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const upload = new Upload(body, {
      endpoint: `${SUPABASE_URL}/storage/v1/upload/resumable`,
      retryDelays: [0, 500, 1000],
      headers: { authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY, "x-upsert": "true" },
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      chunkSize: CHUNK,
      metadata: { bucketName: bucket, objectName, contentType, cacheControl: "3600" },
      fingerprint: async () => `stack-test-${objectName}`,
      onError: reject,
      onSuccess: () => resolve(),
    });
    upload.start();
  });
}

describe.skipIf(!STACK_AVAILABLE)("media upload against the real Supabase stack", () => {
  let a: Awaited<ReturnType<typeof signUp>>;
  let b: Awaited<ReturnType<typeof signUp>>;
  let observationId: string;
  let videoPath: string;
  let imagePath: string;

  beforeAll(async () => {
    a = await signUp("alice");
    b = await signUp("bob");
    const site = await a.client.from("sites").insert({ name: "stack site" }).select("id").single();
    const survey = await a.client
      .from("surveys")
      .insert({ site_id: site.data!.id })
      .select("id")
      .single();
    const observation = await a.client
      .from("observations")
      .insert({ survey_id: survey.data!.id, current_vernacular_name: "テスト" })
      .select("id")
      .single();
    observationId = observation.data!.id;
  }, 60_000);

  afterAll(async () => {
    await a?.client.auth.signOut();
    await b?.client.auth.signOut();
  });

  it("registers media rows idempotently through RLS (duplicate client_sync_id → 23505)", async () => {
    const sync = randomUUID();
    videoPath = `${a.id}/observations/${observationId}/${sync}.mp4`;
    const first = await a.client.from("media_assets").insert({
      observation_id: observationId,
      client_sync_id: sync,
      media_type: "video",
      storage_path: videoPath,
      mime_type: "video/mp4",
      file_size_bytes: SAMPLE_MP4_BYTES,
      original_filename: "IMG_0001.MP4",
    });
    expect(first.error).toBeNull();
    const again = await a.client.from("media_assets").insert({
      observation_id: observationId,
      client_sync_id: sync,
      media_type: "video",
      storage_path: `${a.id}/observations/${observationId}/dup.mp4`,
      mime_type: "video/mp4",
      file_size_bytes: 1,
    });
    expect(again.error?.code).toBe("23505");
  });

  it("uploads a ~27 MB MP4 with TUS (6 MB chunks) as the user; object exists with the right size", async () => {
    const body = randomBytes(SAMPLE_MP4_BYTES);
    await tusUpload(a.token, "media", videoPath, body, "video/mp4");
    const { data: exists } = await a.client.storage.from("media").exists(videoPath);
    expect(exists).toBe(true);
    const { data: info } = await a.client.storage.from("media").info(videoPath);
    expect(info?.size).toBe(SAMPLE_MP4_BYTES);
    expect(info?.contentType).toBe("video/mp4");
  }, 180_000);

  it("a repeated TUS upload of the same object (retry after lost confirmation) is harmless", async () => {
    const body = randomBytes(7 * 1024 * 1024);
    const path = `${a.id}/observations/${observationId}/${randomUUID()}.mp4`;
    await tusUpload(a.token, "media", path, body, "video/mp4");
    await tusUpload(a.token, "media", path, body, "video/mp4");
    const { data: info } = await a.client.storage.from("media").info(path);
    expect(info?.size).toBe(body.length);
  }, 120_000);

  it("uploads a small image with the standard upload; rejects a disallowed MIME type", async () => {
    imagePath = `${a.id}/observations/${observationId}/${randomUUID()}.jpg`;
    const { error } = await a.client.storage
      .from("media")
      .upload(imagePath, randomBytes(200_000), { contentType: "image/jpeg", upsert: true });
    expect(error).toBeNull();
    const bad = await a.client.storage
      .from("media")
      .upload(`${a.id}/observations/${observationId}/x.pdf`, randomBytes(10), {
        contentType: "application/pdf",
      });
    expect(bad.error).not.toBeNull();
  });

  it("owner gets a working signed URL; bucket is private (no public access)", async () => {
    const { data } = await a.client.storage.from("media").createSignedUrl(imagePath, 60);
    expect(data?.signedUrl).toBeTruthy();
    const res = await fetch(data!.signedUrl);
    expect(res.status).toBe(200);
    const pub = await fetch(`${SUPABASE_URL}/storage/v1/object/public/media/${imagePath}`);
    expect(pub.status).toBeGreaterThanOrEqual(400);
  });

  it("another user cannot list, download, sign or overwrite the owner's objects", async () => {
    const list = await b.client.storage.from("media").list(`${a.id}/observations/${observationId}`);
    expect(list.data ?? []).toEqual([]);
    const dl = await b.client.storage.from("media").download(imagePath);
    expect(dl.error).not.toBeNull();
    const signed = await b.client.storage.from("media").createSignedUrl(imagePath, 60);
    expect(signed.error).not.toBeNull();
    const overwrite = await b.client.storage
      .from("media")
      .upload(imagePath, randomBytes(10), { contentType: "image/jpeg", upsert: true });
    expect(overwrite.error).not.toBeNull();
    const rows = await b.client
      .from("media_assets")
      .select("id")
      .eq("observation_id", observationId);
    expect(rows.data).toEqual([]);
  });

  it("supporting evidence (screenshot) is registered with its role, linked to the original, and stays private", async () => {
    const { data: original } = await a.client
      .from("media_assets")
      .select("id")
      .eq("observation_id", observationId)
      .eq("media_type", "video")
      .limit(1)
      .maybeSingle();
    expect(original?.id).toBeTruthy();
    const sync = randomUUID();
    const path = `${a.id}/observations/${observationId}/${sync}.png`;
    const inserted = await a.client.from("media_assets").insert({
      observation_id: observationId,
      client_sync_id: sync,
      media_type: "image",
      storage_path: path,
      mime_type: "image/png",
      file_size_bytes: 150_000,
      original_filename: "Screenshot_20260908-093412.png",
      media_role: "supporting_evidence",
      evidence_kind: "google_photos_detail",
      source_media_asset_id: original!.id,
    });
    expect(inserted.error).toBeNull();
    const up = await a.client.storage
      .from("media")
      .upload(path, randomBytes(150_000), { contentType: "image/png", upsert: true });
    expect(up.error).toBeNull();
    const ext = await a.client.from("media_metadata_extractions").insert({
      media_asset_id: (
        await a.client.from("media_assets").select("id").eq("client_sync_id", sync).single()
      ).data!.id,
      extractor: "client/exifreader",
      extractor_version: "4.44.1",
      filename_datetime_raw: "20260908093412",
      filename_pattern: "screenshot_yyyymmdd-hhmmss",
      filename_time_basis: "local",
      raw_tags: {},
    });
    expect(ext.error).toBeNull();
    const seenByB = await b.client
      .from("media_assets")
      .select("id")
      .eq("media_role", "supporting_evidence");
    expect(seenByB.data).toEqual([]);
    const dl = await b.client.storage.from("media").download(path);
    expect(dl.error).not.toBeNull();
  });

  it("a user cannot upload into another user's folder even via TUS", async () => {
    await expect(
      tusUpload(
        b.token,
        "media",
        `${a.id}/observations/${observationId}/intruder.mp4`,
        randomBytes(10),
        "video/mp4",
      ),
    ).rejects.toThrow();
  });
});
