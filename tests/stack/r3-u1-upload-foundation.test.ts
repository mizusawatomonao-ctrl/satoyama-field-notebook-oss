import { createHash, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it } from "vitest";
import { labels, type Label } from "../fixtures/m3-media";
import { originalBytes, originalDigest, uploadFixture } from "../fixtures/r3-upload";
import { admin, closeDb, deleteTestUsers, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";

afterAll(closeDb);
describe.skipIf(!STACK_AVAILABLE)("R3-U1 real Storage operation boundary", () => {
  it("uploads only reserved normal bytes; denies TUS/capabilities/mutations; preserves legacy contracts", async () => {
    const api = new URL(SUPABASE_URL),
      dbUrl = new URL(DATABASE_URL);
    expect(api.hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(dbUrl.hostname).toBe(api.hostname);
    const serverKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(serverKey, "disposable local test Storage key required").toBeTruthy();
    const server = createClient(SUPABASE_URL, serverKey!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const users = {} as Record<Label, TestUser>;
    const clients = {} as Record<Label, SupabaseClient>;
    const tokens = {} as Record<Label, string>;
    const objectKeys: string[] = [];
    const legacyKeys: { bucket: string; key: string }[] = [];
    try {
      for (const label of labels) {
        const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const email = `r3-u1-${label}-${randomUUID()}@stack-test.local`;
        const { data, error } = await client.auth.signUp({
          email,
          password: "Passw0rd!R3-U1-local",
        });
        if (error || !data.user || !data.session)
          throw new Error("R3 local fixture sign-up failed");
        users[label] = { id: data.user.id, email };
        clients[label] = client;
        tokens[label] = data.session.access_token;
      }
      const db = await admin.connect();
      const f = await (async () => {
        try {
          await db.query("begin");
          const fixture = await uploadFixture(db, users);
          await db.query("commit");
          return fixture;
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      })();
      const own = clients.creator.storage.from("v2-media");
      const other = clients.other.storage.from("v2-media");
      const key = f.reservation.storage_path;
      objectKeys.push(key);
      const upload = () =>
        own.upload(key, originalBytes, { contentType: "image/jpeg", upsert: false });
      expect((await upload()).error).toBeNull();
      async function intact() {
        const { data, error } = await server.storage.from("v2-media").download(key);
        expect(error).toBeNull();
        const bytes = Buffer.from(await data!.arrayBuffer());
        expect(bytes.equals(originalBytes)).toBe(true);
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(originalDigest);
      }
      await intact();
      expect((await upload()).error).not.toBeNull();
      expect(
        (
          await own.upload(key, Buffer.from("overwrite"), {
            contentType: "image/jpeg",
            upsert: true,
          })
        ).error,
      ).not.toBeNull();
      expect(
        (await own.update(key, Buffer.from("overwrite"), { contentType: "image/jpeg" })).error,
      ).not.toBeNull();
      for (const bucket of [own, other]) {
        expect((await bucket.download(key)).error).not.toBeNull();
        expect((await bucket.createSignedUrl(key, 60)).error).not.toBeNull();
        expect((await bucket.list(users.creator.id + "/native-v2")).data).toEqual([]);
        const removed = await bucket.remove([key]);
        expect(removed.error !== null || removed.data?.length === 0).toBe(true);
      }
      const unreserved = `${users.creator.id}/native-v2/${randomUUID()}`;
      expect(
        (await own.upload(unreserved, originalBytes, { contentType: "image/jpeg", upsert: false }))
          .error,
      ).not.toBeNull();
      expect(
        (await other.upload(key, originalBytes, { contentType: "image/jpeg", upsert: false }))
          .error,
      ).not.toBeNull();
      expect((await own.copy(key, unreserved)).error).not.toBeNull();
      expect((await own.move(key, unreserved)).error).not.toBeNull();
      await intact();

      // New valid empty reservations prove refusal comes from operation type,
      // not just an existing key, missing intent, or invalid binding.
      async function reserve() {
        const db = await admin.connect();
        try {
          await db.query("begin");
          const r = await uploadFixtureReservation(db);
          await db.query("commit");
          return r;
        } catch (error) {
          await db.query("rollback");
          throw error;
        } finally {
          db.release();
        }
      }
      async function uploadFixtureReservation(db: import("pg").PoolClient) {
        // f.reserve closes over the original released client; issue a trusted
        // INSERT..SELECT with fresh operation/key on this dedicated connection.
        const id = randomUUID(),
          path = `${users.creator.id}/native-v2/${id}`;
        await db.query(
          `insert into private.media_upload_reservations
          (id,operation_id,storage_bucket,storage_path,observation_id,survey_id,participant_id,auth_subject,
          binding_id,binding_epoch,membership_generation,expected_size_bytes,expected_mime_type,expected_sha256,expires_at)
          select $1,$2,storage_bucket,$3,observation_id,survey_id,participant_id,auth_subject,
          binding_id,binding_epoch,membership_generation,expected_size_bytes,expected_mime_type,expected_sha256,expires_at
          from private.media_upload_reservations where id=$4`,
          [id, randomUUID(), path, f.reservation.id],
        );
        objectKeys.push(path);
        return { id, path };
      }
      const tus = await reserve();
      const before = (
        await admin.query("select count(*)::int n from storage.objects where bucket_id='v2-media'")
      ).rows[0].n;
      const metadata = Object.entries({
        bucketName: "v2-media",
        objectName: tus.path,
        contentType: "image/jpeg",
      })
        .map(([k, v]) => `${k} ${Buffer.from(v).toString("base64")}`)
        .join(",");
      for (const [token, body] of [
        [tokens.creator, undefined],
        [tokens.creator, originalBytes],
        [tokens.other, undefined],
      ] as const) {
        const response = await fetch(`${SUPABASE_URL}/storage/v1/upload/resumable`, {
          method: "POST",
          headers: {
            apikey: SUPABASE_ANON_KEY,
            authorization: `Bearer ${token}`,
            "tus-resumable": "1.0.0",
            "upload-length": String(originalBytes.length),
            "upload-metadata": metadata,
            "x-upsert": "false",
            ...(body ? { "content-type": "application/offset+octet-stream" } : {}),
          },
          body,
        });
        expect(response.status, await response.text()).toBe(403);
        expect(response.headers.get("location")).toBeNull();
      }
      expect(
        (
          await admin.query(
            "select count(*)::int n from storage.objects where bucket_id='v2-media'",
          )
        ).rows[0].n,
      ).toBe(before);
      expect((await own.createSignedUploadUrl(tus.path)).error).not.toBeNull();
      expect(
        (await own.upload(tus.path, originalBytes, { contentType: "image/jpeg", upsert: true }))
          .error,
      ).not.toBeNull();
      expect(
        (await own.upload(tus.path, originalBytes, { contentType: "image/jpeg", upsert: false }))
          .error,
      ).toBeNull();

      for (const state of ["revoked", "expired", "binding"] as const) {
        const r = await reserve();
        if (state === "revoked")
          await admin.query(
            "update private.media_upload_reservations set state='revoked' where id=$1",
            [r.id],
          );
        else {
          const db = await admin.connect();
          try {
            await db.query("begin");
            await db.query("set local session_replication_role='replica'");
            await db.query(
              state === "expired"
                ? "update private.media_upload_reservations set created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' where id=$1"
                : "update private.media_upload_reservations set binding_epoch=binding_epoch+1 where id=$1",
              [r.id],
            );
            await db.query("commit");
          } finally {
            db.release();
          }
        }
        expect(
          (await own.upload(r.path, originalBytes, { contentType: "image/jpeg", upsert: false }))
            .error,
        ).not.toBeNull();
      }
      // No正式 Media, attribution, protection or M4 capability is created by upload.
      expect(
        (await admin.query("select id from public.media_assets where storage_bucket='v2-media'"))
          .rows,
      ).toEqual([]);
      expect(
        (
          await clients.creator.rpc("get_observation_media_creator_safe", {
            p_observation_id: f.observation,
          })
        ).data,
      ).not.toContain(key);
      // Keep historical media success before G1; after G1 its denial is tested
      // by tests/g1/storage-api.test.ts. The v2 assertions above run in both.
      const afterG1 = process.env.RLS_CONTRACT_PHASE === "after-g1";
      expect(
        (
          await admin.query(
            "select exists(select 1 from pg_policies where schemaname='storage' and tablename='objects' and policyname='m5_g1_media_insert_embargo') installed",
          )
        ).rows[0].installed,
      ).toBe(afterG1);
      for (const bucket of afterG1 ? ["source-documents"] : ["media", "source-documents"]) {
        const legacyKey = `${users.creator.id}/r3-u1-${randomUUID()}.jpg`;
        legacyKeys.push({ bucket, key: legacyKey });
        const ownLegacy = clients.creator.storage.from(bucket);
        expect(
          (
            await ownLegacy.upload(legacyKey, originalBytes, {
              contentType: "image/jpeg",
              upsert: false,
            })
          ).error,
        ).toBeNull();
        expect((await ownLegacy.download(legacyKey)).error).toBeNull();
        expect((await ownLegacy.createSignedUrl(legacyKey, 60)).error).toBeNull();
        expect((await clients.other.storage.from(bucket).download(legacyKey)).error).not.toBeNull();
      }
      await intact();
    } finally {
      // Exact synthetic artifacts only, server credential confined to loopback.
      if (objectKeys.length) await server.storage.from("v2-media").remove(objectKeys);
      for (const { bucket, key } of legacyKeys) await server.storage.from(bucket).remove([key]);
      const ids = Object.values(users).map((u) => u.id);
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("set local session_replication_role='replica'");
        await db.query(
          `delete from private.media_creator_attributions where participant_id in
          (select participant_id from public.participant_auth_bindings where auth_subject=any($1::uuid[]))`,
          [ids],
        );
        await db.query(
          "delete from private.media_upload_reservations where auth_subject=any($1::uuid[])",
          [ids],
        );
        await db.query("commit");
      } finally {
        db.release();
      }
      await deleteTestUsers(Object.values(users));
    }
  });
});
