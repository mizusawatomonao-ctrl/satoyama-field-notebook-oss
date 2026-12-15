import { createHash, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import * as database from "../../src/lib/media/native-v2/db";
import { POST } from "../../src/app/api/media/native-v2/route";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createOriginalVerifier } from "../../src/lib/media/native-v2/storage";
import { nativeUpload } from "../../src/lib/media/native-v2/protocol";
import { uploadNativeOriginal } from "../../src/lib/media/native-v2/upload";
import { NativeMediaOperation } from "../../src/lib/media/native-v2/operation";
import { ObservationMediaSave } from "../../src/lib/media/native-v2/observation-save";
import {
  uploadResultSchema,
  type UploadResult,
  type Reservation,
} from "../../src/lib/media/native-v2/contract";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { labels, type Label } from "../fixtures/m3-media";
import { finalizationFixture, type FinalizationFixture } from "../fixtures/r3-finalization";
import {
  allFixtureRequests,
  cleanupFinalizationFixture,
  dedicatedUploadCaller,
} from "../fixtures/r3-server";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "./config";
import type { TestUser } from "../rls/db";
afterAll(closeDb);

describe.skipIf(!STACK_AVAILABLE)(
  "R3-U2 real Auth / reservation / standard upload / receipt",
  () => {
    it("enables locally, finalizes actual bytes once, reconciles losses, and preserves all denials", async () => {
      expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
      expect(key).toBeTruthy();
      const users = {} as Record<Label, TestUser>,
        clients = {} as Record<Label, SupabaseClient>,
        headers = {} as Record<Label, Record<string, string>>;
      const caller = await dedicatedUploadCaller();
      let f: FinalizationFixture | undefined;
      const objects: string[] = [];
      const server = createClient(SUPABASE_URL, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      try {
        for (const label of labels) {
          const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
            auth: { persistSession: false, autoRefreshToken: false },
          });
          const email = `r3u2-${label}-${randomUUID()}@stack-test.local`;
          const { data, error } = await client.auth.signUp({
            email,
            password: "Passw0rd!r3u2-local",
          });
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
        // Actual route with flag exactly ON. Only its DB TLS configuration is
        // replaced for this disposable loopback Stack, never its Auth or DB logic.
        vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
        vi.stubEnv("NATIVE_MEDIA_UPLOAD_DATABASE_URL", caller.config.connectionString);
        vi.stubEnv("NATIVE_MEDIA_UPLOAD_STORAGE_KEY", key);
        vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", SUPABASE_URL);
        vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SUPABASE_ANON_KEY);
        vi.spyOn(database, "uploadDbConfig").mockReturnValue(caller.config);
        // Parallel HTTP callers need independent installation contexts: each
        // verification updates last_activity_at, while reserve/finalize takes
        // a fail-closed NOWAIT share lock on that context. Keep the same user
        // and canonical binding without making the fixture contend with itself.
        const parallelHeaders: Record<string, string>[] = [];
        for (let i = 0; i < 3; i++) {
          const installation = randomUUID();
          const context = await clients.creator.rpc("ensure_device_installation_context", {
            p_installation_id: installation,
          });
          expect(context.error).toBeNull();
          parallelHeaders.push({
            ...headers.creator,
            "x-installation-id": installation,
            "x-auth-context-id": context.data[0].auth_context_id,
          });
        }
        const request = (
          input: unknown,
          label: Label = "creator",
          contextHeaders = headers[label],
        ) =>
          new Request("http://local/api/media/native-v2", {
            method: "POST",
            headers: contextHeaders,
            body: JSON.stringify(input),
          });
        const call = async (
          input: unknown,
          label: Label = "creator",
          contextHeaders = headers[label],
        ): Promise<UploadResult> => {
          const response = await POST(request(input, label, contextHeaders));
          expect(response.status).toBe(200);
          // Verify the real wire response with U3's browser validator.
          return uploadResultSchema.parse(await response.json());
        };
        const concurrentCalls = (input: unknown) =>
          allFixtureRequests(parallelHeaders.map((h) => call(input, "creator", h)));
        const bytes = Buffer.alloc(1024 * 1024 + 11, 0x47),
          sha = createHash("sha256").update(bytes).digest("hex");
        const intent = {
          action: "reserve",
          observationId: f.observation,
          operationId: randomUUID(),
          size: bytes.length,
          mime: "video/mp4",
          sha256: sha,
        };
        for (const label of ["other", "viewer", "administrator"] as const)
          expect((await POST(request(intent, label))).status).toBe(503);
        expect(
          (
            await POST(
              new Request("http://local", { method: "POST", body: JSON.stringify(intent) }),
            )
          ).status,
        ).toBe(503);
        const bookings = await concurrentCalls(intent);
        const booked = bookings[0];
        expect(bookings).toEqual(Array(3).fill(booked));
        expect(booked.status).toBe("reserved");
        const r = (booked as { reservation: Reservation }).reservation;
        objects.push(r.storage_path);
        const reference = { reservationId: r.id, operationId: r.operation_id };
        expect((await call({ ...reference, action: "reconcile" })).status).toBe("missing");
        // Dedicated connector performs the real normal upload, then server digest
        // verification/finalization. No TUS implementation is imported by it.
        const result = await uploadNativeOriginal(new Blob([bytes], { type: "video/mp4" }), r, {
          storage: clients.creator.storage,
          reconcile: () => call({ ...reference, action: "reconcile" }),
          finalize: () => call({ ...reference, action: "finalize" }),
        });
        expect(result.status).toBe("finalized");
        if (result.status !== "finalized") throw new Error("no receipt");
        expect(result.receipt.verified_sha256).toBe(sha);
        expect(result.receipt.verified_size_bytes).toBe(bytes.length);
        // U3's actual state machine: reserve, SDK upload, server bytes/receipt,
        // lost finalize response, descriptor recovery without another upload.
        let pending: string | null = null;
        const journal = {
          read: () => pending,
          write: (value: string | null) => {
            pending = value;
          },
        };
        const ui = new NativeMediaOperation(f.observation, () => {}, journal);
        const uiFile = new File(["U3 synthetic original"], "u3.jpg", { type: "image/jpeg" });
        await ui.select(uiFile, () => {});
        let loseResponse = true;
        const uiDeps = {
          assertCurrent() {},
          storage: clients.creator.storage,
          call: async (input: unknown) => {
            const response = await call(input);
            if ((input as { action: string }).action === "finalize" && loseResponse) {
              loseResponse = false;
              throw new Error("receipt response lost");
            }
            return response;
          },
        };
        await ui.run(uiDeps);
        if (ui.reservation) objects.push(ui.reservation.storage_path);
        expect(ui.state.phase).toBe("uncertain");
        expect(ui.file).toBe(uiFile);
        const recovered = new NativeMediaOperation(f.observation, () => {}, journal);
        expect(recovered.file).toBeUndefined();
        await recovered.run(uiDeps);
        expect(recovered.state.phase).toBe("finalized");
        expect(recovered.state.receipt?.verified_sha256).toBe(
          createHash("sha256").update("U3 synthetic original").digest("hex"),
        );
        // Android repair: the real coordinator, Auth/route/Storage/finalization
        // and DB must agree on each File's declared MIME. Bytes are synthetic;
        // this is not device camera/codec acceptance.
        for (const mimes of [["image/jpeg"], ["video/mp4"], ["image/jpeg", "video/mp4"]]) {
          let batchJournal: string | null = null;
          const batch = new ObservationMediaSave(() => {}, {
            read: () => batchJournal,
            write: (value) => {
              batchJournal = value;
            },
          });
          const selected = mimes.map((mime, i) => ({
            id: randomUUID(),
            file: new File(
              [`R3 repair bytes ${i}`],
              mime.startsWith("video/") ? "clip.mp4" : "photo.jpg",
              { type: mime },
            ),
          }));
          try {
            await batch.run(selected, {
              assertCurrent() {},
              ensureObservation: async () => {}, // Existing authorized fixture parent.
              syncObservation: async () => f!.observation,
              withMedia: async (work) => {
                await work({ assertCurrent() {}, call, storage: clients.creator.storage });
              },
            });
            expect(batch.completed).toBe(selected.length);
            for (const [i, entry] of batch.batch!.entries.entries()) {
              const op = batch.operations.get(entry.id)!;
              const receipt = op.state.receipt!;
              expect(entry.name).toBe(selected[i].file.name);
              expect(receipt.operation_id).toBe(op.intent!.operationId);
              expect(receipt.verified_mime_type).toBe(mimes[i]);
              expect(receipt.verified_sha256).toBe(entry.original!.sha256);
              const asset = (
                await admin.query(
                  "select observation_id,media_type,mime_type,file_size_bytes::int as file_size_bytes from public.media_assets where id=$1",
                  [receipt.media_asset_id],
                )
              ).rows[0];
              expect(asset).toMatchObject({
                observation_id: f.observation,
                media_type: mimes[i].startsWith("video/") ? "video" : "image",
                mime_type: mimes[i],
                file_size_bytes: selected[i].file.size,
              });
            }
          } finally {
            for (const op of batch.operations.values())
              if (op.reservation) objects.push(op.reservation.storage_path);
            batch.dispose();
          }
        }
        const concurrent = await concurrentCalls({ ...reference, action: "finalize" });
        expect(concurrent).toEqual(Array(3).fill(result));
        expect(await call(intent)).toMatchObject({ status: "reserved", reservation: { id: r.id } });
        expect((await POST(request({ ...intent, sha256: "00".repeat(32) }))).status).toBe(503);
        for (const label of ["other", "viewer", "administrator"] as const)
          expect((await POST(request({ ...reference, action: "finalize" }, label))).status).toBe(
            503,
          );
        const own = clients.creator.storage.from("v2-media");
        expect((await own.download(r.storage_path)).error).toBeTruthy();
        expect((await own.list(users.creator.id + "/native-v2")).data).toEqual([]);
        expect((await own.createSignedUrl(r.storage_path, 60)).error).toBeTruthy();
        expect(
          (
            await own.upload(r.storage_path, Buffer.from("overwrite"), {
              contentType: "video/mp4",
              upsert: true,
            })
          ).error,
        ).toBeTruthy();
        expect(
          (await own.update(r.storage_path, bytes, { contentType: "video/mp4" })).error,
        ).toBeTruthy();
        const deleted = await own.remove([r.storage_path]);
        expect(deleted.error !== null || deleted.data?.length === 0).toBe(true);
        // A different operation exercises unknown upload response and byte mismatch.
        const lostIntent = { ...intent, operationId: randomUUID() };
        const lost = ((await call(lostIntent)) as { reservation: Reservation }).reservation;
        objects.push(lost.storage_path);
        const lostRef = { reservationId: lost.id, operationId: lost.operation_id };
        expect(
          (await own.upload(lost.storage_path, bytes, { contentType: "video/mp4", upsert: false }))
            .error,
        ).toBeNull();
        const verify = createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY);
        const original = createOriginalVerifier(SUPABASE_URL, key);
        const failing = {
          ...caller.db,
          finish: async (...args: Parameters<typeof caller.db.finish>) => {
            await caller.db.finish(...args);
            throw new Error("COMMIT acknowledged by DB but lost to caller");
          },
        };
        const uncertain = await nativeUpload(request({ ...lostRef, action: "finalize" }), {
          verify,
          original,
          db: failing,
        });
        expect(uncertain.status).toBe(503);
        expect(await uncertain.json()).toEqual({ status: "uncertain" });
        expect((await call({ ...lostRef, action: "finalize" })).status).toBe("finalized");
        const bad = (
          (await call({ ...intent, operationId: randomUUID() })) as { reservation: Reservation }
        ).reservation;
        objects.push(bad.storage_path);
        expect(
          (
            await own.upload(bad.storage_path, Buffer.alloc(bytes.length, 0x00), {
              contentType: "video/mp4",
              upsert: false,
            })
          ).error,
        ).toBeNull();
        expect(
          await call({ action: "finalize", reservationId: bad.id, operationId: bad.operation_id }),
        ).toEqual({ status: "uncertain" });
        const parallel = (
          (await call({ ...intent, operationId: randomUUID() })) as { reservation: Reservation }
        ).reservation;
        objects.push(parallel.storage_path);
        expect(
          (
            await own.upload(parallel.storage_path, bytes, {
              contentType: "video/mp4",
              upsert: false,
            })
          ).error,
        ).toBeNull();
        const finals = await concurrentCalls({
          action: "finalize",
          reservationId: parallel.id,
          operationId: parallel.operation_id,
        });
        expect(finals[0].status).toBe("finalized");
        expect(finals).toEqual(Array(3).fill(finals[0]));
        for (const [wrongBytes, wrongMime] of [
          [bytes.subarray(0, 10), "video/mp4"],
          [bytes, "image/jpeg"],
        ] as const) {
          const wrong = (
            (await call({ ...intent, operationId: randomUUID() })) as { reservation: Reservation }
          ).reservation;
          objects.push(wrong.storage_path);
          expect(
            (
              await own.upload(wrong.storage_path, wrongBytes, {
                contentType: wrongMime,
                upsert: false,
              })
            ).error,
          ).toBeNull();
          expect(
            await call({
              action: "finalize",
              reservationId: wrong.id,
              operationId: wrong.operation_id,
            }),
          ).toEqual({ status: "uncertain" });
        }
        // Real Storage read failure must leave the reservation unconfirmed.
        const blocked = await nativeUpload(
          request({ action: "finalize", reservationId: bad.id, operationId: bad.operation_id }),
          {
            verify,
            db: caller.db,
            original: createOriginalVerifier(SUPABASE_URL, key, async () => {
              throw new Error("Storage unavailable");
            }),
          },
        );
        expect(await blocked.json()).toEqual({ status: "uncertain" });
        // Verify original still intact with server-only download.
        const stored = await server.storage.from("v2-media").download(r.storage_path);
        expect(stored.error).toBeNull();
        expect(
          createHash("sha256")
            .update(Buffer.from(await stored.data!.arrayBuffer()))
            .digest("hex"),
        ).toBe(sha);
        await admin.query(
          "update public.session_memberships set status='revoked',revoked_at=clock_timestamp(),revoked_by_participant_id=$2,revoke_reason='local fixture' where survey_id=$1 and participant_id=$2",
          [f.survey, f.actors.creator.participant],
        );
        expect((await POST(request({ ...reference, action: "finalize" }))).status).toBe(503);
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        if (objects.length) await server.storage.from("v2-media").remove(objects);
        if (f) await cleanupFinalizationFixture(f);
        await caller.close();
      }
    });
    it("settles a late reservation after a sibling fails before cleaning only its own fixture", async () => {
      const db = await admin.connect();
      let own: FinalizationFixture | undefined, other: FinalizationFixture | undefined;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let observed: Promise<void> | undefined;
      let lateWrite: Promise<unknown> | undefined;
      try {
        await db.query("begin");
        own = await finalizationFixture(db);
        // The shared M3 fixture uses one fixed derivative path. Give this
        // fixture its own synthetic path before keeping a second one alive.
        await db.query("set local session_replication_role='replica'");
        await db.query(
          "update public.media_derivatives set storage_path=storage_path||'/'||$1::text where media_asset_id=any($2::uuid[])",
          [own.observation, own.own],
        );
        await db.query("set local session_replication_role='origin'");
        other = await finalizationFixture(db);
        await db.query("commit");
        const fixture = own;
        const bindings = (
          await db.query(
            "select id from public.participant_auth_bindings where participant_id=any($1::uuid[])",
            [Object.values(fixture.actors).map((a) => a.participant)],
          )
        ).rows.map((r) => r.id);
        const otherBefore = (
          await db.query(
            "select to_jsonb(r) as row from private.media_upload_reservations r where id=$1",
            [other.reservation.id],
          )
        ).rows;
        const lateId = randomUUID();
        lateWrite = gate.then(() =>
          db.query(
            `insert into private.media_upload_reservations
           (id,operation_id,storage_bucket,storage_path,observation_id,survey_id,
            participant_id,auth_subject,binding_id,binding_epoch,membership_generation,
            expected_size_bytes,expected_mime_type,expected_sha256,expires_at)
           select $1::uuid,$2::uuid,storage_bucket,auth_subject::text||'/native-v2/'||($1::uuid)::text,
            observation_id,survey_id,participant_id,auth_subject,binding_id,binding_epoch,
            membership_generation,expected_size_bytes,expected_mime_type,expected_sha256,expires_at
           from private.media_upload_reservations where id=$3`,
            [lateId, randomUUID(), fixture.reservation.id],
          ),
        );
        const earlyError = new Error("synthetic request failure");
        let finished = false,
          failure: unknown;
        observed = allFixtureRequests([Promise.reject(earlyError), lateWrite]).then(
          () => {
            finished = true;
          },
          (error) => {
            failure = error;
            finished = true;
          },
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(finished).toBe(false);
        release();
        await observed;
        await lateWrite;
        expect(failure).toBe(earlyError);
        const late = (
          await db.query(
            "select binding_id,auth_subject,participant_id from private.media_upload_reservations where id=$1",
            [lateId],
          )
        ).rows[0];
        expect(late).toEqual({
          binding_id: fixture.binding.id,
          auth_subject: fixture.actors.creator.id,
          participant_id: fixture.actors.creator.participant,
        });
        await cleanupFinalizationFixture(fixture);
        own = undefined;
        expect(
          (
            await db.query(
              "select count(*)::int as count from private.media_upload_reservations where binding_id=any($1::uuid[])",
              [bindings],
            )
          ).rows[0].count,
        ).toBe(0);
        expect(
          (
            await db.query(
              "select to_jsonb(r) as row from private.media_upload_reservations r where id=$1",
              [other.reservation.id],
            )
          ).rows,
        ).toEqual(otherBefore);
      } finally {
        release();
        await Promise.allSettled([observed, lateWrite]);
        // A failing regression assertion must also drain the delayed writer.
        await db.query("rollback");
        db.release();
        if (own) await cleanupFinalizationFixture(own);
        if (other) await cleanupFinalizationFixture(other);
      }
    });
  },
);
