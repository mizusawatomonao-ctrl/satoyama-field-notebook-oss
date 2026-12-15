import { createHash, randomInt, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
import * as database from "../../src/lib/media/native-v2/db";
import { POST } from "../../src/app/api/media/native-v2/route";
import { NativeMediaOperation } from "../../src/lib/media/native-v2/operation";
import {
  uploadResultSchema,
  type Reservation,
  type UploadResult,
} from "../../src/lib/media/native-v2/contract";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { labels, type Label } from "../fixtures/m3-media";
import { finalizationFixture, type FinalizationFixture } from "../fixtures/r3-finalization";
import { cleanupFinalizationFixture, dedicatedUploadCaller } from "../fixtures/r3-server";
import type { TestUser } from "../rls/db";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";
import { orphanCrashFixture } from "./s3-orphan-fixture";

afterAll(closeDb);
async function fixture(run: (x: Fixture) => Promise<void>) {
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const caller = await dedicatedUploadCaller();
  const clients = Object.fromEntries(
    labels.map((label) => [
      label,
      createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      }),
    ]),
  ) as Record<Label, SupabaseClient>;
  const users = {} as Record<Label, TestUser>,
    tokens = {} as Record<Label, string>;
  const server = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let f: FinalizationFixture | undefined;
  const paths: string[] = [];
  try {
    for (const label of labels) {
      const email = `resume-${label}-${randomUUID()}@stack-test.local`;
      const { data, error } = await clients[label].auth.signUp({
        email,
        password: "Passw0rd!resume-local",
      });
      if (error || !data.user || !data.session) throw new Error("local signup failed");
      users[label] = { id: data.user.id, email };
      tokens[label] = data.session.access_token;
    }
    const db = await admin.connect();
    try {
      await db.query("begin");
      f = await finalizationFixture(db, users);
      await db.query("commit");
    } finally {
      await db.query("rollback");
      db.release();
    }
    const binding = JSON.parse(f.actor.binding),
      headers = {
        Authorization: `Bearer ${tokens.creator}`,
        "x-installation-id": binding[0],
        "x-auth-context-id": binding[1],
      };
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
    vi.stubEnv("NATIVE_MEDIA_RESUME_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", SUPABASE_URL);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SUPABASE_ANON_KEY);
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_STORAGE_KEY", process.env.SUPABASE_SERVICE_ROLE_KEY!);
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_DATABASE_URL", caller.config.connectionString);
    // Production TLS validation is unchanged. This loopback fixture alone supplies local DB config.
    vi.spyOn(database, "uploadDbConfig").mockReturnValue(caller.config);
    const response = (input: unknown, requestHeaders: Record<string, string> = headers) =>
      POST(
        new Request("http://local/api/media/native-v2", {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(input),
        }),
      );
    const call = async (input: unknown): Promise<UploadResult> =>
      uploadResultSchema.parse(await (await response(input)).json());
    const bytes = Buffer.alloc(128 * 1024 + 37, 0x73),
      sha = createHash("sha256").update(bytes).digest("hex"),
      blob = () => new Blob([bytes], { type: "image/jpeg" });
    const book = async () => {
      const result = await call({
        action: "reserve",
        observationId: f!.observation,
        operationId: randomUUID(),
        size: bytes.length,
        mime: "image/jpeg",
        sha256: sha,
      });
      if (result.status !== "reserved") throw new Error("local booking failed");
      paths.push(result.reservation.storage_path);
      return result.reservation;
    };
    const expire = async (r: Reservation) => {
      const c = await admin.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role='replica'");
        await c.query(
          "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 minute',state='uncertain' where id=$1",
          [r.id],
        );
        await c.query("commit");
      } finally {
        await c.query("rollback");
        c.release();
      }
    };
    const ref = (r: Reservation, action = "reconcile", requestId?: string) => ({
      action,
      reservationId: r.id,
      operationId: r.operation_id,
      ...(requestId ? { requestId } : {}),
    });
    const upload = (r: Reservation, body: Blob = blob()) =>
      clients.creator.storage
        .from("v2-media")
        .upload(r.storage_path, body, { contentType: "image/jpeg", upsert: false });
    const download = async (r: Reservation) => {
      const v = await server.storage.from("v2-media").download(r.storage_path);
      expect(v.error).toBeNull();
      return Buffer.from(await v.data!.arrayBuffer());
    };
    await run({
      f,
      clients,
      server,
      tokens,
      headers,
      response,
      call,
      bytes,
      sha,
      blob,
      book,
      expire,
      ref,
      upload,
      download,
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (paths.length) await server.storage.from("v2-media").remove(paths);
    if (f) {
      const c = await admin.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role='replica'");
        await c.query(
          "delete from private.media_upload_resume_permits where reservation_id in (select id from private.media_upload_reservations where observation_id=$1)",
          [f.observation],
        );
        await c.query("commit");
      } finally {
        c.release();
      }
      await cleanupFinalizationFixture(f);
    }
    await caller.close();
  }
}
type Fixture = {
  f: FinalizationFixture;
  clients: Record<Label, SupabaseClient>;
  server: SupabaseClient;
  tokens: Record<Label, string>;
  headers: Record<string, string>;
  response: (input: unknown, headers?: Record<string, string>) => Promise<Response>;
  call: (input: unknown) => Promise<UploadResult>;
  bytes: Buffer<ArrayBuffer>;
  sha: string;
  blob: () => Blob;
  book: () => Promise<Reservation>;
  expire: (r: Reservation) => Promise<void>;
  ref: (r: Reservation, action?: string, requestId?: string) => unknown;
  upload: (
    r: Reservation,
    body?: Blob,
  ) => ReturnType<ReturnType<ReturnType<typeof createClient>["storage"]["from"]>["upload"]>;
  download: (r: Reservation) => Promise<Buffer>;
};

it.skipIf(!STACK_AVAILABLE)(
  "real S3: process crash after PUT leaves an orphan; same-key resume preserves its physical bytes",
  async () =>
    fixture(async (x) => {
      const crash = orphanCrashFixture(),
        r = await x.book(),
        gate = randomInt(10_000, 2_000_000_000),
        suffix = randomUUID().replaceAll("-", ""),
        trigger = `r3_orphan_${suffix}`;
      const blocker = await admin.connect();
      let killed = false;
      let original: Promise<{ error: unknown }> | undefined;
      try {
        await blocker.query("select pg_advisory_lock($1)", [gate]);
        // Permission probes use version '1'. Only the final metadata INSERT
        // (fresh UUID version) runs AFTER the real S3 PUT and pauses here.
        await admin.query(
          `create function private.${trigger}() returns trigger language plpgsql as $$ begin if new.bucket_id='v2-media' and new.name='${r.storage_path}' and new.version<>'1' then perform pg_advisory_xact_lock(${gate});end if;return new;end;$$`,
        );
        await admin.query(
          `create trigger ${trigger} before insert on storage.objects for each row execute function private.${trigger}()`,
        );
        original = Promise.resolve(x.upload(r)).catch((error: unknown) => ({ error }));
        const deadline = Date.now() + 10_000;
        let waiting = false;
        while (Date.now() < deadline) {
          waiting = (
            await admin.query(
              "select exists(select 1 from pg_locks where locktype='advisory' and objid=$1 and not granted) yes",
              [gate],
            )
          ).rows[0].yes;
          if (waiting) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(waiting).toBe(true);
        const orphan = crash.snapshot(r.storage_path);
        expect(orphan).toHaveLength(1);
        expect(orphan[0]).toMatchObject({ size: x.bytes.length, sha256: x.sha });
        expect(
          (
            await admin.query("select count(*)::int n from storage.objects where name=$1", [
              r.storage_path,
            ])
          ).rows[0].n,
        ).toBe(0);

        // Kill before DB commit/error handling: no catch can queue or perform
        // cleanup. Do not manufacture an orphan by deleting a Storage DB row.
        crash.kill();
        killed = true;
        expect((await original).error).not.toBeNull();
        await blocker.query("select pg_advisory_unlock($1)", [gate]);
        await admin.query(`drop trigger ${trigger} on storage.objects`);
        await crash.restart();
        killed = false;
        expect(crash.snapshot(r.storage_path)).toEqual(orphan);
        expect(
          (
            await admin.query("select count(*)::int n from storage.objects where name=$1", [
              r.storage_path,
            ])
          ).rows[0].n,
        ).toBe(0);

        await x.expire(r);
        expect((await x.call(x.ref(r))).status).toBe("expired"); // API GET cannot see orphan
        expect((await x.call(x.ref(r, "resume", randomUUID()))).status).toBe("resumable");
        expect((await x.upload(r)).error).toBeNull();
        const after = crash.snapshot(r.storage_path);
        expect(after).toHaveLength(2);
        expect(after.filter((object) => object.key === orphan[0].key)).toEqual(orphan);
        const fresh = after.find((object) => object.key !== orphan[0].key)!;
        expect(fresh).toMatchObject({ size: x.bytes.length, sha256: x.sha });
        const row = (
          await admin.query("select version from storage.objects where name=$1", [r.storage_path])
        ).rows[0];
        expect(fresh.key.endsWith(row.version)).toBe(true);
        expect(orphan[0].key.endsWith(row.version)).toBe(false);
        expect(await x.download(r)).toEqual(x.bytes);
        expect((await x.call(x.ref(r, "finalize"))).status).toBe("finalized");
        expect((await x.call(x.ref(r, "resume", randomUUID()))).status).toBe("finalized");
        expect(crash.snapshot(r.storage_path)).toEqual(after);
        expect(
          (
            await admin.query(
              "select count(*)::int n from public.media_assets where client_sync_id=$1",
              [r.operation_id],
            )
          ).rows[0].n,
        ).toBe(1);
        console.log(
          "[resume-orphan] real PUT/crash: DB rows 0, S3 original 1; S3 bucket versioning OFF; resume: distinct physical keys 2, both SHA/size match, original retained, Media 1",
        );
      } finally {
        await blocker.query("select pg_advisory_unlock_all()");
        if (original) await original;
        await admin.query(`drop trigger if exists ${trigger} on storage.objects`);
        await admin.query(`drop function if exists private.${trigger}()`);
        if (killed) await crash.restart();
        blocker.release();
      }
    }),
);

it.skipIf(!STACK_AVAILABLE)(
  "real S3: OFF admits nothing; explicit resume survives lost acknowledgment/restart, keeps IDs and creates one receipt",
  async () =>
    fixture(async (x) => {
      const r = await x.book();
      await x.expire(r);
      const facts = (
        await admin.query(
          "select to_jsonb(r)-array['state','state_changed_at'] row from private.media_upload_reservations r where id=$1",
          [r.id],
        )
      ).rows[0].row;
      expect((await x.upload(r)).error).not.toBeNull();
      vi.stubEnv("NATIVE_MEDIA_RESUME_ENABLED", "false");
      expect((await x.response(x.ref(r, "resume", randomUUID()))).status).toBe(404);
      expect(
        (
          await admin.query(
            "select count(*)::int n from private.media_upload_resume_permits where reservation_id=$1",
            [r.id],
          )
        ).rows[0].n,
      ).toBe(0);
      let pending: string | null = JSON.stringify({
        intent: {
          observationId: r.observation_id,
          operationId: r.operation_id,
          size: x.bytes.length,
          mime: "image/jpeg",
          sha256: x.sha,
        },
        reservation: r,
      });
      const journal = {
        read: () => pending,
        write: (v: string | null) => {
          pending = v;
        },
      };
      const from = vi.spyOn(x.clients.creator.storage, "from");
      const deps = { assertCurrent() {}, storage: x.clients.creator.storage, call: x.call };
      const operation = new NativeMediaOperation(r.observation_id, () => {}, journal);
      await operation.select(
        new File([x.bytes], "original.jpg", { type: "image/jpeg" }),
        deps.assertCurrent,
      );
      await operation.run(deps); // background/reload/default call never issues a permit
      expect(from).not.toHaveBeenCalled();
      vi.stubEnv("NATIVE_MEDIA_RESUME_ENABLED", "true");
      await operation.run(
        {
          ...deps,
          call: async (input: unknown) => {
            const result = await x.call(input);
            if ((input as { action: string }).action === "resume")
              throw new Error("permit acknowledgment lost");
            return result;
          },
        },
        { resumeExpired: true },
      );
      expect(operation.state.phase).toBe("uncertain");
      expect(from).not.toHaveBeenCalled();
      const request = JSON.parse(pending!).resume_requests[0].request_id;
      const before = (
        await admin.query(
          "select id,request_id from private.media_upload_resume_permits where reservation_id=$1",
          [r.id],
        )
      ).rows;
      expect(before).toHaveLength(1);
      expect(before[0].request_id).toBe(request);
      const recovered = new NativeMediaOperation(r.observation_id, () => {}, journal);
      await recovered.select(
        new File([x.bytes], "original.jpg", { type: "image/jpeg" }),
        deps.assertCurrent,
      );
      await recovered.run(deps, { resumeExpired: true });
      expect(recovered.state.phase).toBe("finalized");
      expect(from).toHaveBeenCalledTimes(1);
      from.mockRestore();
      expect(
        (
          await admin.query(
            "select id,request_id from private.media_upload_resume_permits where reservation_id=$1",
            [r.id],
          )
        ).rows,
      ).toEqual(before);
      expect(
        (
          await admin.query(
            "select to_jsonb(r)-array['state','state_changed_at'] row from private.media_upload_reservations r where id=$1",
            [r.id],
          )
        ).rows[0].row,
      ).toEqual(facts);
      expect(await x.download(r)).toEqual(x.bytes);
      expect((await x.call(x.ref(r, "resume", randomUUID()))).status).toBe("finalized");
      expect(
        (
          await admin.query(
            "select count(*)::int n from public.media_assets where client_sync_id=$1",
            [r.operation_id],
          )
        ).rows[0].n,
      ).toBe(1);
    }),
);

it.skipIf(!STACK_AVAILABLE)(
  "real S3: delayed old HTTP upload and concurrent explicit retry never overwrite the winning exact key",
  async () =>
    fixture(async (x) => {
      const r = await x.book(),
        gate = randomInt(10_000, 2_000_000_000),
        suffix = randomUUID().replaceAll("-", "");
      const blocker = await admin.connect();
      let old: ReturnType<typeof x.upload> | undefined,
        newUpload: ReturnType<typeof x.upload> | undefined;
      const fn = `r3_resume_delay_${suffix}`,
        trigger = `r3_resume_delay_${suffix}`;
      try {
        await blocker.query("select pg_advisory_lock($1)", [gate]);
        await admin.query(
          `create function private.${fn}() returns trigger language plpgsql as $$ begin if new.bucket_id='v2-media' and new.name='${r.storage_path}' then perform pg_advisory_xact_lock(${gate});end if;return new;end;$$`,
        );
        await admin.query(
          `create trigger ${trigger} after insert on storage.objects for each row execute function private.${fn}()`,
        );
        old = x.upload(r); // request begins with the original reservation still valid
        const deadline = Date.now() + 10_000;
        let waiting = false;
        while (Date.now() < deadline) {
          waiting = (
            await admin.query(
              "select exists(select 1 from pg_locks where locktype='advisory' and objid=$1 and not granted) yes",
              [gate],
            )
          ).rows[0].yes;
          if (waiting) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(waiting).toBe(true); // actual Storage SQL admission reached AFTER INSERT barrier
        await x.expire(r);
        expect((await x.call(x.ref(r, "resume", randomUUID()))).status).toBe("resumable");
        newUpload = x.upload(r);
        // Observe both real Storage requests in SQL before releasing the old
        // request. Merely constructing two promises is not concurrency proof.
        const concurrentDeadline = Date.now() + 10_000;
        let concurrent = false;
        while (Date.now() < concurrentDeadline) {
          concurrent = (
            await admin.query(
              "select count(distinct l.pid)>=2 yes from pg_locks l join pg_stat_activity a on a.pid=l.pid where not l.granted and a.usename='supabase_storage_admin'",
            )
          ).rows[0].yes;
          if (concurrent) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(concurrent).toBe(true);
        await blocker.query("select pg_advisory_unlock($1)", [gate]);
        const results = await Promise.all([old, newUpload]);
        expect(results.filter((v) => !v.error)).toHaveLength(1);
        expect(results.filter((v) => v.error)).toHaveLength(1);
        expect(await x.download(r)).toEqual(x.bytes);
        expect(
          (await x.upload(r, new Blob([Buffer.alloc(x.bytes.length)], { type: "image/jpeg" })))
            .error,
        ).not.toBeNull();
        expect(await x.download(r)).toEqual(x.bytes); // losing/late request cannot replace bytes
        expect((await x.call(x.ref(r, "finalize"))).status).toBe("finalized");
        expect((await x.call(x.ref(r, "finalize"))).status).toBe("finalized");
        expect(
          (
            await admin.query(
              "select count(*)::int n from public.media_assets where client_sync_id=$1",
              [r.operation_id],
            )
          ).rows[0].n,
        ).toBe(1);
      } finally {
        await blocker.query("select pg_advisory_unlock_all()");
        await Promise.allSettled([old, newUpload].filter(Boolean));
        await admin.query(`drop trigger if exists ${trigger} on storage.objects`);
        await admin.query(`drop function if exists private.${fn}()`);
        blocker.release();
      }
    }),
);

it.skipIf(!STACK_AVAILABLE)(
  "real S3: current authority loss rejects issue, new INSERT and matching-byte finalization; direct capabilities stay closed",
  async () =>
    fixture(async (x) => {
      const present = await x.book(),
        absent = await x.book(),
        bad = await x.book();
      for (const r of [present, absent, bad]) {
        await x.expire(r);
        expect((await x.call(x.ref(r, "resume", randomUUID()))).status).toBe("resumable");
      }
      expect((await x.upload(present)).error).toBeNull();
      expect(
        (await x.upload(bad, new Blob([Buffer.alloc(x.bytes.length)], { type: "image/jpeg" })))
          .error,
      ).toBeNull();
      expect((await x.call(x.ref(bad, "finalize"))).status).toBe("uncertain");
      expect((await x.call(x.ref(bad, "resume", randomUUID()))).status).toBe("uncertain");
      expect(
        (
          await admin.query(
            "select count(*)::int n from private.media_upload_resume_permits where reservation_id=$1",
            [bad.id],
          )
        ).rows[0].n,
      ).toBe(1);
      const storage = x.clients.creator.storage.from("v2-media");
      expect((await storage.download(present.storage_path)).error).not.toBeNull();
      expect((await storage.list()).data ?? []).toHaveLength(0);
      expect((await storage.update(present.storage_path, x.blob())).error).not.toBeNull();
      const removed = await storage.remove([present.storage_path]);
      expect(removed.error !== null || removed.data?.length === 0).toBe(true);
      expect((await storage.createSignedUploadUrl(absent.storage_path)).error).not.toBeNull();
      expect(
        (await storage.upload(`${x.f.actor.subject}/unreserved`, x.blob(), { upsert: false }))
          .error,
      ).not.toBeNull();
      expect(
        (
          await x.clients.other.storage
            .from("v2-media")
            .upload(absent.storage_path, x.blob(), { upsert: false })
        ).error,
      ).not.toBeNull();
      const tus = await fetch(`${SUPABASE_URL}/storage/v1/upload/resumable`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: x.headers.Authorization,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": String(x.bytes.length),
          "Upload-Metadata": `bucketName ${Buffer.from("v2-media").toString("base64")},objectName ${Buffer.from(absent.storage_path).toString("base64")},contentType ${Buffer.from("image/jpeg").toString("base64")}`,
        },
      });
      expect(tus.status).toBe(403);
      expect(tus.headers.get("location")).toBeNull();
      const request = randomUUID();
      for (const [change, restore, values] of [
        [
          "update public.surveys set ended_at=clock_timestamp() where id=$1",
          "update public.surveys set ended_at=null where id=$1",
          [x.f.survey],
        ],
        [
          "update public.surveys set archived_at=clock_timestamp() where id=$1",
          "update public.surveys set archived_at=null where id=$1",
          [x.f.survey],
        ],
        [
          "update public.session_memberships set role='viewer' where survey_id=$1 and participant_id=$2",
          "update public.session_memberships set role='contributor' where survey_id=$1 and participant_id=$2",
          [
            x.f.survey,
            x.f.actor.subject === x.f.actors.creator.id ? x.f.actors.creator.participant : "",
          ],
        ],
        [
          "update public.participant_auth_bindings set binding_epoch=binding_epoch+1 where id=$1",
          "update public.participant_auth_bindings set binding_epoch=binding_epoch-1 where id=$1",
          [x.f.binding.id],
        ],
      ] as [string, string, unknown[]][]) {
        const mutate = async (sql: string) => {
          const db = await admin.connect();
          try {
            await db.query("begin");
            await db.query("set local session_replication_role='replica'");
            await db.query(sql, values);
            await db.query("commit");
          } finally {
            await db.query("rollback");
            db.release();
          }
        };
        await mutate(change);
        try {
          expect((await x.response(x.ref(absent, "resume", request))).status).toBe(503);
          expect((await x.upload(absent)).error).not.toBeNull();
          expect((await x.response(x.ref(present, "finalize"))).status).toBe(503);
        } finally {
          await mutate(restore);
        }
      }
      await x.clients.creator.auth.signOut({ scope: "global" });
      expect((await x.response(x.ref(absent, "resume", request))).status).not.toBe(200);
      // Reuse the old bearer explicitly; the SQL Auth-session check must reject it.
      const stale = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        accessToken: async () => x.tokens.creator,
      });
      expect(
        (
          await stale.storage
            .from("v2-media")
            .upload(absent.storage_path, x.blob(), { upsert: false })
        ).error,
      ).not.toBeNull();
      expect((await x.response(x.ref(present, "finalize"))).status).not.toBe(200);
      expect(
        (
          await admin.query(
            "select count(*)::int n from public.media_assets where observation_id=$1 and client_sync_id=any($2::uuid[])",
            [x.f.observation, [present.operation_id, absent.operation_id, bad.operation_id]],
          )
        ).rows[0].n,
      ).toBe(0);
    }),
);

it.skipIf(!STACK_AVAILABLE)(
  "real S3: expired permits cannot INSERT or renew; a fresh explicit request retains the old permit",
  async () =>
    fixture(async (x) => {
      const r = await x.book();
      await x.expire(r);
      const nonce = randomUUID();
      const first = await x.call(x.ref(r, "resume", nonce));
      if (first.status !== "resumable") throw new Error("expected issued permit");
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("set local session_replication_role='replica'");
        await db.query(
          "update private.media_upload_resume_permits set issued_at=statement_timestamp()-interval '20 minutes',expires_at=statement_timestamp()-interval '5 minutes' where id=$1",
          [first.permit.id],
        );
        await db.query("commit");
      } finally {
        await db.query("rollback");
        db.release();
      }
      const expired = await x.call(x.ref(r, "resume", nonce));
      expect(expired.status).toBe("resume_expired");
      if (expired.status !== "resume_expired") throw new Error("expected unchanged expired permit");
      expect(expired.permit.id).toBe(first.permit.id);
      expect((await x.upload(r)).error).not.toBeNull();
      const next = await x.call(x.ref(r, "resume", randomUUID()));
      expect(next.status).toBe("resumable");
      expect((await x.upload(r)).error).toBeNull();
      expect((await x.call(x.ref(r, "finalize"))).status).toBe("finalized");
      expect(
        (
          await admin.query(
            "select count(*)::int n from private.media_upload_resume_permits where reservation_id=$1",
            [r.id],
          )
        ).rows[0].n,
      ).toBe(2);
    }),
);
