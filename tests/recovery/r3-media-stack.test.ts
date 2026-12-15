import { createHash, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createOriginalVerifier } from "../../src/lib/media/native-v2/storage";
import { nativeUpload } from "../../src/lib/media/native-v2/protocol";
import { NativeMediaOperation } from "../../src/lib/media/native-v2/operation";
import { uploadResultSchema, type Reservation } from "../../src/lib/media/native-v2/contract";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { labels, type Label } from "../fixtures/m3-media";
import { finalizationFixture, type FinalizationFixture } from "../fixtures/r3-finalization";
import { dedicatedUploadCaller, cleanupFinalizationFixture } from "../fixtures/r3-server";
import type { TestUser } from "../rls/db";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";

afterAll(closeDb);
it.skipIf(!STACK_AVAILABLE)(
  "real Storage: expired matched bytes/lost acknowledgment recover once; expired absence and wrong SHA never send or finalize",
  async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
    expect(key).toBeTruthy();
    const caller = await dedicatedUploadCaller();
    const users = {} as Record<Label, TestUser>;
    const clients = Object.fromEntries(
      labels.map((label) => [
        label,
        createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        }),
      ]),
    ) as Record<Label, ReturnType<typeof createClient>>;
    let f: FinalizationFixture | undefined;
    const paths: string[] = [];
    const server = createClient(SUPABASE_URL, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    try {
      let token = "";
      for (const label of labels) {
        const email = `recovery-${label}-${randomUUID()}@stack-test.local`;
        const result = await clients[label].auth.signUp({
          email,
          password: "Passw0rd!recovery-local",
        });
        if (result.error || !result.data.session || !result.data.user)
          throw new Error("local signup failed");
        users[label] = { id: result.data.user.id, email };
        if (label === "creator") token = result.data.session.access_token;
      }
      const db = await admin.connect();
      try {
        await db.query("begin");
        f = await finalizationFixture(db, users);
        await db.query("commit");
      } catch (e) {
        await db.query("rollback");
        throw e;
      } finally {
        db.release();
      }
      const binding = JSON.parse(f.actor.binding);
      const headers = {
        Authorization: `Bearer ${token}`,
        "x-installation-id": binding[0],
        "x-auth-context-id": binding[1],
      };
      const original = vi.fn(createOriginalVerifier(SUPABASE_URL, key));
      const deps = {
        verify: createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY),
        db: caller.db,
        original,
      };
      const call = async (input: unknown) => {
        const response = await nativeUpload(
          new Request("http://local/api/media/native-v2", {
            method: "POST",
            headers,
            body: JSON.stringify(input),
          }),
          deps,
        );
        return uploadResultSchema.parse(await response.json());
      };
      const bytes = Buffer.from("preserved synthetic recovery original");
      const sha = createHash("sha256").update(bytes).digest("hex");
      const book = async () => {
        const result = await call({
          action: "reserve",
          observationId: f!.observation,
          operationId: randomUUID(),
          size: bytes.length,
          mime: "image/jpeg",
          sha256: sha,
        });
        if (result.status !== "reserved") throw new Error("booking failed");
        paths.push(result.reservation.storage_path);
        return result.reservation;
      };
      const uploaded = await book(),
        absent = await book(),
        mismatch = await book();
      expect(
        (
          await clients.creator.storage
            .from("v2-media")
            .upload(uploaded.storage_path, bytes, { contentType: "image/jpeg", upsert: false })
        ).error,
      ).toBeNull();
      expect(
        (
          await clients.creator.storage
            .from("v2-media")
            .upload(mismatch.storage_path, Buffer.alloc(bytes.length), {
              contentType: "image/jpeg",
              upsert: false,
            })
        ).error,
      ).toBeNull();
      const expire = await admin.connect();
      try {
        await expire.query("begin");
        await expire.query("set local session_replication_role='replica'");
        await expire.query(
          "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 minute' where id=any($1::uuid[])",
          [[uploaded.id, absent.id, mismatch.id]],
        );
        await expire.query("commit");
      } finally {
        await expire.query("rollback");
        expire.release();
      }
      const reference = (r: Reservation, action = "reconcile") => ({
        action,
        reservationId: r.id,
        operationId: r.operation_id,
      });
      // Expiration still rejects even a new INSERT at the correct reserved key.
      expect(
        (
          await clients.creator.storage
            .from("v2-media")
            .upload(absent.storage_path, bytes, { contentType: "image/jpeg", upsert: false })
        ).error,
      ).not.toBeNull();
      expect((await call(reference(absent))).status).toBe("expired");
      expect((await call(reference(mismatch))).status).toBe("uncertain");
      expect((await call(reference(uploaded))).status).toBe("matched");
      // COMMIT succeeds but its acknowledgment is lost to the foreground caller.
      let pending: string | null = JSON.stringify({
        intent: {
          observationId: f.observation,
          operationId: uploaded.operation_id,
          size: bytes.length,
          mime: "image/jpeg",
          sha256: sha,
        },
        reservation: uploaded,
      });
      const journal = {
        read: () => pending,
        write: (value: string | null) => {
          pending = value;
        },
      };
      const operation = new NativeMediaOperation(f.observation, () => {}, journal);
      const from = vi.spyOn(clients.creator.storage, "from");
      const native = {
        assertCurrent() {},
        storage: clients.creator.storage,
        call: async (input: unknown) => {
          const result = await call(input);
          if ((input as { action: string }).action === "finalize")
            throw new Error("lost COMMIT acknowledgment");
          return result;
        },
      };
      await operation.select(
        new File([bytes], "synthetic.jpg", { type: "image/jpeg" }),
        native.assertCurrent,
      );
      await operation.run(native);
      expect(operation.state.phase).toBe("uncertain");
      expect(pending).not.toBeNull();
      const verifiedReads = original.mock.calls.length;
      const recovered = new NativeMediaOperation(f.observation, () => {}, journal);
      await recovered.run({ ...native, call }); // restart without a File
      expect(recovered.state.phase).toBe("finalized");
      expect(recovered.state.receipt?.operation_id).toBe(uploaded.operation_id);
      expect(from).not.toHaveBeenCalled();
      from.mockRestore();
      expect(original).toHaveBeenCalledTimes(verifiedReads); // existing receipt, zero byte re-read/re-send
      expect(
        (
          await clients.creator.storage
            .from("v2-media")
            .upload(uploaded.storage_path, bytes, { contentType: "image/jpeg", upsert: false })
        ).error,
      ).not.toBeNull();
      expect(
        (
          await admin.query(
            "select count(*)::int n from public.media_assets where observation_id=$1 and client_sync_id=any($2::uuid[])",
            [f.observation, [uploaded.operation_id, absent.operation_id, mismatch.operation_id]],
          )
        ).rows[0].n,
      ).toBe(1);
      const downloaded = await server.storage.from("v2-media").download(uploaded.storage_path);
      expect(downloaded.error).toBeNull();
      expect(Buffer.from(await downloaded.data!.arrayBuffer())).toEqual(bytes);
    } finally {
      // Only synthetic files and users in this isolated loopback fixture.
      if (paths.length) await server.storage.from("v2-media").remove(paths);
      if (f) await cleanupFinalizationFixture(f);
      await caller.close();
    }
  },
);
