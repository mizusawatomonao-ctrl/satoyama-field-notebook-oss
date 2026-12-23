import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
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
import { createUploadIdentityVerifier } from "../../src/lib/media/native-v2/identity";
import { observationSearchPage } from "../../src/lib/field/owner-observation-search-contract";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createStoragePreparer } from "../../src/lib/media/delivery/storage";
import { registerDelivery } from "../../src/lib/media/delivery/control";
import { createOwnerObservationDeleteServer } from "../../src/lib/test-delete/observation-server";
import { createTestDeleteDb } from "../../src/lib/test-delete/server";
import { GET, POST } from "../../src/app/api/media/owner-preview/route";

async function checkScopedPreviewDisposal(
  f: FinalizationFixture,
  headers: Record<string, string>,
  target: { mediaId: string; path: string },
  original: { mediaId: string; storagePath: string; sha256: string },
  wholeObservation: string,
  historyObservation: string,
  historyTarget: { mediaId: string; path: string },
) {
  const role = "a_disposal_" + randomUUID().replaceAll("-", "");
  const password = randomUUID();
  const location = new URL(DATABASE_URL);
  location.username = role;
  location.password = password;
  const owner = f.actors.creator;
  const observations = [f.observation, wholeObservation, historyObservation];
  const connection = await admin.connect();
  let generation: string | undefined;
  try {
    await connection.query("begin; set local session_replication_role='replica'");
    await connection.query(
      "delete from public.session_memberships where survey_id=$1 and participant_id<>$2",
      [f.survey, owner.participant],
    );
    await connection.query(
      `insert into private.official_survey_create_operations(creator_participant_id,operation_id,survey_id,
        program_id,site_id,requested_start_mode,effective_started_at,effective_time_zone,created_at)
        select $1,$2,$3,$4,$5,'server_time',now(),'Asia/Tokyo',created_at from public.observations where id=$6`,
      [owner.participant, randomUUID(), f.survey, f.program, f.site, f.observation],
    );
    await connection.query("set local session_replication_role='origin'");
    await connection.query("select private.test_delete_manage_owner_account($1,$2,true)", [
      owner.id,
      owner.participant,
    ]);
    await connection.query(
      `create role ${role} login noinherit password '${password}'; grant test_delete_server to ${role}`,
    );
    const { rows } = await connection.query(
      `select private.disposal_configure(generation,array['owner_preview_only'],$1)::text generation
       from private.disposal_authority where singleton and cardinality(target_types)=0`,
      [role],
    );
    generation = rows[0].generation;
    await connection.query("commit");
    const config = { connectionString: location.href };
    const server = createOwnerObservationDeleteServer(
      {
        NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: SUPABASE_ANON_KEY,
        NATIVE_MEDIA_UPLOAD_STORAGE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
        TEST_DELETE_DATABASE_URL: location.href,
        TEST_DELETE_NO_MEDIA_ENABLED: "true",
        TEST_DELETE_UI_ENABLED: "true",
        TEST_DELETE_OBSERVATION_ENABLED: "true",
        TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED: "true",
        TEST_DELETE_DISPOSAL_AUTHORITY: JSON.stringify({
          version: 1,
          generation,
          types: ["owner_preview_only"],
        }),
      },
      createTestDeleteDb(config),
    );
    const request = () =>
      new Request("http://localhost/api/test-delete", {
        method: "POST",
        headers: { ...headers, "x-sfn-cleanup-status-version": "2" },
      });
    const verified = await createUploadIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY)(
      request(),
      AbortSignal.timeout(5_000),
    );
    const readEmpty = async () =>
      observationSearchPage.parse(
        await createTestDeleteDb(config).searchWithoutAttachments(verified, {
          action: "observation_search",
          surveyId: f.survey,
          unnamed: false,
          withoutAttachments: true,
        }),
      );
    const before = (await readEmpty()).rows.map((row) => row.id);
    for (const observationId of observations) expect(before).not.toContain(observationId);
    const historyChoice = {
      observationId: historyObservation,
      mediaId: historyTarget.mediaId,
      requestId: randomUUID(),
    };
    const historyReview = await server(request(), { action: "preview", ...historyChoice });
    if (historyReview.status !== "preview") throw new Error("history preview unavailable");
    expect(
      await server(request(), {
        action: "confirm",
        ...historyChoice,
        token: historyReview.token,
        confirmationVersion: 3,
        confirmed: true,
      }),
    ).toMatchObject({ status: "done", requestId: historyChoice.requestId });
    expect(await server(request(), { action: "inspect", ...historyChoice })).toMatchObject({
      status: "done",
      requestId: historyChoice.requestId,
    });
    expect((await readEmpty()).rows).toContainEqual(
      expect.objectContaining({
        id: historyObservation,
        attachmentState: "history_only",
      }),
    );
    const service = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    expect(
      (await service.storage.from("v2-previews").download(historyTarget.path)).error,
    ).not.toBeNull();
    const retainedOriginal = await service.storage.from("v2-media").download(original.storagePath);
    expect(retainedOriginal.error).toBeNull();
    expect(
      createHash("sha256")
        .update(Buffer.from(await retainedOriginal.data!.arrayBuffer()))
        .digest("hex"),
    ).toBe(original.sha256);
    expect(
      (
        await admin.query("select 1 from private.owner_preview_receipts where media_id=$1", [
          historyTarget.mediaId,
        ])
      ).rowCount,
    ).toBe(1);

    const choice = {
      requestId: randomUUID(),
      observationId: f.observation,
      mediaId: target.mediaId,
    };
    const review = await server(request(), { action: "preview", ...choice });
    expect(review.status).toBe("preview");
    if (review.status !== "preview") throw new Error("preview unavailable in synthetic scope");
    expect(review.summary.disposal).toMatchObject({
      previewOnly: true,
      wholeObservation: false,
      displays: 1,
    });
    const result = await server(request(), {
      action: "confirm",
      ...choice,
      token: review.token,
      confirmationVersion: 3,
      confirmed: true,
    });
    expect(result.status).toBe("done");
    expect((await server(request(), { action: "inspect", ...choice })).status).toBe("done");
    expect(
      (
        await admin.query(
          "select private.media_disposal_catalog('v2-previews',$1) is null absent",
          [target.path],
        )
      ).rows[0].absent,
    ).toBe(true);
    expect(
      (
        await admin.query("select 1 from private.owner_preview_receipts where media_id=$1", [
          target.mediaId,
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await admin.query(
          `select 1 from public.observations o join public.media_assets m on m.observation_id=o.id
       where o.id=$1 and o.archived_at is null and m.id=$2`,
          [f.observation, original.mediaId],
        )
      ).rowCount,
    ).toBe(1);
    // Both display keys must pass real Storage authorization and independent
    // readback before the new server connection can commit the archive.
    const whole = { observationId: wholeObservation, requestId: randomUUID() };
    const preview = await server(request(), { action: "preview", ...whole });
    if (preview.status !== "preview") throw new Error("whole preview unavailable");
    expect(preview.summary.disposal).toMatchObject({
      previewOnly: true,
      wholeObservation: true,
      displays: 2,
      originals: 0,
    });
    expect(
      await server(request(), {
        action: "confirm",
        ...whole,
        token: preview.token,
        confirmationVersion: 3,
        confirmed: true,
      }),
    ).toMatchObject({ status: "done", requestId: whole.requestId, previewOnly: true });
    expect(await server(request(), { action: "inspect", ...whole })).toMatchObject({
      status: "done",
      requestId: whole.requestId,
      previewOnly: true,
    });
    const retained = await admin.query(
      `select o.notes, o.archived_at, count(*)::int receipts,
              bool_and(private.media_disposal_catalog('v2-previews',s.storage_path) is null) absent
       from public.observations o join private.owner_preview_sources s on s.observation_id=o.id
       join private.owner_preview_receipts r using(media_id,operation_id,storage_path)
       where o.id=$1 group by o.id`,
      [wholeObservation],
    );
    expect(retained.rows).toEqual([
      {
        notes: "whole preview retained",
        archived_at: expect.any(Date),
        receipts: 2,
        absent: true,
      },
    ]);
  } finally {
    await connection.query("rollback");
    if (generation) {
      await connection.query("select private.disposal_configure($1,'{}',null)", [generation]);
      await connection.query("begin; set local session_replication_role='replica'");
      for (const relation of ["media_disposal_claims", "media_disposal_tombstones"]) {
        await connection.query(
          `delete from private.${relation} where job_id in
          (select id from private.test_delete_jobs where observation_id=any($1))`,
          [observations],
        );
      }
      await connection.query("delete from private.test_delete_jobs where observation_id=any($1)", [
        observations,
      ]);
      await connection.query("delete from private.test_delete_tombstones where auth_subject=$1", [
        owner.id,
      ]);
      await connection.query(
        "delete from private.test_delete_scopes where review_observation_id=any($1)",
        [observations],
      );
      await connection.query(
        "delete from private.test_delete_owner_accounts where auth_subject=$1",
        [owner.id],
      );
      await connection.query(
        "delete from private.official_survey_create_operations where survey_id=$1",
        [f.survey],
      );
      await connection.query("commit");
      await connection.query(`drop role ${role}`);
    }
    connection.release();
  }
}

export async function checkOwnerPreviewStack(
  f: FinalizationFixture,
  server: SupabaseClient,
  creator: SupabaseClient,
  headers: Record<string, string>,
  viewer: Record<string, string>,
  other: Record<string, string>,
  original: {
    mediaId: string;
    reservationId: string;
    operationId: string;
    storagePath: string;
    sha256: string;
  },
  databaseUrl: string,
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
  const currentUploads: { mediaId: string; path: string }[] = [];
  const wholeObservation = randomUUID();
  const historyObservation = randomUUID();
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
    const token = (scope: string) => {
      const claims =
        part({ alg: "HS256", typ: "JWT" }) +
        "." +
        part({ role: "anon", sfn_storage_scope: scope, exp: Math.floor(Date.now() / 1000) + 120 });
      return (
        claims +
        "." +
        createHmac("sha256", process.env.PREVIEW_LOCAL_JWT_SECRET!)
          .update(claims)
          .digest("base64url")
      );
    };
    const workerToken = token("owner_preview_v1");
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

    await admin.query("update private.owner_preview_generation set generation=2");
    vi.stubEnv("OWNER_PREVIEW_UPLOAD_STORAGE_TOKEN", token("owner_preview_upload_v2"));
    expect((await read(headers)).status).toBe(200);
    expect(await (await post(true)).json()).toEqual(receipt);
    const actualFetch = fetch;
    const frame = await readFile(new URL("./owner-preview-green.webp", import.meta.url));
    let disposalTarget: (typeof currentUploads)[number] | undefined;
    expect(createHash("sha256").update(frame).digest("hex")).toBe(
      "ae8c8538fea0a65530bdbbef5f742d8f6ea239c29f30d1554d064253287779cf",
    );
    const dbCa = process.env.PREVIEW_TEST_POSTGRES_CA;
    if (dbCa) {
      const listener = createServer().listen(0, "127.0.0.1");
      await once(listener, "listening");
      const { port } = listener.address() as { port: number };
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
      expect(new URL(databaseUrl).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
      const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
      const app = spawn(
        process.execPath,
        [nextBin, "dev", "--webpack", "-H", "127.0.0.1", "-p", String(port)],
        {
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            NODE_ENV: "development",
            NEXT_TELEMETRY_DISABLED: "1",
            NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
            NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: SUPABASE_ANON_KEY,
            NATIVE_MEDIA_UPLOAD_DATABASE_URL: databaseUrl,
            NATIVE_MEDIA_UPLOAD_DATABASE_CA: dbCa,
            V2_PREVIEW_ONLY_ENABLED: "true",
            OWNER_PREVIEW_STORAGE_TOKEN: workerToken,
            OWNER_PREVIEW_UPLOAD_STORAGE_TOKEN: process.env.OWNER_PREVIEW_UPLOAD_STORAGE_TOKEN,
          },
          stdio: "ignore",
          windowsHide: true,
        },
      );
      const stopped = once(app, "exit");
      const endpoint = new URL(url.replace("http://localhost", "http://127.0.0.1:" + port));
      try {
        const timeout = AbortSignal.timeout(35_000);
        while (
          !(await fetch(endpoint, { method: "HEAD", redirect: "manual", signal: timeout }).catch(
            () => null,
          ))
        ) {
          timeout.throwIfAborted();
          await delay(100, undefined, { signal: timeout });
        }
        for (const sourceMime of ["image/png", "video/mp4"]) {
          const next = {
            ...intent,
            mediaId: randomUUID(),
            operationId: randomUUID(),
            sourceId: randomUUID(),
            sourceMime,
            profile: sourceMime === "video/mp4" ? "poster-webp-v1" : "photo-webp-v1",
            size: frame.length,
            sha256: createHash("sha256").update(frame).digest("hex"),
          };
          currentUploads.push({
            mediaId: next.mediaId,
            path: next.mediaId + "/" + next.operationId + ".webp",
          });
          const submit = (inspect: boolean) =>
            fetch(endpoint.href + (inspect ? "&action=inspect" : ""), {
              method: "POST",
              headers: {
                ...headers,
                "Content-Type": "image/webp",
                "x-preview-intent": JSON.stringify(next),
              },
              body: inspect ? undefined : new Uint8Array(frame),
              redirect: "manual",
              signal: timeout,
            });
          const result = await submit(false);
          expect(result.status).toBe(200);
          const saved = await result.json();
          expect(saved).toMatchObject({
            mediaId: next.mediaId,
            profile: next.profile,
            sha256: next.sha256,
          });
          expect(await (await submit(true)).json()).toEqual(saved);
          const delivered = await fetch(
            endpoint.href + "&media=" + next.mediaId + "&kind=preview",
            {
              headers,
              redirect: "manual",
              signal: timeout,
            },
          );
          expect(delivered.status).toBe(200);
          expect(Buffer.from(await delivered.arrayBuffer())).toEqual(frame);
        }
      } finally {
        app.kill();
        await stopped;
      }
    }
    for (const [sourceMime, failure] of [
      ["image/png", null],
      ["video/mp4", null],
      ["image/png", "storage"],
      ["image/png", "commit"],
    ] as const) {
      const next = {
        ...intent,
        mediaId: randomUUID(),
        operationId: randomUUID(),
        sourceId: randomUUID(),
        sourceMime,
        profile: sourceMime === "video/mp4" ? "poster-webp-v1" : "photo-webp-v1",
        sha256: createHash("sha256").update(frame).digest("hex"),
        size: frame.length,
      };
      const path = next.mediaId + "/" + next.operationId + ".webp";
      currentUploads.push({ mediaId: next.mediaId, path });
      let sends = 0;
      const rawQuery = Client.prototype.query;
      const grantClients = new WeakSet<Client>();
      const commit =
        failure === "commit"
          ? vi.spyOn(Client.prototype, "query").mockImplementation(function (
              this: Client,
              ...args: unknown[]
            ) {
              const [sql, values] = args;
              if (
                typeof sql === "string" &&
                sql.includes("private.owner_preview_operation") &&
                Array.isArray(values) &&
                values[5] === "grant"
              )
                grantClients.add(this);
              const result = Reflect.apply(rawQuery, this, args);
              if (sql === "commit" && grantClients.has(this))
                return Promise.resolve(result).then(() => {
                  throw new Error("synthetic COMMIT acknowledgement loss");
                });
              return result;
            } as Client["query"])
          : null;
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const sending =
          init?.method === "POST" &&
          new URL(input instanceof Request ? input.url : String(input)).pathname ===
            "/storage/v1/object/v2-previews/" + path;
        if (sending) sends++;
        const result = await actualFetch(input, init);
        if (sending && failure === "storage") {
          expect(result.ok).toBe(true);
          await result.body?.cancel();
          throw new Error("synthetic response loss");
        }
        return result;
      });
      const dispatch = (inspect = false) =>
        POST(
          new Request(url + (inspect ? "&action=inspect" : ""), {
            method: "POST",
            headers: {
              ...headers,
              "Content-Type": "image/webp",
              "x-preview-intent": JSON.stringify(next),
            },
            body: inspect ? undefined : new Uint8Array(frame),
          }),
        );
      try {
        const results = await Promise.all([dispatch(), dispatch()]);
        expect(sends).toBe(failure === "commit" ? 0 : 1);
        const evidence = (
          await admin.query(
            `select a.object_id,o.id,a.object_version,o.version,a.terminal_at,o.user_metadata
          from private.owner_preview_attempts a left join storage.objects o
            on o.bucket_id='v2-previews' and o.name=a.storage_path where a.media_id=$1`,
            [next.mediaId],
          )
        ).rows[0];
        expect(evidence.object_id).toBe(evidence.id);
        expect(evidence.object_version).toBe(evidence.version);
        expect(evidence.user_metadata ?? {}).not.toHaveProperty("ownerPreviewSend");
        if (failure) {
          expect(results.map((result) => result.status)).toEqual([503, 503]);
          expect(evidence.terminal_at).toBeNull();
          expect((await dispatch(true)).status).toBe(503);
          expect((await dispatch()).status).toBe(503);
          expect(sends).toBe(failure === "commit" ? 0 : 1);
        } else {
          expect(results.some((result) => result.status === 200)).toBe(true);
          expect(evidence.terminal_at).not.toBeNull();
          expect((await dispatch(true)).status).toBe(200);
          const readback = await GET(
            new Request(url + "&media=" + next.mediaId + "&kind=preview", { headers }),
          );
          expect(readback.status).toBe(200);
          expect(Buffer.from(await readback.arrayBuffer())).toEqual(frame);
          if (sourceMime === "image/png") disposalTarget = { mediaId: next.mediaId, path };
        }
      } finally {
        spy.mockRestore();
        commit?.mockRestore();
      }
    }
    expect(disposalTarget).toBeDefined();
    // Keep the original mixed observation for the single-target regression.
    // The second observation has only fully acknowledged generation-2 uploads.
    const setup = await admin.connect();
    try {
      await setup.query("begin; set local session_replication_role='replica'");
      await setup.query(
        `insert into public.observations(id,observer_id,owner_id,creator_participant_id,survey_id,client_sync_id,notes)
         values ($1,$2,$2,$3,$4,$5,'whole preview retained'), ($6,$2,$2,$3,$4,$7,'attachment history retained')`,
        [
          wholeObservation,
          f.actors.creator.id,
          f.actors.creator.participant,
          f.survey,
          randomUUID(),
          historyObservation,
          randomUUID(),
        ],
      );
      await setup.query("commit");
    } finally {
      setup.release(true);
    }
    let historyTarget: { mediaId: string; path: string } | undefined;
    for (const [observationId, sourceMime] of [
      [wholeObservation, "image/png"],
      [wholeObservation, "video/mp4"],
      [historyObservation, "image/png"],
    ]) {
      const next = {
        ...intent,
        observationId,
        mediaId: randomUUID(),
        operationId: randomUUID(),
        sourceId: randomUUID(),
        sourceMime,
        profile: sourceMime === "video/mp4" ? "poster-webp-v1" : "photo-webp-v1",
        size: frame.length,
        sha256: createHash("sha256").update(frame).digest("hex"),
      };
      const target = {
        mediaId: next.mediaId,
        path: next.mediaId + "/" + next.operationId + ".webp",
      };
      currentUploads.push(target);
      if (observationId === historyObservation) historyTarget = target;
      const response = await POST(
        new Request("http://localhost/api/media/owner-preview?observation=" + observationId, {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "image/webp",
            "x-preview-intent": JSON.stringify(next),
          },
          body: new Uint8Array(frame),
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ mediaId: next.mediaId, profile: next.profile });
    }
    await checkScopedPreviewDisposal(
      f,
      headers,
      disposalTarget!,
      original,
      wholeObservation,
      historyObservation,
      historyTarget!,
    );
    expect((await read(headers)).status).toBe(200);
  } finally {
    vi.stubEnv("OWNER_PREVIEW_UPLOAD_STORAGE_TOKEN", undefined);
    const cleanup = await admin.connect();
    try {
      await cleanup.query(
        "begin; set local session_replication_role='replica'; update private.owner_preview_generation set generation=1; commit",
      );
    } finally {
      cleanup.release();
    }
    await admin.query("update private.native_media_admission set mode='accept_original'");
    await previewBucket.remove(currentUploads.map((upload) => upload.path));
    for (const upload of currentUploads) {
      await admin.query("delete from private.owner_preview_releases where media_id=$1", [
        upload.mediaId,
      ]);
      await admin.query("delete from private.owner_preview_receipts where media_id=$1", [
        upload.mediaId,
      ]);
      await admin.query("delete from private.owner_preview_attempts where media_id=$1", [
        upload.mediaId,
      ]);
      await admin.query("delete from private.owner_preview_sources where media_id=$1", [
        upload.mediaId,
      ]);
    }
    await previewBucket.remove([key, unregisteredKey]);
    await admin.query("delete from private.owner_preview_releases where media_id=$1", [media]);
    await admin.query("delete from private.owner_preview_receipts where media_id=$1", [media]);
    await admin.query("delete from private.owner_preview_sources where media_id=$1", [media]);
    vi.stubEnv("V2_PREVIEW_ONLY_ENABLED", "false");
  }
}
