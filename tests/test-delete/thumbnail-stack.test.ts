import { createHash, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { afterAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { POST as thumbnailPost } from "../../src/app/api/media/[id]/thumbnail/route";
import { buildDerivativeStoragePath } from "../../src/lib/media/derivatives";
import * as database from "../../src/lib/media/native-v2/db";
import { POST as uploadPost } from "../../src/app/api/media/native-v2/route";
import { uploadResultSchema } from "../../src/lib/media/native-v2/contract";
import { uploadNativeOriginal } from "../../src/lib/media/native-v2/upload";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { finalizationFixture, type FinalizationFixture } from "../fixtures/r3-finalization";
import { cleanupFinalizationFixture, dedicatedUploadCaller } from "../fixtures/r3-server";
import type { Label } from "../fixtures/m3-media";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";
import type { TestUser } from "../rls/db";
import { checkOwnerPreviewStack } from "../fixtures/owner-preview-stack";

afterAll(closeDb);

describe.skipIf(!STACK_AVAILABLE)("native v2 thumbnail on real Auth and Storage", () => {
  it("registers one immutable private thumbnail and refuses viewer, other creator and revoked authority", async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
    expect(key).toBeTruthy();
    const server = createClient(SUPABASE_URL, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const caller = await dedicatedUploadCaller();
    const users: Partial<Record<Label, TestUser>> = {};
    const clients: Partial<Record<Label, SupabaseClient>> = {};
    const headers: Partial<Record<Label, Record<string, string>>> = {};
    const objects: string[] = [];
    let f: FinalizationFixture | undefined;
    try {
      for (const label of ["creator", "other", "viewer"] as const) {
        const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const email = `thumbnail-${label}-${randomUUID()}@stack-test.local`;
        const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!thumbnail" });
        if (error || !data.session || !data.user) throw new Error("local signup failed");
        users[label] = { id: data.user.id, email };
        clients[label] = client;
        const installation = randomUUID();
        const context = await client.rpc("ensure_device_installation_context", {
          p_installation_id: installation,
        });
        expect(context.error).toBeNull();
        headers[label] = {
          authorization: `Bearer ${data.session.access_token}`,
          "x-installation-id": installation,
          "x-auth-context-id": context.data[0].auth_context_id,
        };
      }
      const connection = await admin.connect();
      try {
        await connection.query("begin");
        f = await finalizationFixture(connection, users);
        await connection.query("commit");
      } catch (error) {
        await connection.query("rollback");
        throw error;
      } finally {
        connection.release();
      }
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_DATABASE_URL", caller.config.connectionString);
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_STORAGE_KEY", key);
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", SUPABASE_URL);
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SUPABASE_ANON_KEY);
      vi.stubEnv("NATIVE_MEDIA_THUMBNAIL_ENABLED", "false");
      vi.stubEnv("NATIVE_MEDIA_THUMBNAIL_ACCOUNT_SHA256", "");
      vi.spyOn(database, "uploadDbConfig").mockReturnValue(caller.config);
      const upload = async (body: unknown) => {
        const result = await uploadPost(
          new Request("http://local/api/media/native-v2", {
            method: "POST",
            headers: headers.creator,
            body: JSON.stringify(body),
          }),
        );
        expect(result.status).toBe(200);
        return uploadResultSchema.parse(await result.json());
      };

      const png = await sharp({
        create: { width: 900, height: 600, channels: 3, background: "red" },
      })
        .png()
        .toBuffer();
      const sha256 = createHash("sha256").update(png).digest("hex");
      const booking = await upload({
        action: "reserve",
        observationId: f.observation,
        operationId: randomUUID(),
        size: png.length,
        mime: "image/png",
        sha256,
      });
      if (booking.status !== "reserved") throw new Error("photo reservation unavailable");
      const r = booking.reservation;
      objects.push(r.storage_path);
      const reference = { reservationId: r.id, operationId: r.operation_id };
      const result = await uploadNativeOriginal(
        new Blob([new Uint8Array(png)], { type: "image/png" }),
        r,
        {
          storage: clients.creator!.storage,
          reconcile: () => upload({ ...reference, action: "reconcile" }),
          finalize: () => upload({ ...reference, action: "finalize" }),
        },
      );
      if (result.status !== "finalized") throw new Error("photo receipt unavailable");
      const media = result.receipt.media_asset_id;
      const path = buildDerivativeStoragePath(
        f.actors.creator.id,
        f.observation,
        media,
        1,
        "thumbnail",
      );
      objects.push(path);
      const generate = (label: Label = "creator") =>
        thumbnailPost(
          new Request(`http://local/api/media/${media}/thumbnail`, {
            method: "POST",
            headers: headers[label],
          }),
          { params: Promise.resolve({ id: media }) },
        );
      expect((await generate()).status).toBe(404);
      vi.stubEnv("MEDIA_DELIVERY_ENABLED", "true");
      vi.stubEnv("NATIVE_MEDIA_THUMBNAIL_ENABLED", "true");
      expect((await generate()).status).toBe(404);
      vi.stubEnv("NATIVE_MEDIA_THUMBNAIL_ACCOUNT_SHA256", "0".repeat(64));
      expect((await generate()).status).toBe(404);
      vi.stubEnv(
        "NATIVE_MEDIA_THUMBNAIL_ACCOUNT_SHA256",
        createHash("sha256").update(f.actors.creator.id, "utf8").digest("hex"),
      );
      expect((await generate("viewer")).status).toBe(404);
      expect((await generate("other")).status).toBe(404);
      expect((await generate()).status).toBe(204);
      expect((await generate()).status).toBe(204);

      const bucket = server.storage.from("v2-media");
      const thumbnail = await bucket.download(path);
      expect(thumbnail.error).toBeNull();
      expect(
        await sharp(Buffer.from(await thumbnail.data!.arrayBuffer())).metadata(),
      ).toMatchObject({ format: "webp", width: 480, height: 320 });
      expect((await clients.creator!.storage.from("v2-media").download(path)).error).not.toBeNull();
      const original = await bucket.download(r.storage_path);
      expect(original.error).toBeNull();
      expect(
        createHash("sha256")
          .update(Buffer.from(await original.data!.arrayBuffer()))
          .digest("hex"),
      ).toBe(sha256);
      const registered = await admin.query(
        `select count(*)::int n from public.media_derivatives d
        join private.protected_media_objects o on o.media_asset_id=d.media_asset_id
          and o.object_class='derivative' and o.derivative_kind=d.kind and o.profile_version=d.profile_version
        join private.protected_media_object_keys k on k.protected_media_object_id=o.id
          and k.storage_bucket='v2-media' and k.storage_path=d.storage_path
        where d.media_asset_id=$1 and d.kind='thumbnail' and d.profile_version=1`,
        [media],
      );
      expect(registered.rows[0].n).toBe(1);
      if (process.env.PREVIEW_DISPOSABLE_STACK === "true" || process.env.CI)
        await checkOwnerPreviewStack(
          f,
          server,
          clients.creator!,
          headers.creator!,
          headers.viewer!,
          headers.other!,
          {
            mediaId: media,
            reservationId: r.id,
            operationId: r.operation_id,
            storagePath: r.storage_path,
            sha256,
          },
          caller.config.connectionString,
        );
      await admin.query(
        `update public.session_memberships set status='revoked',
        revoked_at=clock_timestamp(),revoked_by_participant_id=$2,revoke_reason='local fixture'
        where survey_id=$1 and participant_id=$2`,
        [f.survey, f.actors.creator.participant],
      );
      expect((await generate()).status).toBe(404);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (objects.length) await server.storage.from("v2-media").remove(objects);
      if (f) await cleanupFinalizationFixture(f);
      await caller.close();
    }
  });
});
