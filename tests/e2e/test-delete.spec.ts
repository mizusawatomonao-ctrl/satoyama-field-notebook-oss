import { createHash, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { Pool, Client } from "pg";
import { expect, test as base, devices, type Locator, type Page } from "@playwright/test";
import { nativeVideo, nativeVideoPoster } from "../fixtures/native-video";
import { DATABASE_URL } from "../rls/config";
import { claims, mediaFixture } from "../fixtures/m3-media";
import { createUser, login, SUPABASE_URL, SUPABASE_ANON_KEY } from "./helpers";
import { localDatabaseTls } from "./test-delete-tls";
import { PHOTO_DISPLAY_COOKIE } from "../../src/lib/media/photo-display-preference";

const pool = new Pool({ connectionString: process.env.RLS_M4_DATABASE_URL ?? DATABASE_URL });
let storageKey: string | undefined;
function localStorageKey() {
  if (storageKey) return storageKey;
  if (process.env.SUPABASE_SERVICE_ROLE_KEY)
    return (storageKey = process.env.SUPABASE_SERVICE_ROLE_KEY);
  // CI's E2E step exports only public keys. Read this disposable stack's local
  // status without changing workflow permissions or exposing credentials.
  try {
    const require = createRequire(`${process.cwd()}/package.json`);
    const status = JSON.parse(
      execFileSync(
        process.execPath,
        [
          require.resolve("supabase/dist/supabase.js"),
          "status",
          "-o",
          "json",
          ...(process.env.E2E_SUPABASE_WORKDIR
            ? ["--workdir", process.env.E2E_SUPABASE_WORKDIR]
            : []),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 15000 },
      ),
    );
    const actual = new URL(status.DB_URL),
      expected = new URL(DATABASE_URL);
    if (
      new URL(status.API_URL).origin !== new URL(SUPABASE_URL).origin ||
      actual.hostname !== expected.hostname ||
      actual.port !== expected.port ||
      actual.pathname !== expected.pathname ||
      !["localhost", "127.0.0.1"].includes(actual.hostname) ||
      !status.SERVICE_ROLE_KEY
    )
      throw new Error();
    return (storageKey = String(status.SERVICE_ROLE_KEY));
  } catch {
    throw new Error("disposable local Storage credential unavailable");
  }
}
type StorageDeleteGate = { url: string; entered: Promise<void>; release(): void };
const test = base.extend<
  {
    deleteURL: string;
    bundleEnabled: boolean;
    observationAdmission: boolean;
    extendedCleanup: boolean;
    derivativeCacheEnabled: boolean;
    listResumeFlag: "unset" | "off" | "on";
    listResumePhotos: boolean;
    resumePhotos: Awaited<ReturnType<typeof seedPhotos>> | undefined;
    pauseStorageDeletes: boolean;
    storageDeleteGate: StorageDeleteGate | undefined;
  },
  { deleteDatabase: void }
>({
  bundleEnabled: [false, { option: true }],
  observationAdmission: [false, { option: true }],
  extendedCleanup: [false, { option: true }],
  derivativeCacheEnabled: [true, { option: true }],
  listResumeFlag: ["on", { option: true }],
  listResumePhotos: [false, { option: true }],
  resumePhotos: async ({ listResumePhotos }, runTest) => {
    if (!listResumePhotos) return runTest(undefined);
    const seed = await seedPhotos(true, false, true);
    try {
      await runTest(seed);
    } finally {
      await seed.storage.remove(seed.keys);
    }
  },
  pauseStorageDeletes: [false, { option: true }],
  storageDeleteGate: async ({ pauseStorageDeletes }, runTest) => {
    if (!pauseStorageDeletes) return runTest(undefined);
    let entered!: () => void, release!: () => void;
    const atDelete = new Promise<void>((r) => {
      entered = r;
    });
    const released = new Promise<void>((r) => {
      release = r;
    });
    const gate = createHttpServer((_request, response) => {
      entered();
      void released.then(() => {
        response.writeHead(204);
        response.end();
      });
    });
    await new Promise<void>((r) => gate.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(gate.address() as { port: number }).port}`;
    try {
      await runTest({ url, entered: atDelete, release });
    } finally {
      release();
      await new Promise<void>((r, reject) => gate.close((e) => (e ? reject(e) : r())));
    }
  },
  deleteDatabase: [
    async ({}, runTests) => {
      try {
        await runTests();
      } finally {
        await pool.end();
      }
    },
    { scope: "worker", auto: true },
  ],
  deleteURL: async (
    {
      bundleEnabled,
      observationAdmission,
      extendedCleanup,
      derivativeCacheEnabled,
      listResumeFlag,
      storageDeleteGate,
      resumePhotos,
    },
    runTests,
  ) => {
    if (bundleEnabled) {
      const trace = JSON.parse(
        await readFile(".next/server/app/api/test-delete/route.js.nft.json", "utf8"),
      ) as { files: string[] };
      for (const asset of ["ffmpeg-core.js", "ffmpeg-core.wasm", "package.json"])
        expect(
          trace.files.some(
            (path) => path.includes("@ffmpeg") && path.replaceAll("\\", "/").endsWith(`/${asset}`),
          ),
        ).toBe(true);
    }
    for (const url of [SUPABASE_URL, DATABASE_URL, process.env.RLS_M4_DATABASE_URL ?? DATABASE_URL])
      expect(new URL(url).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const tls = await localDatabaseTls(DATABASE_URL);
    const role = `delete_ui_${randomUUID().replaceAll("-", "")}`,
      password = randomUUID();
    await pool.query(
      `create role ${role} login noinherit password '${password}'; grant test_delete_server to ${role}`,
    );
    const uploadRole = `photo_upload_${randomUUID().replaceAll("-", "")}`;
    const deliveryRole = `photo_delivery_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `create role ${uploadRole} login noinherit password '${password}'; grant media_upload_server to ${uploadRole}`,
    );
    await pool.query(
      `create role ${deliveryRole} login noinherit password '${password}'; grant media_delivery_server to ${deliveryRole}`,
    );
    const database = new URL(DATABASE_URL);
    database.hostname = "127.0.0.1";
    database.port = String(tls.port);
    database.username = role;
    database.password = password;
    database.search = "";
    const uploadDatabase = new URL(database);
    uploadDatabase.username = uploadRole;
    const deliveryDatabase = new URL(database);
    deliveryDatabase.username = deliveryRole;
    const probe = new Client({
      connectionString: database.toString(),
      ssl: { rejectUnauthorized: true, ca: tls.ca },
      connectionTimeoutMillis: 5000,
    });
    await probe.connect();
    await probe.query("select session_user");
    await probe.end();
    const listener = createServer();
    await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((r) => listener.close(() => r()));
    const require = createRequire(`${process.cwd()}/package.json`);
    const child = spawn(
      process.execPath,
      [
        ...(storageDeleteGate
          ? ["--require", require.resolve("./tests/fixtures/local-storage-delete-gate.cjs")]
          : []),
        require.resolve("next/dist/bin/next"),
        "start",
        "-p",
        String(port),
        "-H",
        "127.0.0.1",
      ],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(storageDeleteGate ? { LOCAL_STORAGE_DELETE_GATE: storageDeleteGate.url } : {}),
          TEST_DELETE_UI_ENABLED: "true",
          TEST_DELETE_NO_MEDIA_ENABLED: "true",
          TEST_DELETE_PHOTO_ENABLED: "true",
          TEST_DELETE_OBSERVATION_ENABLED: String(bundleEnabled),
          TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED: String(observationAdmission),
          TEST_DELETE_EXTENDED_ENABLED: String(extendedCleanup),
          TEST_DELETE_DATABASE_URL: database.toString(),
          TEST_DELETE_DATABASE_CA: tls.ca,
          NATIVE_MEDIA_UPLOAD_ENABLED: "true",
          NATIVE_MEDIA_THUMBNAIL_ENABLED: String(!!resumePhotos),
          ...(resumePhotos
            ? {
                NATIVE_MEDIA_THUMBNAIL_ACCOUNT_SHA256: createHash("sha256")
                  .update(resumePhotos.f.user.id)
                  .digest("hex"),
              }
            : {}),
          NATIVE_MEDIA_UPLOAD_DATABASE_URL: uploadDatabase.toString(),
          NATIVE_MEDIA_UPLOAD_DATABASE_CA: tls.ca,
          NATIVE_MEDIA_UPLOAD_STORAGE_KEY: localStorageKey(),
          MEDIA_DELIVERY_ENABLED: "true",
          MEDIA_DERIVATIVE_CACHE_ENABLED: String(derivativeCacheEnabled),
          V2_OWNER_OBSERVATION_LIST_RESUME_ENABLED:
            listResumeFlag === "unset" ? undefined : String(listResumeFlag === "on"),
          MEDIA_DELIVERY_DATABASE_URL: deliveryDatabase.toString(),
          MEDIA_DELIVERY_DATABASE_CA: tls.ca,
          MEDIA_DELIVERY_STORAGE_KEY: localStorageKey(),
        },
      },
    );
    let output = "";
    child.stdout.on("data", (b) => (output = (output + b).slice(-3000)));
    child.stderr.on("data", (b) => (output = (output + b).slice(-3000)));
    const url = `http://127.0.0.1:${port}`;
    try {
      await expect
        .poll(
          async () => {
            if (child.exitCode !== null) throw new Error(output);
            return fetch(`${url}/login`)
              .then((r) => r.status)
              .catch(() => 0);
          },
          { timeout: 30000 },
        )
        .toBe(200);
      await runTests(url);
    } finally {
      child.kill();
      await tls.close();
      await pool.query(`drop role ${role}`);
      await pool.query(`drop role ${uploadRole}; drop role ${deliveryRole}`);
    }
  },
  baseURL: async ({ deleteURL }, runWithURL) => runWithURL(deleteURL),
});
test.use({ serviceWorkers: "block" });

async function seedPhotos(thumbnails = true, withVideo = false, separate = false, h2 = false) {
  const f = await seed(separate ? 3 : 1, !h2);
  const observationId = f.ids[0];
  const storage = createClient(SUPABASE_URL, localStorageKey(), {
    auth: { persistSession: false },
  }).storage.from("v2-media");
  const photoOriginal = await sharp({
    create: { width: 900, height: 600, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const thumbnail = await sharp(photoOriginal)
    .rotate()
    .resize(480, 480, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 68 })
    .toBuffer();
  const videoBytes = withVideo ? await nativeVideo() : null;
  const poster = h2 && videoBytes ? await nativeVideoPoster(videoBytes, "mov") : null;
  const count = h2 ? 2 : withVideo || separate ? 3 : 2;
  const photos = Array.from({ length: count }, (_, i) => ({
    video: withVideo && i === count - 1,
    observation: separate ? f.ids[i] : observationId,
    id: randomUUID(),
    reservation: randomUUID(),
    operation: randomUUID(),
    object: randomUUID(),
    objectKey: randomUUID(),
    thumbObject: randomUUID(),
  }));
  const keys: string[] = [];
  const db = await pool.connect();
  try {
    await db.query("begin; set local session_replication_role='replica'");
    if (separate)
      await db.query("update public.observations set archived_at=now() where id=$1", [
        f.observation,
      ]);
    const binding = (
      await db.query(
        "select * from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null",
        [f.user.id],
      )
    ).rows[0];
    if (withVideo)
      await db.query("update public.observations set notes=$1 where id=$2", [
        "本人が不要と判断した実地の未採用記録",
        observationId,
      ]);
    for (const p of photos) {
      const original = p.video ? videoBytes! : photoOriginal;
      const mime = p.video ? "video/mp4" : "image/png";
      const sha = createHash("sha256").update(original).digest("hex");
      const image = p.video
        ? poster
        : thumbnails && (!separate || p.observation !== f.ids[2])
          ? thumbnail
          : null;
      const kind = p.video ? "poster" : "thumbnail";
      const path = `${f.user.id}/native-v2/${p.reservation}`;
      const thumb = `${f.user.id}/observations/${p.observation}/derived/${p.id}/v1/${p.video ? "poster" : "thumbnail"}.webp`;
      keys.push(path, thumb);
      expect((await storage.upload(path, original, { contentType: mime })).error).toBeNull();
      if (image)
        expect(
          (
            await storage.upload(thumb, image, {
              contentType: "image/webp",
              metadata: { sha256: createHash("sha256").update(image).digest("hex") },
            })
          ).error,
        ).toBeNull();
      await db.query(
        `insert into private.media_upload_reservations(id,operation_id,storage_bucket,storage_path,observation_id,survey_id,participant_id,auth_subject,binding_id,binding_epoch,membership_generation,expected_size_bytes,expected_mime_type,expected_sha256,expires_at,state)
        values($1,$2,'v2-media',$3,$4,$5,$6,$7,$8,$9,1,$10,'${mime}',$11,now()+interval '30 minutes','finalized')`,
        [
          p.reservation,
          p.operation,
          path,
          p.observation,
          f.survey,
          f.actors.creator.participant,
          f.user.id,
          binding.id,
          binding.binding_epoch,
          original.length,
          sha,
        ],
      );
      await db.query(
        `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,media_role,storage_bucket,storage_path,mime_type,file_size_bytes,checksum_sha256,upload_status,uploaded_at)
        values($1,$2,$3,$4,'${p.video ? "video" : "image"}','original','v2-media',$5,'${mime}',$6,$7,'uploaded',now())`,
        [p.id, f.user.id, p.observation, p.operation, path, original.length, sha],
      );
      if (image)
        await db.query(
          "insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size) values($1,$2,1,$3,'image/webp',$4,$5,$6)",
          [p.id, kind, thumb, p.video ? 64 : 480, p.video ? 48 : 320, image.length],
        );
      await db.query(
        "insert into private.protected_media_objects(id,media_asset_id,object_class) values($1,$2,'original')",
        [p.object, p.id],
      );
      await db.query(
        "insert into private.protected_media_object_keys(id,protected_media_object_id,storage_bucket,storage_path) values($1,$2,'v2-media',$3)",
        [p.objectKey, p.object, path],
      );
      if (image)
        await db.query(
          "insert into private.protected_media_objects(id,media_asset_id,object_class,derivative_kind,profile_version) values($1,$2,'derivative',$3,1)",
          [p.thumbObject, p.id, kind],
        );
      if (image)
        await db.query(
          "insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path) values($1,'v2-media',$2)",
          [p.thumbObject, thumb],
        );
      await db.query(
        "insert into private.media_creator_attributions(media_asset_id,participant_id,source_kind,source_reservation_id) values($1,$2,'native_v2_reservation',$3)",
        [p.id, f.actors.creator.participant, p.reservation],
      );
      await db.query(
        `insert into private.media_upload_receipts(reservation_id,operation_id,media_asset_id,protected_object_id,protected_key_id,verified_size_bytes,verified_mime_type,verified_sha256) values($1,$2,$3,$4,$5,$6,'${mime}',$7)`,
        [p.reservation, p.operation, p.id, p.object, p.objectKey, original.length, sha],
      );
    }
    await db.query("commit");
  } finally {
    await db.query("rollback");
    db.release();
  }
  return {
    f,
    observationId,
    storage,
    original: photoOriginal,
    thumbnail,
    sha: createHash("sha256").update(photoOriginal).digest("hex"),
    photos,
    keys,
  };
}

test.describe("observation cleanup candidates", () => {
  test.use({ bundleEnabled: true, observationAdmission: true });

  test("mixed A and non-A confirmation and results describe each observation's disposition", async ({
    page,
  }) => {
    const { user, ids } = await seed();
    const observedAt = "2026-12-18T00:00:00Z";
    const records = [
      { observationId: ids[0], name: "プレビュー整理の観察", observedAt },
      { observationId: ids[1], name: "本文を削除する観察", observedAt },
    ];
    await page.route("**/api/test-delete", async (route) => {
      const input = route.request().postDataJSON();
      if (input.action === "observation_list") {
        return route.fulfill({
          json: {
            status: "listed",
            items: records.map((record) => ({ ...record, eligible: true })),
            jobs: [],
            nextCursor: null,
            nextJobsCursor: null,
          },
        });
      }
      const record = records.find((item) => item.observationId === input.observationId);
      expect(record).toBeDefined();
      const a = record === records[0];
      if (input.action === "observation_preview") {
        return route.fulfill({
          json: {
            status: "preview",
            token: "synthetic-confirmation",
            confirmationVersion: 3,
            summary: {
              ...record,
              disposal: {
                originals: a ? 0 : 1,
                displays: 1,
                retired: 0,
                wholeObservation: true,
                migrationEvidence: false,
                ...(a && { previewOnly: true }),
              },
            },
          },
        });
      }
      expect(input.action).toBe("observation_confirm");
      return route.fulfill({
        json: {
          status: "done",
          requestId: input.requestId,
          checkedAt: observedAt,
          ...(a && { previewOnly: true }),
        },
      });
    });
    await login(page, user.email);
    await page.goto("/my/test-records");
    await page.getByRole("button", { name: "表示中の削除候補をすべて選択" }).click();
    await page.getByRole("button", { name: "選択した2件の削除内容を確認" }).click();
    const confirmation = page.getByLabel("削除内容の確認");
    const previewOnly = confirmation.getByRole("listitem").filter({ hasText: records[0].name });
    await expect(previewOnly).toContainText("写真プレビュー・動画ポスター 1件を整理します");
    await expect(previewOnly).toContainText(
      "観察を通常の一覧から外します。本文・来歴・受領記録は残ります。",
    );
    await expect(previewOnly).not.toContainText("削除します");
    await expect(
      confirmation.getByRole("listitem").filter({ hasText: records[1].name }),
    ).toContainText("この観察の本文と本人の修正履歴を削除します。");
    await expect(confirmation).not.toContainText("選択した2件のサーバー上の観察本文");
    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "確認した内容で整理する" }).click();
    const results = page.getByRole("list", { name: "観察ごとの整理結果" });
    await expect(results.getByRole("listitem").filter({ hasText: records[0].name })).toContainText(
      "観察を通常の一覧から外しました。本文・来歴・受領記録は残っています。",
    );
    await expect(results.getByRole("listitem").filter({ hasText: records[1].name })).toContainText(
      "観察本文と対象の添付・修正履歴を削除しました。",
    );
  });
  test("shows a newly admitted bundle before completion and rechecks its same request", async ({
    page,
  }) => {
    const fixture = await seedPhotos(true, true, false, true);
    const { f, observationId: observation, storage, keys } = fixture;
    await pool.query("select private.test_delete_manage_owner_account($1,$2,true)", [
      f.user.id,
      f.actors.creator.participant,
    ]);
    await pool.query(
      "insert into private.test_delete_candidates(auth_subject,participant_id,observation_id) values($1,$2,$3)",
      [f.user.id, f.actors.creator.participant, observation],
    );
    await login(page, f.user.email);
    await page.getByRole("link", { name: "観察記録の整理" }).click();
    await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
    await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
    await page.getByRole("checkbox", { name: /科学的に採用/ }).check();

    const guard = `hold_p1_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`create function private.${guard}() returns trigger language plpgsql as $$
      begin
        if old.id='${observation}' then
          raise exception 'test_parent_finalize_held' using errcode='42501';
        end if;
        return old;
      end $$;
      create trigger ${guard} before delete on public.observations
        for each row execute function private.${guard}()`);
    const release = () =>
      pool.query(
        `drop trigger if exists ${guard} on public.observations; drop function if exists private.${guard}()`,
      );
    const job = async () =>
      (
        await pool.query(
          "select id,request_id,scope_id,state from private.test_delete_jobs where observation_id=$1 and target_kind='t0_observation'",
          [observation],
        )
      ).rows;
    const waitForAction = (action: string) =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/test-delete") &&
          response.request().method() === "POST" &&
          response.request().postDataJSON()?.action === action,
      );
    try {
      // Exercise the processing label on the first confirmation, using only
      // the request ID independently returned by the real authenticated route.
      await page.evaluate(() => {
        const fetchOriginal = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const result = await fetchOriginal(input, init);
          if (
            input !== "/api/test-delete" ||
            typeof init?.body !== "string" ||
            JSON.parse(init.body).action !== "observation_confirm"
          )
            return result;
          const value = await result.clone().json();
          return value.status === "attachments_done"
            ? Response.json({ ...value, status: "processing" })
            : result;
        };
      });
      const confirmed = waitForAction("observation_confirm");
      await page.getByRole("button", { name: "確認した内容で削除する" }).click();
      const response = await (await confirmed).json();
      const admitted = await job();
      expect(admitted).toHaveLength(1);
      const { request_id: requestId, scope_id: scopeId } = admitted[0];
      expect(admitted[0].state).toBe("active");
      expect(response).toEqual({ status: "attachments_done", requestId });
      const pending = page.getByRole("region", { name: "処理中・確認が必要な削除" });
      await expect(pending.getByText("削除を依頼した観察：処理中（状態照合のみ）")).toBeVisible();

      const recheck = page.getByRole("button", { name: "一覧・依頼済みの状態を照合する" });
      const checked = waitForAction("observation_inspect");
      const listed = waitForAction("observation_list");
      await recheck.click();
      const listing = await (await listed).json();
      expect(listing.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ observationId: observation })]),
      );
      expect(listing.jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ observationId: observation, requestId }),
        ]),
      );
      const fresh = await checked;
      expect(fresh.request().postDataJSON().requestId).toBe(requestId);
      expect(await fresh.json()).toEqual({ status: "attachments_done", requestId });
      await expect(
        pending.getByText("削除を依頼した観察：添付整理完了・観察本文の確認中"),
      ).toBeVisible();
      await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toHaveCount(0);
      await expect(page.getByText("削除履歴", { exact: true })).toHaveCount(0);

      await release();
      await recheck.click();
      await page.getByText("削除履歴", { exact: true }).click();
      await expect(page.getByText(/^削除を依頼した観察：完了/)).toBeVisible();
      await expect(pending).toHaveCount(0);
      expect(await job()).toEqual([{ ...admitted[0], state: "done" }]);
      expect(
        (
          await pool.query(
            "select state from private.test_delete_jobs where parent_job_id=$1 order by id",
            [admitted[0].id],
          )
        ).rows,
      ).toEqual([{ state: "done" }, { state: "done" }]);
      expect(
        (await pool.query("select id from public.observations where id=$1", [observation])).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query("select id from public.media_assets where observation_id=$1", [
            observation,
          ])
        ).rows,
      ).toEqual([]);
      expect(keys).toHaveLength(4);
      for (const key of keys) expect((await storage.download(key)).error).not.toBeNull();
      expect(
        (
          await pool.query(
            "select name from storage.objects where bucket_id='v2-media' and name=any($1)",
            [keys],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query(
            "select id from private.test_delete_scopes where review_observation_id=$1",
            [observation],
          )
        ).rows,
      ).toEqual([{ id: scopeId }]);
    } finally {
      await release();
      await storage.remove(keys);
    }
  });
  test("marks and unmarks from detail, then confirms the selected observation in the common list", async ({
    page,
    browser,
    deleteURL,
  }) => {
    const f = await seed(2, false);
    await pool.query("select private.test_delete_manage_owner_account($1,$2,true)", [
      f.user.id,
      f.actors.creator.participant,
    ]);
    await login(page, f.user.email);
    await page.locator(`a[href="/surveys/${f.survey}"]`).first().click();
    await page.locator(`a[href="/observations/${f.ids[0]}/edit"]`).click();
    await page.locator('textarea[name="notes"]').fill("未保存の編集");
    await page.getByRole("button", { name: "整理候補にする" }).click();
    await expect(page.getByRole("button", { name: "整理候補から外す" })).toBeVisible();
    expect(
      (await pool.query("select notes from public.observations where id=$1", [f.ids[0]])).rows[0]
        .notes,
    ).not.toBe("未保存の編集");
    expect(
      (await pool.query("select id from private.test_delete_scopes where survey_id=$1", [f.survey]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query("select id from private.test_delete_jobs where auth_subject=$1", [
          f.user.id,
        ])
      ).rowCount,
    ).toBe(0);
    await page.getByRole("button", { name: "整理候補から外す" }).click();
    await page.getByRole("button", { name: "整理候補にする" }).click();
    await expect(page.getByRole("button", { name: "整理候補から外す" })).toBeVisible();
    const peer = await browser.newContext({
      ...devices["iPhone 13"],
      baseURL: deleteURL,
      locale: "ja-JP",
      serviceWorkers: "block",
    });
    try {
      const second = await peer.newPage();
      await login(second, f.user.email);
      await second.getByRole("link", { name: "観察記録の整理" }).click();
      await second.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
      await expect(second.getByRole("checkbox", { name: /削除試験の観察2/ })).toHaveCount(0);
      await second.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
      const agreement = second.getByRole("checkbox", { name: /科学的に採用/ });
      const confirm = second.getByRole("button", { name: "確認した内容で削除する" });
      await expect(confirm).toBeDisabled();
      await expect(agreement).not.toBeChecked();
      await expect(second.getByLabel("削除内容の確認")).toContainText(
        "端末Vault、写真アプリ、外部に保管した原本は残ります",
      );
      expect(await second.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await agreement.check();
      await confirm.click();
      await expect(second.getByText(/削除が完了しました/)).toBeVisible();
      expect(
        (await pool.query("select id from public.observations where id=any($1::uuid[])", [f.ids]))
          .rows,
      ).toEqual([{ id: f.ids[1] }]);
      expect(
        (
          await pool.query("select state from private.test_delete_jobs where observation_id=$1", [
            f.ids[0],
          ])
        ).rows,
      ).toEqual([{ state: "done" }]);
    } finally {
      await peer.close();
    }
  });
});

test.describe("closed observation cleanup", () => {
  test.use({ bundleEnabled: true, observationAdmission: true, extendedCleanup: true });

  test("recovers the same archived native request after confirmation response loss", async ({
    page,
  }) => {
    const f = await seed(2, false, { archiveFirst: true });
    const observationId = f.ids[0];
    await pool.query("select private.test_delete_manage_owner_account($1,$2,true)", [
      f.user.id,
      f.actors.creator.participant,
    ]);
    await pool.query(
      "insert into private.test_delete_candidates(auth_subject,participant_id,observation_id) values($1,$2,$3)",
      [f.user.id, f.actors.creator.participant, observationId],
    );
    await login(page, f.user.email);
    await page.getByRole("link", { name: "観察記録の整理" }).click();
    await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
    await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
    await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
    let requestId: string | undefined;
    await page.route("**/api/test-delete", async (route) => {
      const action = route.request().postDataJSON().action;
      if (action !== "observation_confirm") return route.continue();
      expect(requestId).toBeUndefined();
      const response = await route.fetch();
      const result = await response.json();
      expect(result).toMatchObject({ status: "done", requestId: expect.any(String) });
      requestId = result.requestId;
      await route.abort("failed");
    });
    await page.getByRole("button", { name: "確認した内容で削除する" }).click();
    await expect(page.getByRole("status")).toContainText("確認が必要");
    await page.reload();
    await expect(page.getByText(/削除を依頼した観察：完了（最終確認/)).toHaveCount(1);
    expect(
      (
        await pool.query(
          "select target_kind,request_id,state from private.test_delete_jobs where observation_id=$1",
          [observationId],
        )
      ).rows,
    ).toEqual([{ target_kind: "t0_observation_v2", request_id: requestId, state: "done" }]);
    expect(
      (await pool.query("select id from public.observations where id=any($1::uuid[])", [f.ids]))
        .rows,
    ).toEqual([{ id: f.ids[1] }]);
  });
});

test.describe("whole observation owner flow", () => {
  test.use({ bundleEnabled: true });
  test("stops an observation directly from detail without requesting deletion preview", async ({
    page,
  }) => {
    const f = await seed(2);
    const actions: string[] = [];
    await page.route("**/api/test-delete", async (route) => {
      const input = route.request().postDataJSON();
      actions.push(input.action);
      if (input.action === "observation_candidate")
        return route.fulfill({ json: { status: "candidate", marked: false, stopAvailable: true } });
      if (input.action === "observation_stop")
        return route.fulfill({ json: { status: "stopped" } });
      return route.continue();
    });
    await login(page, f.user.email);
    await page.goto(`/observations/${f.ids[0]}/edit`);
    await page.getByRole("button", { name: "この観察の削除を停止" }).click();
    await expect(page.getByText("削除を停止しました。", { exact: true })).toBeVisible();
    expect(actions.filter((action) => action !== "photo_history")).toEqual([
      "observation_candidate",
      "observation_stop",
    ]);
  });
  test("recovers results independently of candidates and clears both on authorization loss", async ({
    page,
  }) => {
    const f = await seed(2);
    await login(page, f.user.email);
    await page.getByRole("link", { name: "観察記録の整理" }).click();
    await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
    await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
    await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
    await page.getByRole("button", { name: "確認した内容で削除する" }).click();
    await expect(page.getByText(/削除が完了しました/)).toBeVisible();
    const { request_id: requestId } = (
      await pool.query(
        "select request_id from private.test_delete_jobs where observation_id=$1 and state='done'",
        [f.ids[0]],
      )
    ).rows[0];
    let loseResponse = false;
    let loseStatusRead = false;
    let candidateNetworkFailure = false;
    let revoked = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/test-delete", async (route) => {
      const request = route.request().postDataJSON();
      if (request.action === "observation_list") {
        if (revoked) return route.fulfill({ status: 403, json: { status: "unavailable" } });
        if (candidateNetworkFailure && request.stream === "observations")
          return route.abort("failed");
      }
      if (request.action !== "observation_inspect") return route.continue();
      if (request.statusOnly) {
        expect(request.requestId).toBe(requestId);
        if (loseStatusRead) return route.abort("failed");
        return route.continue();
      }
      if (loseResponse) return route.abort("failed");
      await held;
      await route.fulfill({ json: { status: "needs_check", requestId } });
    });
    await page.reload();
    const other = page.getByRole("checkbox", { name: /削除試験の観察2/ });
    try {
      await expect(other).toBeEnabled();
    } finally {
      release();
    }
    await expect(page.getByText("削除を依頼した観察：確認が必要", { exact: true })).toBeVisible();
    await expect(page.getByText(/前回の照合で完了を確認済み/)).toBeVisible();
    await expect(other).toBeEnabled();
    loseResponse = true;
    const recovered = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/test-delete") && r.request().postDataJSON()?.statusOnly === true,
    );
    await page.getByRole("button", { name: "一覧・依頼済みの状態を照合する" }).click();
    expect(await (await recovered).json()).toEqual({
      status: "needs_check",
      requestId,
      lastConfirmedAt: expect.any(String),
    });
    await expect(page.getByText(/前回の照合で完了を確認済み/)).toBeVisible();
    await expect(other).toBeEnabled();
    loseStatusRead = true;
    const jobsRead = page.waitForResponse((response) => {
      if (!response.url().endsWith("/api/test-delete")) return false;
      const request = response.request().postDataJSON();
      return request?.action === "observation_list" && request.stream === "jobs";
    });
    await page.getByRole("button", { name: "一覧・依頼済みの状態を照合する" }).click();
    expect((await jobsRead).ok()).toBe(true);
    await expect(page.getByText("削除を依頼した観察：確認が必要", { exact: true })).toBeVisible();
    await expect(page.getByText(/前回の照合で完了を確認済み/)).toBeVisible();
    await expect(other).toBeEnabled();
    candidateNetworkFailure = true;
    await page.getByRole("button", { name: "一覧・依頼済みの状態を照合する" }).click();
    await expect(page.getByText(/候補一覧を取得できません/)).toBeVisible();
    await expect(page.getByText("削除を依頼した観察：確認が必要", { exact: true })).toBeVisible();
    await expect(other).toHaveCount(0);

    revoked = true;
    await page.getByRole("button", { name: "一覧・依頼済みの状態を照合する" }).click();
    await expect(
      page.getByText("本人または端末の認可を確認できません。", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/削除を依頼した観察/)).toHaveCount(0);
  });
  test("one protected unregistered receipt is held while another observation remains deletable", async ({
    page,
  }) => {
    const f = await seed(2);
    const table = `held_bundle_${randomUUID().replaceAll("-", "")}`;
    let lost = false;
    await page.route("**/api/test-delete", async (route) => {
      if (route.request().postDataJSON().action === "observation_confirm" && !lost) {
        lost = true;
        await route.abort("failed");
      } else await route.continue();
    });
    try {
      await login(page, f.user.email);
      await page.getByRole("link", { name: "観察記録の整理" }).click();
      await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
      await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
      await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
      await page.getByRole("button", { name: "確認した内容で削除する" }).click();
      await expect(page.getByRole("status")).toContainText("確認が必要");
      await pool.query(
        `create table private.${table}(id uuid primary key,observation_id uuid references public.observations(id))`,
      );
      await pool.query(`insert into private.${table} values($1,$2)`, [randomUUID(), f.ids[0]]);
      await page.reload();
      await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toHaveCount(0);
      await expect(page.getByText("保留中の観察", { exact: true })).toBeVisible();
      await expect(page.getByRole("checkbox", { name: /削除試験の観察2/ })).toBeEnabled();
      await page.getByRole("checkbox", { name: /削除試験の観察2/ }).check();
      await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
      await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
      await page.getByRole("button", { name: "確認した内容で削除する" }).click();
      await expect(page.getByRole("status")).toContainText("削除が完了しました", {
        timeout: 45000,
      });
      expect(
        (
          await pool.query(
            "select id from public.observations where id=any($1::uuid[]) order by id",
            [f.ids],
          )
        ).rows,
      ).toEqual([{ id: f.ids[0] }]);
      expect(
        (
          await pool.query(
            "select observation_id from private.test_delete_jobs where scope_id=$1 and target_kind='t0_observation'",
            [f.scope],
          )
        ).rows,
      ).toEqual([{ observation_id: f.ids[1] }]);
    } finally {
      await pool.query(`drop table if exists private.${table}`);
    }
  });
  for (const device of ["android", "iphone"] as const) {
    for (const loss of ["none", "not_delivered", "lost_response"] as const) {
      test(`${device} bundle ${loss}: selects body/photos/video, deletes and restores the same operation`, async ({
        playwright,
        deleteURL,
      }, testInfo) => {
        // The repository's required CI installs Chromium. Run the same iPhone
        // layout there; the isolated acceptance run opts into actual WebKit.
        const engine =
          device === "iphone" && process.env.E2E_T0_WEBKIT === "true"
            ? playwright.webkit
            : playwright.chromium;
        testInfo.annotations.push({ type: "browser-engine", description: engine.name() });
        const browser = await engine.launch();
        const context = await browser.newContext({
          ...devices[device === "iphone" ? "iPhone 13" : "Pixel 5"],
          baseURL: deleteURL,
          locale: "ja-JP",
          timezoneId: "Asia/Tokyo",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        const x = await seedPhotos(true, true);
        const fromDetail = loss !== "lost_response";
        const fromSearch = device === "android" && loss === "lost_response";
        let allowList = !fromDetail;
        let listCalls = 0;
        let failed = false;
        let confirms = 0;
        await page.route("**/api/test-delete", async (route) => {
          const { action, stream } = route.request().postDataJSON();
          if (fromSearch && action === "observation_list" && stream === "observations") {
            await route.fulfill({ status: 503, json: { status: "unavailable" } });
            return;
          }
          if (action === "observation_list") {
            listCalls++;
            if (!allowList) {
              await route.fulfill({ json: { status: "unavailable" } });
              return;
            }
          }
          if (action === "observation_confirm") {
            confirms++;
            if (loss !== "none" && !failed) {
              failed = true;
              if (loss === "lost_response") await route.fetch();
              await route.abort("failed");
              return;
            }
          }
          await route.continue();
        });
        try {
          await login(page, x.f.user.email);
          if (fromDetail) {
            await page.locator(`a[href="/surveys/${x.f.survey}"]`).first().click();
            await page.locator(`a[href="/observations/${x.observationId}/edit"]`).click();
            await expect(page.getByRole("heading", { name: "写真・動画の原本" })).toBeVisible();
            await page.getByRole("button", { name: "この観察を削除", exact: true }).click();
          } else if (fromSearch) {
            await page.getByRole("link", { name: "観察記録の整理" }).click();
            const search = page.getByRole("region", { name: "自分の観察を探す" });
            const result = search.getByRole("listitem").filter({
              has: page.locator(`a[href="/observations/${x.observationId}/edit"]`),
            });
            await result.getByRole("button", { name: "この観察の整理を開く" }).click();
            await result.getByRole("button", { name: "削除内容を確認", exact: true }).click();
          } else {
            await page.getByRole("link", { name: "観察記録の整理" }).click();
            await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
            await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
          }
          const confirmation = page.getByLabel(
            fromDetail || fromSearch ? "観察一式の削除内容を確認" : "削除内容の確認",
          );
          await expect(confirmation).toContainText("写真 2件・動画 1件");
          await expect(confirmation).toContainText("本人が不要と判断した実地の未採用記録");
          await expect(confirmation).toContainText("元に戻せません");
          await expect(confirmation).toContainText(
            "端末Vault、写真アプリ、外部に保管した原本は残ります",
          );
          expect(confirms).toBe(0);
          expect(
            (
              await pool.query("select 1 from private.test_delete_jobs where observation_id=$1", [
                x.observationId,
              ])
            ).rowCount,
          ).toBe(0);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          ).toBe(true);
          await page.screenshot({
            path: testInfo.outputPath(`${device}-bundle-preview.png`),
            fullPage: true,
          });
          await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
          await page.getByRole("button", { name: "確認した内容で削除する" }).click();
          if (loss !== "none") {
            await expect(page.getByText(/確認が必要です/)).toBeVisible({ timeout: 45000 });
            if (loss === "not_delivered") {
              await page.getByRole("button", { name: "削除の状態を照合" }).click();
              await expect(
                page.getByText("内容をもう一度確認してから削除できます。"),
              ).toBeVisible();
              await page.getByRole("button", { name: "この観察を削除", exact: true }).click();
              await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
              await page.getByRole("button", { name: "確認した内容で削除する" }).click();
            }
          }
          if (loss !== "lost_response")
            await expect(page.getByText(/削除が完了しました/)).toBeVisible({
              timeout: 45000,
            });
          const jobIds = async () =>
            (
              await pool.query(
                "select id,request_id,parent_job_id from private.test_delete_jobs where observation_id=$1 order by id",
                [x.observationId],
              )
            ).rows;
          const acceptedJobs = fromSearch ? await jobIds() : [];
          if (fromSearch) expect(acceptedJobs.filter((job) => job.parent_job_id)).toHaveLength(3);
          if (fromDetail) {
            expect(listCalls).toBe(0);
            await page.getByRole("link", { name: "調査一覧に戻る" }).click();
            await expect(
              page.locator(`a[href="/observations/${x.observationId}/edit"]`),
            ).toHaveCount(0);
            allowList = true;
            await page.goto("/my/test-records");
          } else await page.reload();
          if (fromSearch) await expect(page.getByText(/候補一覧を取得できません/)).toBeVisible();
          await page.getByText("削除履歴", { exact: true }).click();
          await expect(page.getByText(/削除を依頼した観察：完了（最終確認/)).toBeVisible({
            timeout: 45000,
          });
          const parent = (
            await pool.query(
              "select id,request_id from private.test_delete_jobs where auth_subject=$1 and target_kind='t0_observation'",
              [x.f.user.id],
            )
          ).rows;
          expect(parent).toHaveLength(1);
          if (fromSearch) expect(await jobIds()).toEqual(acceptedJobs);
          const receipt = await page.evaluate(() => {
            const key = Object.keys(localStorage).find((k) =>
              k.startsWith("satoyama.test-delete.observations.v1:"),
            );
            return key ? JSON.parse(localStorage.getItem(key)!)[0] : null;
          });
          expect(receipt).toEqual({
            observationId: x.observationId,
            requestId: parent[0].request_id,
          });
          expect(confirms).toBe(loss === "not_delivered" ? 2 : 1);
          expect(
            (await pool.query("select id from public.observations where id=$1", [x.observationId]))
              .rows,
          ).toEqual([]);
          expect(
            (
              await pool.query("select id from public.media_assets where observation_id=$1", [
                x.observationId,
              ])
            ).rows,
          ).toEqual([]);
          for (const path of x.keys) expect((await x.storage.download(path)).error).not.toBeNull();
          // Selection is server deletion only: bytes in the synthetic input/export
          // remain available to this client and are not rewritten by the app.
          expect(createHash("sha256").update(x.original).digest("hex")).toBe(x.sha);
        } finally {
          await x.storage.remove(x.keys);
          await context.close();
          await browser.close();
        }
      });
    }
  }
});

async function openObservationFromCleanup(page: Page) {
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  const observation = page.getByRole("link", { name: "削除試験の観察1の観察詳細", exact: true });
  const held = page.getByText("保留中の観察", { exact: true });
  await expect(observation.or(held).first()).toBeVisible();
  if (!(await observation.isVisible())) await held.click();
  await observation.click();
}

test("photo detail deletes exactly one real Storage photo and restores its operation after reload", async ({
  page,
}) => {
  const { f, observationId, storage, original, thumbnail, sha, photos, keys } = await seedPhotos();
  try {
    let installation = "";
    const deliveryHeaders = new Map<string, Record<string, string>>();
    page.on("request", (request) => {
      if (request.url().endsWith("/api/test-delete"))
        installation = request.headers()["x-installation-id"] ?? installation;
      if (request.url().includes("/delivery?class=thumbnail"))
        deliveryHeaders.set(new URL(request.url()).pathname, request.headers());
    });
    await login(page, f.user.email);
    await openObservationFromCleanup(page);
    let previews = 0,
      warmed = 0;
    await page.route("**/api/test-delete", async (route) => {
      const input = route.request().postDataJSON();
      if (input.action === "photo_preview" && ++previews === 2) {
        // After decoding, finish cache setup before the latest consent seal.
        // Setup delivery must not race that preview or admission.
        const path = `/api/media/${input.mediaId}/delivery`;
        const headers = deliveryHeaders.get(path);
        expect(headers?.authorization).toBeTruthy();
        const url = new URL(`${path}?class=thumbnail&version=1`, page.url()).toString();
        const warm = await page.request.get(url, { headers });
        expect(warm.status()).toBe(200);
        expect(await warm.body()).toEqual(thumbnail);
        warmed++;
      }
      await route.continue();
    });
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "写真1枚のサーバー削除を確認" });
    await expect(dialog).toBeVisible();
    const targetText = await dialog.innerText();
    const target = photos.find((p) => targetText.includes(p.id))!;
    expect(target).toBeTruthy();
    await expect(dialog.getByText(/端末原本/)).toBeVisible();
    await expect(dialog.locator("img")).toBeVisible();
    const deliveryPath = `/api/media/${target.id}/delivery`;
    const cachedUrl = new URL(`${deliveryPath}?class=thumbnail&version=1`, page.url()).toString();
    const cachedHeaders = deliveryHeaders.get(deliveryPath);
    expect(cachedHeaders?.authorization).toBeTruthy();
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    expect(warmed).toBe(1);
    const confirmed = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/test-delete") &&
        response.request().postDataJSON()?.action === "photo_confirm",
    );
    await dialog.getByRole("button", { name: "この写真1枚の削除を確定" }).click();
    expect(await (await confirmed).json()).toMatchObject({ status: "done" });
    await expect(page.getByText(/削除済み（最終確認日時:/)).toBeVisible({ timeout: 45000 });
    // The server's warm byte cache must still cross the live M4 photo fence.
    const refused = await page.request.get(cachedUrl, { headers: cachedHeaders });
    // The existing DB adapter masks authorization/absence failures as an empty 503.
    expect(refused.status()).toBe(503);
    expect(await refused.body()).toHaveLength(0);
    expect(refused.headers()["cache-control"]).toContain("no-store");
    const sibling = photos.find((p) => p.id !== target.id)!;
    const kept = await page.request.get(cachedUrl.replace(target.id, sibling.id), {
      headers: cachedHeaders,
    });
    expect(kept.status()).toBe(200);
    expect(await kept.body()).toEqual(thumbnail);
    const job = (
      await pool.query("select id,request_id from private.test_delete_jobs where media_id=$1", [
        target.id,
      ])
    ).rows[0];
    await page.reload();
    await expect(page.getByText(/削除済み（最終確認日時:/)).toBeVisible({ timeout: 45000 });
    await expect(page.getByText(`処理ID: ${job.request_id}`)).toBeVisible();
    await expect(page.getByRole("button", { name: "原本を表示", exact: true })).toHaveCount(1);
    const other = photos.find((p) => p.id !== target.id)!;
    expect(
      (await storage.download(`${f.user.id}/native-v2/${target.reservation}`)).error,
    ).not.toBeNull();
    expect(
      (await storage.download(`${f.user.id}/native-v2/${other.reservation}`)).error,
    ).toBeNull();
    expect(
      (
        await pool.query("select current_vernacular_name from public.observations where id=$1", [
          observationId,
        ])
      ).rows[0].current_vernacular_name,
    ).toBe("削除試験の観察1");
    expect(createHash("sha256").update(original).digest("hex")).toBe(sha);
    const device = (
      await pool.query(
        "select * from public.device_installations where installation_id=$1 and state='active'",
        [installation],
      )
    ).rows[0];
    const pendingKey = `satoyama.native-media.v1:${device.installation_id}:${device.auth_context_id}:${device.participant_id}:${device.binding_id}:${Number(device.binding_epoch)}:${device.auth_kind}:${observationId}`;
    await page.evaluate(
      ({ key, intent }) => sessionStorage.setItem(key, JSON.stringify({ intent })),
      {
        key: pendingKey,
        intent: {
          observationId,
          operationId: target.operation,
          size: original.length,
          mime: "image/png",
          sha256: sha,
        },
      },
    );
    await page.reload();
    await page
      .getByTestId("native-observation-media")
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ name: "retained.png", mimeType: "image/png", buffer: original });
    await page.getByRole("button", { name: "同じ操作を再照合・再試行", exact: true }).click();
    const retire = page.getByRole("button", { name: "この写真を同期対象から外して別の写真を追加" });
    await expect(retire).toBeVisible();
    await retire.click();
    await expect(page.getByRole("button", { name: "端末から選ぶ", exact: true })).toBeVisible();
    expect(await page.evaluate((key) => sessionStorage.getItem(key), pendingKey)).toBeNull();
    const savedFile = page.waitForEvent("download");
    await page
      .getByRole("link", { name: "同期を外した原本を保存: retained.png", exact: true })
      .click();
    const download = await savedFile;
    expect(
      createHash("sha256")
        .update(await readFile((await download.path())!))
        .digest("hex"),
    ).toBe(sha);
    expect(
      (
        await pool.query(
          "select count(*)::int n from public.media_assets where observation_id=$1",
          [observationId],
        )
      ).rows[0].n,
    ).toBe(1);
  } finally {
    await storage.remove(keys);
  }
});
async function openPhotoDetail(page: Page, email: string) {
  await login(page, email);
  await openObservationFromCleanup(page);
  await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
  return page.getByRole("dialog", { name: "写真1枚のサーバー削除を確認" });
}
async function savedPhotoRequest(page: Page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) =>
      key.startsWith("satoyama.photo-delete.requests.v1:"),
    );
    if (!key) throw new Error("missing receipt");
    return JSON.parse(localStorage.getItem(key)!)[0] as {
      observationId: string;
      mediaId: string;
      requestId: string;
    };
  });
}

async function derivativeCacheRows(page: Page) {
  return page.evaluate(
    () =>
      new Promise<{ media: string; kind: string; mime: string; etag: string; size: number }[]>(
        (resolve, reject) => {
          const open = indexedDB.open("satoyama-synced-derivatives-v1");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const request = db.transaction("entries", "readonly").objectStore("entries").getAll();
            request.onerror = () => {
              db.close();
              reject(request.error);
            };
            request.onsuccess = () => {
              const rows = request.result as {
                media: string;
                kind: string;
                mime: string;
                etag: string;
                size: number;
              }[];
              db.close();
              resolve(
                rows.map(({ media, kind, mime, etag, size }) => ({
                  media,
                  kind,
                  mime,
                  etag,
                  size,
                })),
              );
            };
          };
        },
      ),
  );
}

async function measureDerivativeBodies(page: Page) {
  await page.addInitScript(() => {
    const measurements: { url: string; status: number; bytes: number }[] = [];
    Object.assign(window, { derivativeMeasurements: measurements });
    const transport = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await transport(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (
        url.pathname.startsWith("/api/media/") &&
        ["thumbnail", "poster"].includes(url.searchParams.get("class") ?? "")
      ) {
        measurements.push({
          url: url.href,
          status: response.status,
          bytes: (await response.clone().arrayBuffer()).byteLength,
        });
      }
      return response;
    };
  });
}

async function registerPosterFixture(page: Page, x: Awaited<ReturnType<typeof seedPhotos>>) {
  const bytes = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 900;
      canvas.height = 600;
      const stream = canvas.captureStream(10);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
      const chunks: Blob[] = [];
      const stopped = new Promise<void>((r) => {
        recorder.onstop = () => r();
      });
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.start();
      const context = canvas.getContext("2d")!;
      context.fillStyle = "red";
      context.fillRect(0, 0, 900, 600);
      // Same short source-clip fixture as R3 playback tests. This duration creates
      // media data; cache/deletion races below use explicit gates, not this timer.
      await new Promise((resolve) => setTimeout(resolve, 250));
      recorder.stop();
      await stopped;
      stream.getTracks().forEach((track) => track.stop());
      return Array.from(
        new Uint8Array(await new Blob(chunks, { type: "video/webm" }).arrayBuffer()),
      );
    }),
  );
  const p = x.photos[1];
  const posterBytes = await nativeVideoPoster(bytes);
  const original = `${x.f.user.id}/native-v2/${p.reservation}`;
  const oldThumbnail = `${x.f.user.id}/observations/${p.observation}/derived/${p.id}/v1/thumbnail.webp`;
  const poster = `${x.f.user.id}/observations/${p.observation}/derived/${p.id}/v1/poster.webp`;
  expect((await x.storage.remove([original, oldThumbnail])).error).toBeNull();
  expect((await x.storage.upload(original, bytes, { contentType: "video/webm" })).error).toBeNull();
  expect(
    (
      await x.storage.upload(poster, posterBytes, {
        contentType: "image/webp",
        metadata: { sha256: createHash("sha256").update(posterBytes).digest("hex") },
      })
    ).error,
  ).toBeNull();
  x.keys.push(poster);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const db = await pool.connect();
  try {
    await db.query("begin; set local session_replication_role='replica'");
    await db.query(
      "update public.media_assets set media_type='video',mime_type='video/webm',file_size_bytes=$2,checksum_sha256=$3 where id=$1",
      [p.id, bytes.length, sha],
    );
    await db.query(
      "update private.media_upload_reservations set expected_mime_type='video/webm',expected_size_bytes=$2,expected_sha256=$3 where id=$1",
      [p.reservation, bytes.length, sha],
    );
    await db.query(
      "update private.media_upload_receipts set verified_mime_type='video/webm',verified_size_bytes=$2,verified_sha256=$3 where reservation_id=$1",
      [p.reservation, bytes.length, sha],
    );
    await db.query(
      "update public.media_derivatives set kind='poster',storage_path=$2,byte_size=$3 where media_asset_id=$1",
      [p.id, poster, posterBytes.length],
    );
    await db.query(
      "update private.protected_media_objects set derivative_kind='poster' where id=$1",
      [p.thumbObject],
    );
    await db.query(
      "update private.protected_media_object_keys set storage_path=$2 where protected_media_object_id=$1",
      [p.thumbObject, poster],
    );
    await db.query("commit");
  } finally {
    await db.query("rollback");
    db.release();
  }
  return p.id;
}

async function openNormalMedia(page: Page, email: string) {
  await login(page, email);
  await openObservationFromCleanup(page);
  await page.getByRole("combobox", { name: "写真表示モード" }).selectOption("all");
}

test("synced photo and poster reuse verified bytes in detail and the list", async ({ page }) => {
  const x = await seedPhotos();
  try {
    // The genuine WebM is created locally; the poster is already registered.
    await page.goto("/login");
    const video = await registerPosterFixture(page, x);
    await measureDerivativeBodies(page);
    const originals: string[] = [];
    const listConfirmations: string[] = [];
    page.on("request", (r) => {
      if (/class=(original|preview)/.test(r.url())) originals.push(r.url());
      if (r.url().endsWith("/api/media/observation-list")) listConfirmations.push(r.url());
    });
    await openNormalMedia(page, x.f.user.email);
    const images = page.getByTestId("native-observation-media").locator("img");
    await expect(images).toHaveCount(2);
    for (const image of await images.all()) {
      await expect(image).toBeVisible();
      await expect
        .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
    }
    expect((await derivativeCacheRows(page)).map((row) => row.kind).sort()).toEqual([
      "poster",
      "thumbnail",
    ]);
    expect((await derivativeCacheRows(page)).find((row) => row.media === video)?.kind).toBe(
      "poster",
    );
    await page.reload();
    await expect(images).toHaveCount(2);
    const measurements = await page.evaluate(
      () =>
        (
          window as unknown as {
            derivativeMeasurements: { status: number; bytes: number }[];
          }
        ).derivativeMeasurements,
    );
    expect(measurements).toEqual([]);
    expect(originals).toEqual([]);
    await page.getByRole("link", { name: /調査に戻る/ }).click();
    const card = page.locator(`a[href="/observations/${x.observationId}/edit"]`);
    await expect(card).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId("native-media-summary").locator("img")).toBeVisible();
    const repeated = await page.evaluate(
      (mediaIds) =>
        (
          window as unknown as {
            derivativeMeasurements: { url: string; status: number; bytes: number }[];
          }
        ).derivativeMeasurements.filter((row) =>
          mediaIds.some((id) => row.url.includes(`/api/media/${id}/`)),
        ),
      x.photos.map((p) => p.id),
    );
    expect(listConfirmations).toHaveLength(1);
    expect(repeated).toEqual([]);
    expect(originals).toEqual([]);

    // A legacy Storage row with the same ETag and bytes has no registered SHA
    // evidence for the list. Only its existing M4 path can confirm it.
    const picture = x.keys.find(
      (key) => key.endsWith("/thumbnail.webp") && key.includes(x.photos[0].id),
    )!;
    await pool.query(
      "update storage.objects set user_metadata=null where bucket_id='v2-media' and name=$1",
      [picture],
    );
    await page.getByRole("button", { name: "再読み込み", exact: true }).click();
    await expect(card).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId("native-media-summary").locator("img")).toBeVisible();
    const legacy = await page.evaluate(
      () =>
        (
          window as unknown as {
            derivativeMeasurements: { url: string; status: number; bytes: number }[];
          }
        ).derivativeMeasurements,
    );
    expect(legacy.filter((row) => row.url.includes(x.photos[0].id))).toEqual([
      expect.objectContaining({ status: 304, bytes: 0 }),
    ]);
  } finally {
    await x.storage.remove(x.keys);
  }
});

for (const listResumeFlag of ["unset", "off"] as const) {
  test.describe(`owner observation list rollout (${listResumeFlag})`, () => {
    test.use({ listResumeFlag });
    test("uses the legacy list and retains the existing M4 ETag cache", async ({
      page,
      baseURL,
    }) => {
      const x = await seedPhotos();
      const listPath = "/api/media/observation-list";
      const listChecks: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === listPath) listChecks.push(request.url());
      });
      try {
        // An invalid input would be 400 if the request got to the list parser.
        const blocked = await page.request.post(listPath, { data: "invalid JSON" });
        expect(blocked.status()).toBe(404);
        expect(await blocked.body()).toHaveLength(0);

        await page
          .context()
          .addCookies([{ name: PHOTO_DISPLAY_COOKIE, value: "representative", url: baseURL! }]);
        await login(page, x.f.user.email);
        const surveyLink = page.locator(`a[href="/surveys/${x.f.survey}"]`).first();
        const card = page.locator(`a[href="/observations/${x.observationId}/edit"]`);
        const cardImage = card.getByTestId("native-media-summary").locator("img");
        const initial = page.waitForResponse((response) =>
          x.photos.some((photo) =>
            response.url().includes(`/api/media/${photo.id}/delivery?class=thumbnail`),
          ),
        );
        await surveyLink.click();
        await expect(card).toContainText("削除試験の観察1");
        await card.scrollIntoViewIfNeeded();
        await expect(cardImage).toBeVisible();
        const first = await initial;
        expect(first.status()).toBe(200);
        const etag = first.headers().etag;
        expect(etag).toMatch(/^"sfn1-/);

        await page.locator('a[href="/"]').first().click();
        await page.waitForURL((url) => url.pathname === "/");
        const conditional = page.waitForResponse((response) => response.url() === first.url());
        await surveyLink.click();
        await expect(card).toBeVisible();
        await card.scrollIntoViewIfNeeded();
        await expect(cardImage).toBeVisible();
        const confirmed = await conditional;
        expect(confirmed.request().headers()["if-none-match"]).toBe(etag);
        expect(confirmed.status()).toBe(304);
        expect(confirmed.headers()["content-length"]).toBeUndefined();
        expect(listChecks).toEqual([]);
      } finally {
        await x.storage.remove(x.keys);
      }
    });
  });
}

test.describe("owner observation list resume", () => {
  test.use({ listResumePhotos: true });

  test("confirms the retained list once, generates or fetches only the missing target, and reloads other-device edits", async ({
    page,
    browser,
    baseURL,
    resumePhotos,
  }) => {
    const x = resumePhotos!;
    const surveyLink = `/surveys/${x.f.survey}`;
    const cards = x.f.ids.map((id) => page.locator(`a[href="/observations/${id}/edit"]`));
    const summaries = cards.map((card) => card.getByTestId("native-media-summary"));
    const requests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        /\/api\/media\/.*(observation-list|delivery|thumbnail)$|get_observation_media_creator_safe$/.test(
          path,
        )
      )
        requests.push(path);
    });
    const list = "/api/media/observation-list";
    const missing = x.photos[2].id;
    const generation = `/api/media/${missing}/thumbnail`;
    const delivery = (id: string) => `/api/media/${id}/delivery`;
    const show = async (index: number) => {
      await expect(cards[index]).toBeVisible();
      await cards[index].scrollIntoViewIfNeeded();
      await expect(summaries[index].locator("img")).toBeVisible();
    };
    const fromHome = () => page.locator(`a[href="${surveyLink}"]`).first().click();
    const goHome = async () => {
      await page.locator('a[href="/"]').first().click();
      await page.waitForURL((url) => url.pathname === "/");
    };
    await page.goto("/login");
    await page
      .context()
      .addCookies([{ name: PHOTO_DISPLAY_COOKIE, value: "representative", url: baseURL! }]);
    await registerPosterFixture(page, x);
    await page.route(`**${generation}`, (route) => route.abort(), { times: 1 });
    await login(page, x.f.user.email);
    await fromHome();
    await show(0);
    await show(1);
    await expect(summaries[1].locator("img")).toHaveAttribute("alt", "本人の代表動画の縮小表示");
    await cards[2].scrollIntoViewIfNeeded();
    await expect(summaries[2]).toContainText("画像表示不可");

    await goHome();
    requests.length = 0;
    await fromHome();
    for (const index of [0, 1, 2]) await show(index);
    expect(requests).toEqual([list, generation, delivery(missing)]);
    expect((await derivativeCacheRows(page)).map((row) => row.kind).sort()).toEqual([
      "poster",
      "thumbnail",
      "thumbnail",
    ]);

    await goHome();
    const second = await browser.newContext({ baseURL, serviceWorkers: "block" });
    try {
      const other = await second.newPage();
      await login(other, x.f.user.email);
      const proof = other.waitForRequest((request) => request.url().endsWith(list));
      await other.locator(`a[href="${surveyLink}"]`).first().click();
      const authorization = (await proof).headers().authorization;
      const headers = { authorization, apikey: SUPABASE_ANON_KEY, Prefer: "return=representation" };
      const observations = `${SUPABASE_URL}/rest/v1/observations`;
      const edited = await other.request.patch(`${observations}?id=eq.${x.f.ids[0]}`, {
        headers,
        data: { current_vernacular_name: "別端末で編集した観察" },
      });
      expect(edited.ok(), await edited.text()).toBe(true);
      expect(await edited.json()).toHaveLength(1);
      const added = await other.request.post(observations, {
        headers,
        data: { survey_id: x.f.survey, current_vernacular_name: "別端末で追加した観察" },
      });
      expect(added.ok(), await added.text()).toBe(true);
      expect(await added.json()).toHaveLength(1);
    } finally {
      await second.close();
    }

    requests.length = 0;
    await fromHome();
    for (const index of [0, 1, 2]) await show(index);
    expect(requests).toEqual([list]);
    await expect(cards[0]).toContainText("削除試験の観察1");
    await expect(page.getByText("別端末で追加した観察")).toHaveCount(0);

    await goHome();
    await page.evaluate(
      (media) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("satoyama-synced-derivatives-v1");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("entries", "readwrite");
            const cursor = tx.objectStore("entries").openCursor();
            cursor.onsuccess = () => {
              const row = cursor.result;
              if (!row) return;
              if (row.value.media === media) row.delete();
              row.continue();
            };
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          };
        }),
      missing,
    );
    requests.length = 0;
    await fromHome();
    for (const index of [0, 1, 2]) await show(index);
    expect(requests).toEqual([list, delivery(missing)]);
    await page.getByRole("button", { name: "再読み込み", exact: true }).click();
    await expect(page.getByText("別端末で編集した観察", { exact: true })).toBeVisible();
    await expect(page.getByText("別端末で追加した観察", { exact: true })).toBeVisible();

    await goHome();
    await page.evaluate((path) => {
      const original = window.fetch.bind(window);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const state = { held: false, delivered: false, release };
      Object.assign(window, { heldListConfirmation: state });
      let first = true;
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        if (url.pathname !== path || !first) return original(input, init);
        first = false;
        const result = await original(input, init);
        state.held = result.ok;
        await gate; // Deliberately hand off the authorized response after cancellation.
        state.delivered = true;
        return result;
      };
    }, list);
    type HeldList = { held: boolean; delivered: boolean; release(): void };
    await fromHome();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { heldListConfirmation: HeldList }).heldListConfirmation.held,
        ),
      )
      .toBe(true);
    await goHome();
    await page.route(`**${list}`, (route) => route.abort(), { times: 1 });
    requests.length = 0;
    await fromHome();
    await expect(page.getByText("観察一覧を確認できませんでした。")).toBeVisible();
    await page.evaluate(() =>
      (window as unknown as { heldListConfirmation: HeldList }).heldListConfirmation.release(),
    );
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { heldListConfirmation: HeldList }).heldListConfirmation
              .delivered,
        ),
      )
      .toBe(true);
    await expect(page.getByTestId("native-media-summary").locator("img")).toHaveCount(0);
    expect(requests).toEqual([list]);

    await page.getByRole("button", { name: "再読み込み", exact: true }).click();
    await show(0);
    await pool.query(
      "update public.session_memberships set status='revoked',revoked_at=now(),revoked_by_participant_id=$2,revoke_reason='list fixture' where survey_id=$1 and participant_id=$2",
      [x.f.survey, x.f.actors.creator.participant],
    );
    const revoked = page.waitForResponse(
      (response) => response.url().endsWith(list) && response.status() === 200,
    );
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(await (await revoked).json()).toEqual([]);
    await expect(page.getByTestId("native-media-summary").locator("img")).toHaveCount(0);
  });
});

test.describe("synced derivative cache across two installations", () => {
  test.use({ pauseStorageDeletes: true });
  test("stops cached display before another installation's Storage DELETE and rejects an older 304", async ({
    page,
    browser,
    baseURL,
    storageDeleteGate,
  }) => {
    expect(storageDeleteGate).toBeTruthy();
    const x = await seedPhotos();
    const second = await browser.newContext({ baseURL });
    let releaseOld!: () => void;
    try {
      const credentials = new Map<string, Record<string, string>>();
      page.on("request", (request) => {
        if (request.url().includes("/delivery?class=thumbnail"))
          credentials.set(new URL(request.url()).pathname, request.headers());
      });
      await measureDerivativeBodies(page);
      await openNormalMedia(page, x.f.user.email);
      await expect(page.getByTestId("native-observation-media").locator("img")).toHaveCount(2);
      const cached = await derivativeCacheRows(page);
      expect(cached).toHaveLength(2);
      const other = await second.newPage();
      const confirmation = await openPhotoDetail(other, x.f.user.email);
      await expect(
        confirmation.getByRole("button", { name: "この写真1枚の削除を確定" }),
      ).toBeEnabled();
      const text = await confirmation.innerText();
      const target = x.photos.find((p) => text.includes(p.id))!;
      const sibling = x.photos.find((p) => p.id !== target.id)!;
      expect(target).toBeTruthy();
      let held!: () => void, finished!: () => void;
      const prepared = new Promise<void>((r) => {
        held = r;
      });
      const released = new Promise<void>((r) => {
        releaseOld = r;
      });
      const oldFinished = new Promise<void>((r) => {
        finished = r;
      });
      let first = true;
      await page.route(`**/api/media/${target.id}/delivery?class=thumbnail*`, async (route) => {
        if (!first) return route.continue();
        first = false;
        const response = await route.fetch();
        expect(response.status()).toBe(304);
        held();
        await released;
        // Cancellation is expected when the owner closes the old preview.
        await route.fulfill({ response }).catch(() => {});
        finished();
      });
      await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
      await prepared;
      const confirmed = other
        .waitForResponse(
          (r) =>
            r.url().endsWith("/api/test-delete") &&
            r.request().postDataJSON()?.action === "photo_confirm",
        )
        .then((r) => r.json());
      await confirmation.getByRole("button", { name: "この写真1枚の削除を確定" }).click();
      await Promise.race([
        storageDeleteGate!.entered,
        confirmed.then((result) => {
          throw new Error(`Confirmation finished before Storage control point: ${result.status}`);
        }),
      ]);
      const job = (
        await pool.query(
          "select state,cleanup_evidence from private.test_delete_jobs where media_id=$1",
          [target.id],
        )
      ).rows;
      expect(job).toHaveLength(1);
      expect(job[0].state).toBe("active");
      expect(job[0].cleanup_evidence).toEqual(
        expect.arrayContaining([expect.objectContaining({ destructive_started: true })]),
      );
      expect(
        (await x.storage.download(`${x.f.user.id}/native-v2/${target.reservation}`)).error,
      ).toBeNull();
      expect(
        (
          await x.storage.download(
            `${x.f.user.id}/observations/${x.observationId}/derived/${target.id}/v1/thumbnail.webp`,
          )
        ).error,
      ).toBeNull();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "キャンセル", exact: true })
        .click();
      // Opening this target again crosses the current #177 job reader, which
      // revokes its URLs/cache while the independent B request is still gated.
      await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
      await expect(
        page.getByText("本人認証または対象を確認できません。", { exact: true }),
      ).toBeVisible();
      await expect(page.getByTestId("native-observation-media").locator("img")).toHaveCount(1);
      const entry = cached.find((e) => e.media === target.id)!;
      const path = `/api/media/${target.id}/delivery`;
      const denied = await page.request.get(
        new URL(`${path}?class=thumbnail&version=1`, page.url()).toString(),
        {
          headers: { ...credentials.get(path), "If-None-Match": entry.etag },
        },
      );
      expect(denied.status()).toBe(503);
      expect(await denied.body()).toHaveLength(0);
      expect(denied.headers().etag).toBeUndefined();
      expect((await derivativeCacheRows(page)).map((row) => row.media)).toEqual([sibling.id]);
      releaseOld();
      await oldFinished;
      expect((await derivativeCacheRows(page)).map((row) => row.media)).toEqual([sibling.id]);
      storageDeleteGate!.release();
      expect((await confirmed).status).toBe("done");
      await expect(other.getByText(/削除済み（最終確認日時:/)).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: "原本を表示", exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByTestId("native-observation-media").locator("img")).toHaveCount(1);
      expect((await derivativeCacheRows(page)).map((row) => row.media)).toEqual([sibling.id]);
      const measurements = await page.evaluate(
        () =>
          (
            window as unknown as {
              derivativeMeasurements: { url: string; status: number; bytes: number }[];
            }
          ).derivativeMeasurements,
      );
      expect(measurements).toEqual([]);
      expect(measurements.some((row) => row.url.includes(target.id) && row.status === 200)).toBe(
        false,
      );
      expect(
        (await x.storage.download(`${x.f.user.id}/native-v2/${target.reservation}`)).error,
      ).not.toBeNull();
      expect(
        (await x.storage.download(`${x.f.user.id}/native-v2/${sibling.reservation}`)).error,
      ).toBeNull();
    } finally {
      releaseOld?.();
      storageDeleteGate?.release();
      await second.close();
      await x.storage.remove(x.keys);
    }
  });
});

test.describe("whole observation deletion with derivative cache ON", () => {
  test.use({ bundleEnabled: true, pauseStorageDeletes: true });
  test("another browser admits the whole observation before Storage DELETE; all cached images and a late 304 stay unavailable", async ({
    page,
    browser,
    baseURL,
    storageDeleteGate,
  }) => {
    const x = await seedPhotos();
    const second = await browser.newContext({ baseURL, serviceWorkers: "block" });
    const releaseOld = () =>
      page.evaluate(() => {
        (
          window as unknown as { heldDerivative304?: { release(): void } }
        ).heldDerivative304?.release();
      });
    try {
      await page.goto("/login");
      await registerPosterFixture(page, x);
      const credentials = new Map<string, Record<string, string>>();
      page.on("request", (request) => {
        if (/\/delivery\?class=(thumbnail|poster)/.test(request.url()))
          credentials.set(new URL(request.url()).pathname, request.headers());
      });
      await measureDerivativeBodies(page);
      await openNormalMedia(page, x.f.user.email);
      const images = page.getByTestId("native-observation-media").locator("img");
      await expect(images).toHaveCount(2);
      await expect.poll(async () => (await derivativeCacheRows(page)).length).toBe(2);
      const cached = await derivativeCacheRows(page);
      expect(cached.map((row) => row.kind).sort()).toEqual(["poster", "thumbnail"]);
      const urls = await images.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("src")!),
      );
      const recheck = await page.context().newPage();
      const survey = `/surveys/${x.f.survey}`;
      const targetCard = recheck.locator(`a[href="/observations/${x.observationId}/edit"]`);
      await recheck.goto(survey);
      await expect(targetCard).toBeVisible();
      await recheck.locator('a[href="/"]').first().click();
      await recheck.waitForURL((url) => url.pathname === "/");
      const other = await second.newPage();
      await login(other, x.f.user.email);
      await other.locator(`a[href="/surveys/${x.f.survey}"]`).first().click();
      await other.locator(`a[href="/observations/${x.observationId}/edit"]`).click();
      await other.getByRole("button", { name: "この観察を削除", exact: true }).click();
      await expect(other.getByLabel("観察一式の削除内容を確認")).toContainText(
        "写真 1件・動画 1件",
      );

      const target = x.photos[0];
      await page.evaluate((media) => {
        const transport = window.fetch.bind(window);
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const state = { prepared: false, delivered: false, status: 0, bytes: -1, release };
        Object.assign(window, { heldDerivative304: state });
        let first = true;
        window.fetch = async (input, init) => {
          const response = await transport(input, init);
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          if (
            first &&
            url.pathname === `/api/media/${media}/delivery` &&
            url.searchParams.get("class") === "thumbnail"
          ) {
            first = false;
            state.status = response.status;
            state.bytes = (await response.clone().arrayBuffer()).byteLength;
            state.prepared = true;
            // Hold an actual M4 response after receipt, deliberately delivering
            // it even if cancellation occurs. The cache must reject it itself.
            await released;
            state.delivered = true;
          }
          return response;
        };
      }, target.id);
      await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const { prepared, status, bytes } = (
              window as unknown as {
                heldDerivative304: { prepared: boolean; status: number; bytes: number };
              }
            ).heldDerivative304;
            return { prepared, status, bytes };
          }),
        )
        .toEqual({ prepared: true, status: 304, bytes: 0 });
      const confirmed = other
        .waitForResponse(
          (response) =>
            response.url().endsWith("/api/test-delete") &&
            response.request().postDataJSON()?.action === "observation_confirm",
        )
        .then((response) => response.json());
      await other.getByRole("checkbox", { name: /科学的に採用/ }).check();
      await other.getByRole("button", { name: "確認した内容で削除する" }).click();
      await Promise.race([
        storageDeleteGate!.entered,
        confirmed.then((result) => {
          throw new Error(`Finished before Storage gate: ${result.status}`);
        }),
      ]);
      const jobs = (
        await pool.query(
          "select id,parent_job_id,target_kind,state from private.test_delete_jobs where observation_id=$1",
          [x.observationId],
        )
      ).rows;
      const parent = jobs.find((job) => job.target_kind === "t0_observation");
      expect(parent?.state).toBe("active");
      expect(jobs.filter((job) => job.parent_job_id === parent.id)).toHaveLength(2);
      for (const path of x.keys.filter(
        (key) => !key.endsWith("thumbnail.webp") || key.includes(target.id),
      ))
        expect((await x.storage.download(path)).error).toBeNull();
      for (const entry of cached) {
        const path = `/api/media/${entry.media}/delivery`;
        const denied = await page.request.get(`${baseURL}${path}?class=${entry.kind}&version=1`, {
          headers: { ...credentials.get(path), "If-None-Match": entry.etag },
        });
        expect(denied.status()).toBe(503);
        expect(await denied.body()).toHaveLength(0);
        expect(denied.headers().etag).toBeUndefined();
      }
      // The fresh list confirmation removes the parent while Storage remains,
      // reconciles both images, and notifies the still-open older detail reader.
      const checkedList = recheck.waitForResponse(
        (response) =>
          response.url().endsWith("/api/media/observation-list") && response.status() === 200,
      );
      await recheck.locator(`a[href="${survey}"]`).first().click();
      expect(await (await checkedList).json()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: x.observationId })]),
      );
      await expect(targetCard).toHaveCount(0);
      await expect.poll(() => derivativeCacheRows(page)).toEqual([]);
      await expect(images).toHaveCount(0);
      expect(
        await page.evaluate(
          async (values) =>
            Promise.all(
              values.map(async (url) => {
                try {
                  await fetch(url);
                  return false;
                } catch {
                  return true;
                }
              }),
            ),
          urls,
        ),
      ).toEqual([true, true]);
      await releaseOld();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  heldDerivative304: { delivered: boolean };
                }
              ).heldDerivative304.delivered,
          ),
        )
        .toBe(true);
      await expect(
        page.getByRole("button", { name: "この写真1枚の削除を確定" }).and(page.locator(":enabled")),
      ).toHaveCount(0);
      // Returning to the detail screen independently runs its existing
      // creator-safe check and closes the confirmation panel.
      await page.bringToFront();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(images).toHaveCount(0);
      expect(await derivativeCacheRows(page)).toEqual([]);
      storageDeleteGate!.release();
      expect((await confirmed).status).toBe("done");
      await expect(other.getByText(/削除が完了しました/)).toBeVisible();
      await other.getByRole("link", { name: "調査一覧に戻る" }).click();
      await expect(other.locator(`a[href="/observations/${x.observationId}/edit"]`)).toHaveCount(0);
      expect(
        (await pool.query("select id from public.observations where id=$1", [x.observationId]))
          .rows,
      ).toEqual([]);
      for (const path of x.keys) expect((await x.storage.download(path)).error).not.toBeNull();
      expect(await derivativeCacheRows(page)).toEqual([]);
    } finally {
      await releaseOld().catch(() => {});
      storageDeleteGate?.release();
      await second.close();
      await x.storage.remove(x.keys);
    }
  });
});

test.describe("whole observation deletion with derivative cache OFF", () => {
  test.use({ bundleEnabled: true, derivativeCacheEnabled: false });
  test("normal images reload with 200 without validators, then whole observation deletion completes", async ({
    page,
  }) => {
    const x = await seedPhotos();
    try {
      await measureDerivativeBodies(page);
      const responses: { status: number; etag?: string }[] = [];
      page.on("response", (response) => {
        if (response.url().includes("/delivery?class=thumbnail"))
          responses.push({ status: response.status(), etag: response.headers().etag });
      });
      await openNormalMedia(page, x.f.user.email);
      const images = page.getByTestId("native-observation-media").locator("img");
      await expect(images).toHaveCount(2);
      await expect.poll(() => responses.length).toBe(2);
      expect(responses.every((response) => response.status === 200 && !response.etag)).toBe(true);
      expect(await derivativeCacheRows(page)).toEqual([]);
      await page.reload();
      await page
        .getByRole("button", { name: "原本を表示", exact: true })
        .first()
        .scrollIntoViewIfNeeded();
      await expect(images).toHaveCount(2);
      await expect.poll(() => responses.length).toBe(4);
      expect(responses.every((response) => response.status === 200 && !response.etag)).toBe(true);
      expect(await derivativeCacheRows(page)).toEqual([]);
      await expect
        .poll(() =>
          images.evaluateAll((nodes) =>
            nodes.every((node) => (node as HTMLImageElement).naturalWidth > 0),
          ),
        )
        .toBe(true);
      await page.getByRole("button", { name: "この観察を削除", exact: true }).click();
      await expect(page.getByLabel("観察一式の削除内容を確認")).toContainText("写真 2件・動画 0件");
      await page.getByRole("checkbox", { name: /科学的に採用/ }).check();
      await page.getByRole("button", { name: "確認した内容で削除する" }).click();
      await expect(page.getByText(/削除が完了しました/)).toBeVisible({ timeout: 45000 });
      await page.getByRole("link", { name: "調査一覧に戻る" }).click();
      await expect(page.locator(`a[href="/observations/${x.observationId}/edit"]`)).toHaveCount(0);
      expect(
        (await pool.query("select id from public.observations where id=$1", [x.observationId]))
          .rows,
      ).toEqual([]);
      for (const path of x.keys) expect((await x.storage.download(path)).error).not.toBeNull();
      expect(await derivativeCacheRows(page)).toEqual([]);
    } finally {
      await x.storage.remove(x.keys);
    }
  });
});

test("synced derivative cache denies revoked membership without displaying cached confirmation", async ({
  page,
}) => {
  const x = await seedPhotos();
  try {
    let headers: Record<string, string> = {};
    page.on("request", (request) => {
      if (request.url().includes("/delivery?class=thumbnail")) headers = request.headers();
    });
    const dialog = await openPhotoDetail(page, x.f.user.email);
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    const entry = (await derivativeCacheRows(page))[0];
    expect(entry).toBeTruthy();
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    const db = await pool.connect();
    try {
      await db.query("begin; set local session_replication_role='replica'");
      await db.query(
        "update public.session_memberships set status='revoked',revoked_at=now(),revoked_by_participant_id=$2,revoke_reason='cache browser fixture' where survey_id=$1 and participant_id=$2",
        [x.f.survey, x.f.actors.creator.participant],
      );
      await db.query("commit");
    } finally {
      await db.query("rollback");
      db.release();
    }
    const denied = await page.request.get(
      new URL(
        `/api/media/${entry.media}/delivery?class=thumbnail&version=1`,
        page.url(),
      ).toString(),
      {
        headers: { ...headers, "If-None-Match": entry.etag },
      },
    );
    expect(denied.status()).toBe(503);
    expect(await denied.body()).toHaveLength(0);
    expect(denied.headers().etag).toBeUndefined();
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await expect(dialog.getByText(/確認用の縮小画像を取得できません/)).toBeVisible();
    await expect(dialog.locator("img")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeDisabled();
    expect(await derivativeCacheRows(page)).toEqual([]);
    expect(
      (await x.storage.download(`${x.f.user.id}/native-v2/${x.photos[0].reservation}`)).error,
    ).toBeNull();
  } finally {
    await x.storage.remove(x.keys);
  }
});

test("synced derivative cache never falls back offline and purges old binding on logout and Account switch", async ({
  page,
  context,
}) => {
  const x = await seedPhotos();
  let release!: () => void;
  try {
    const dialog = await openPhotoDetail(page, x.f.user.email);
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    const entry = (await derivativeCacheRows(page))[0];
    const oldUrl = await dialog.locator("img").getAttribute("src");
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    await context.setOffline(true);
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await expect(
      page.getByText("本人認証または対象を確認できません。", { exact: true }),
    ).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "この写真1枚の削除を確定" })).toHaveCount(0);
    expect(
      await page.evaluate(async (url) => {
        try {
          await fetch(url!);
          return true;
        } catch {
          return false;
        }
      }, oldUrl),
    ).toBe(false);
    await context.setOffline(false);
    // A visible button is published only after the canonical namespace returns.
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    let entered!: () => void, done!: () => void;
    const waiting = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const finished = new Promise<void>((r) => {
      done = r;
    });
    await page.route(`**/api/media/${entry.media}/delivery?class=thumbnail*`, async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(304);
      entered();
      await gate;
      await route.fulfill({ response }).catch(() => {});
      done();
    });
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await waiting;
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    await page.goto("/");
    await page.getByRole("button", { name: "ログアウト", exact: true }).click();
    await page.waitForURL(/\/login/);
    expect(await derivativeCacheRows(page)).toEqual([]);
    const other = await createUser("derivative-other");
    await login(page, other.email);
    release();
    await finished;
    expect(await derivativeCacheRows(page)).toEqual([]);
    expect(await page.locator("body").textContent()).not.toContain(entry.media);
    await expect(page.locator(`img[src="${oldUrl}"]`)).toHaveCount(0);
  } finally {
    release?.();
    await context.setOffline(false);
    await x.storage.remove(x.keys);
  }
});

test("synced derivative cache uses a bodyless 304 after reload and refetches missing, corrupt and expired bytes", async ({
  page,
}) => {
  const x = await seedPhotos();
  try {
    await measureDerivativeBodies(page);
    await openPhotoDetail(page, x.f.user.email);
    const dialog = page.getByRole("dialog", { name: "写真1枚のサーバー削除を確認" });
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    const entries = await derivativeCacheRows(page);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("thumbnail");
    expect(entries[0].etag).toMatch(/^"sfn1-[A-Za-z0-9_-]{43}"$/);
    const media = entries[0].media;
    const showAgain = async (status: number) => {
      await page.reload();
      const delivered = page.waitForResponse(
        (response) =>
          response.url().includes(`/api/media/${media}/delivery?class=thumbnail`) &&
          response.request().method() === "GET",
      );
      await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
      const response = await delivered;
      expect(response.status()).toBe(status);
      if (status === 304) expect(response.headers()["content-length"]).toBeUndefined();
      // Capture the actual Fetch body before returning it to the application.
      // Chromium may release the DevTools response record across navigations.
      await expect
        .poll(() =>
          page.evaluate(
            (media) =>
              (
                window as unknown as {
                  derivativeMeasurements: { url: string; status: number; bytes: number }[];
                }
              ).derivativeMeasurements
                .filter((m) => m.url.includes(`/api/media/${media}/delivery`))
                .map((m) => ({ status: m.status, bytes: m.bytes })),
            media,
          ),
        )
        .toEqual([{ status, bytes: status === 304 ? 0 : x.thumbnail.length }]);
      const image = page.getByRole("dialog").locator("img");
      await expect(image).toBeVisible();
      expect(
        await image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0),
      ).toBe(true);
      await expect(page.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    };
    await showAgain(304);
    for (const mode of ["missing", "corrupt", "expired"] as const) {
      await page.evaluate(
        (mode) =>
          new Promise<void>((resolve, reject) => {
            const open = indexedDB.open("satoyama-synced-derivatives-v1");
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result,
                transaction = db.transaction("entries", "readwrite"),
                store = transaction.objectStore("entries");
              transaction.oncomplete = () => {
                db.close();
                resolve();
              };
              transaction.onerror = () => {
                db.close();
                reject(transaction.error);
              };
              if (mode === "missing") store.clear();
              else {
                const request = store.getAll();
                request.onsuccess = () => {
                  for (const row of request.result) {
                    if (mode === "expired") row.expires = Date.now() - 1;
                    else
                      row.blob = new Blob([new Uint8Array(row.size).fill(7)], { type: row.mime });
                    store.put(row);
                  }
                };
              }
            };
          }),
        mode,
      );
      await showAgain(200);
    }
    await showAgain(304);
    expect(await derivativeCacheRows(page)).toHaveLength(1);
  } finally {
    await x.storage.remove(x.keys);
  }
});
for (const loss of ["not_delivered", "lost_response", "delayed_delivery"] as const) {
  test(`photo confirmation ${loss} recovers the same request and keeps the sibling`, async ({
    page,
  }) => {
    const x = await seedPhotos();
    let queued: { url: string; body: string; headers: Record<string, string> } | undefined;
    await page.route("**/api/test-delete", async (route) => {
      const request = route.request();
      if (request.postDataJSON().action === "photo_confirm" && !queued) {
        queued = {
          url: request.url(),
          body: request.postData()!,
          headers: await request.allHeaders(),
        };
        delete queued.headers["content-length"];
        if (loss === "lost_response") await route.fetch();
        await route.abort("failed");
      } else await route.continue();
    });
    try {
      const dialog = await openPhotoDetail(page, x.f.user.email);
      await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
      await dialog.getByRole("button", { name: "この写真1枚の削除を確定" }).click();
      await expect(page.getByText(/削除依頼の状態を確認できません/)).toBeVisible({
        timeout: 45000,
      });
      await expect(page.getByText(/処理ID:/)).toHaveCount(0);
      const receipt = await savedPhotoRequest(page);
      const countJobs = async () =>
        (
          await pool.query(
            "select count(*)::int n from private.test_delete_jobs where auth_subject=$1",
            [x.f.user.id],
          )
        ).rows[0].n;
      expect(await countJobs()).toBe(loss === "lost_response" ? 1 : 0);
      await page.reload();
      if (loss === "lost_response") {
        await expect(page.getByText(/削除済み（最終確認日時:/)).toBeVisible({ timeout: 45000 });
      } else {
        await expect(page.getByText("削除依頼は未登録", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "原本を表示", exact: true })).toHaveCount(2);
        expect(await countJobs()).toBe(0);
        const refused = await page.request.post(queued!.url, {
          headers: queued!.headers,
          data: JSON.stringify({ action: "photo_inspect", ...receipt, mediaId: randomUUID() }),
        });
        expect(await refused.json()).toEqual({ status: "unavailable" });
        await page.getByRole("button", { name: "同じ処理IDで確認し直す" }).click();
        await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
        expect(await savedPhotoRequest(page)).toEqual(receipt);
        expect(await countJobs()).toBe(0); // refreshing a preview never submits it
        if (loss === "delayed_delivery") {
          // Release the exact first packet from the controlled network queue.
          // It carries the original token, identity and request ID.
          const late = await page.request.post(queued!.url, {
            headers: queued!.headers,
            data: queued!.body,
          });
          expect((await late.json()).status).toBe("done");
        }
        await dialog.getByRole("button", { name: "この写真1枚の削除を確定" }).click();
        await expect(page.getByText(/削除済み（最終確認日時:/)).toBeVisible({ timeout: 45000 });
      }
      expect(await countJobs()).toBe(1);
      const job = (
        await pool.query(
          "select request_id,media_id from private.test_delete_jobs where auth_subject=$1",
          [x.f.user.id],
        )
      ).rows[0];
      expect(job).toEqual({ request_id: receipt.requestId, media_id: receipt.mediaId });
      expect(await savedPhotoRequest(page)).toEqual(receipt);
      const other = x.photos.find((p) => p.id !== receipt.mediaId)!;
      const wrongTarget = await page.request.post(queued!.url, {
        headers: queued!.headers,
        data: JSON.stringify({ action: "photo_inspect", ...receipt, mediaId: other.id }),
      });
      expect(await wrongTarget.json()).toEqual({ status: "unavailable" });
      expect(
        (
          await pool.query("select id from public.media_assets where observation_id=$1", [
            x.observationId,
          ])
        ).rows,
      ).toEqual([{ id: other.id }]);
      expect(
        (await x.storage.download(`${x.f.user.id}/native-v2/${other.reservation}`)).error,
      ).toBeNull();
      expect(
        (
          await x.storage.download(
            `${x.f.user.id}/native-v2/${x.photos.find((p) => p.id === receipt.mediaId)!.reservation}`,
          )
        ).error,
      ).not.toBeNull();
      expect(createHash("sha256").update(x.original).digest("hex")).toBe(x.sha);
    } finally {
      await x.storage.remove(x.keys);
    }
  });
}
test("photo confirmation without thumbnails retries, refuses denied originals and confirms only the selected original", async ({
  page,
}) => {
  const x = await seedPhotos(false);
  const originals: string[] = [];
  let deny = true;
  await page.route("**/api/media/*/delivery?class=original", async (route) => {
    originals.push(route.request().url());
    if (deny) await route.fulfill({ status: 403, body: "" });
    else await route.continue();
  });
  try {
    const dialog = await openPhotoDetail(page, x.f.user.email);
    const text = await dialog.innerText();
    const first = x.photos.find((p) => text.includes(p.id))!;
    const confirm = dialog.getByRole("button", { name: "この写真1枚の削除を確定" });
    await expect(dialog.getByText(/確認用の縮小画像を取得できません/)).toBeVisible();
    await expect(confirm).toBeDisabled();
    expect(originals).toHaveLength(0);
    await dialog.getByRole("button", { name: "画像の取得を再試行" }).click();
    await expect(dialog.getByText(/確認用の縮小画像を取得できません/)).toBeVisible();
    await dialog.getByRole("button", { name: "原本を表示して確認" }).click();
    await expect(dialog.getByText(/原本を表示できません/)).toBeVisible();
    await expect(confirm).toBeDisabled();
    expect(originals).toHaveLength(1);
    expect(
      (
        await pool.query(
          "select count(*)::int n from private.test_delete_jobs where auth_subject=$1",
          [x.f.user.id],
        )
      ).rows[0].n,
    ).toBe(0);
    deny = false;
    await dialog.getByRole("button", { name: "画像の取得を再試行" }).click();
    await expect(dialog.getByAltText("削除対象の写真原本")).toBeVisible();
    await expect(confirm).toBeEnabled();
    expect(originals.every((url) => url.includes(first.id))).toBe(true);
    // Cancellation and a new target must not inherit the previous decoded image.
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    await page.getByRole("button", { name: "写真2をサーバーから削除", exact: true }).click();
    await expect(dialog.getByText(/確認用の縮小画像を取得できません/)).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expect(dialog.getByAltText("削除対象の写真原本")).toHaveCount(0);
    const secondText = await dialog.innerText();
    const second = x.photos.find((p) => secondText.includes(p.id))!;
    expect(second.id).not.toBe(first.id);
    await dialog.getByRole("button", { name: "原本を表示して確認" }).click();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page.getByText(/削除済み（最終確認日時:/)).toBeVisible({ timeout: 45000 });
    expect(
      (
        await pool.query("select id from public.media_assets where observation_id=$1", [
          x.observationId,
        ])
      ).rows,
    ).toEqual([{ id: first.id }]);
    expect(
      (await x.storage.download(`${x.f.user.id}/native-v2/${first.reservation}`)).error,
    ).toBeNull();
    expect(createHash("sha256").update(x.original).digest("hex")).toBe(x.sha);
  } finally {
    await x.storage.remove(x.keys);
  }
});

test("photo confirmation discards its displayed proof when the current Auth session is revoked", async ({
  page,
}) => {
  const x = await seedPhotos();
  let bearer = "";
  let authHeaders: Record<string, string> = {};
  let previewInput: unknown;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/test-delete")) {
      bearer = request.headers().authorization ?? bearer;
      authHeaders = request.headers();
      if (request.postDataJSON().action === "photo_preview") previewInput = request.postDataJSON();
    }
  });
  try {
    const dialog = await openPhotoDetail(page, x.f.user.email);
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    // Exercise the sanitized refusal envelope deterministically. A rejected
    // preview is not a successful read of a registered deletion request.
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    let allowInitial = false;
    let previewCount = 0;
    const refusal = async (route: import("@playwright/test").Route) => {
      if (
        route.request().postDataJSON().action === "photo_preview" &&
        (!allowInitial || ++previewCount > 1)
      )
        await route.fulfill({ json: { status: "unavailable" } });
      else await route.continue();
    };
    await page.route("**/api/test-delete", refusal);
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await expect(
      page.getByText("本人認証または対象を確認できません。", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("同じ削除依頼の状態を確認しました。", { exact: true })).toHaveCount(
      0,
    );
    await expect(dialog).toHaveCount(0);
    // A decoded image alone is insufficient if the post-display check refuses.
    allowInitial = true;
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/確認用の縮小画像を取得できません/)).toBeVisible();
    await expect(
      page.getByText("本人認証または対象を確認できません。", { exact: true }),
    ).toBeVisible();
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeDisabled();
    await expect(page.getByText(/削除依頼の状態を確認しました/)).toHaveCount(0);
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    await page.unroute("**/api/test-delete", refusal);
    await page.getByRole("button", { name: "写真1をサーバーから削除", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "この写真1枚の削除を確定" })).toBeEnabled();
    const url = new URL("/api/test-delete", page.url()).toString();
    const headers: Record<string, string> = { ...authHeaders, origin: new URL(page.url()).origin };
    delete headers["content-length"];
    const valid = await page.request.post(url, { headers, data: previewInput });
    expect((await valid.json()).status).toBe("preview");
    const session = JSON.parse(
      Buffer.from(bearer.slice(7).split(".")[1], "base64url").toString(),
    ).session_id;
    expect(session).toBeTruthy();
    await pool.query("delete from auth.sessions where id=$1 and user_id=$2", [
      session,
      x.f.user.id,
    ]);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "この写真1枚の削除を確定" })).toHaveCount(0);
    const denied = await page.request.post(url, { headers, data: previewInput });
    expect(await denied.json()).toEqual({ status: "unavailable" });
    expect(
      (
        await pool.query(
          "select count(*)::int n from private.test_delete_jobs where auth_subject=$1",
          [x.f.user.id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await pool.query(
          "select count(*)::int n from public.media_assets where observation_id=$1",
          [x.observationId],
        )
      ).rows[0].n,
    ).toBe(2);
  } finally {
    await x.storage.remove(x.keys);
  }
});

async function seed(
  count = 2,
  legacy = true,
  {
    archiveFirst = false,
    owner,
  }: { archiveFirst?: boolean; owner?: Awaited<ReturnType<typeof createUser>> } = {},
) {
  const user = owner ?? (await createUser("delete-ui"));
  const db = await pool.connect();
  try {
    await db.query("begin");
    const f = await mediaFixture(db, { creator: user });
    await claims(db, user);
    await db.query("set local session_replication_role='replica'");
    await db.query("update public.media_derivatives set storage_path=$1 where media_asset_id=$2", [
      randomUUID(),
      f.own[0],
    ]);
    await db.query("update public.sites set authz_version=2 where id=$1", [f.site]);
    const ids = Array.from({ length: count }, () => randomUUID());
    for (let i = 0; i < ids.length; i++)
      await db.query(
        `insert into public.observations(id,survey_id,creator_participant_id,client_sync_id,current_vernacular_name,archived_at)
         values($1,$2,$3,$4,$5,case when $6 then clock_timestamp() end)`,
        [
          ids[i],
          f.survey,
          f.actors.creator.participant,
          randomUUID(),
          `削除試験の観察${i + 1}`,
          archiveFirst && i === 0,
        ],
      );
    await db.query(
      `insert into private.official_survey_create_operations(creator_participant_id,operation_id,survey_id,program_id,site_id,requested_start_mode,effective_started_at,effective_time_zone,created_at) values($1,$2,$3,$4,$5,'server_time',now(),'Asia/Tokyo',now()-interval '1 second')`,
      [f.actors.creator.participant, randomUUID(), f.survey, f.program, f.site],
    );
    await db.query("set local session_replication_role='origin'");
    const scope = legacy
      ? (
          await db.query(
            `insert into private.test_delete_scopes(auth_subject,participant_id,survey_id,stage,created_from,created_until,lineage,review_sha256,reviewed_at,scientific_nonadoption_confirmed,external_use_review_complete,enabled) values($1,$2,$3,'T0',now()-interval '1 day',now()+interval '1 day','official_operation',$4,now(),true,true,true) returning id`,
            [user.id, f.actors.creator.participant, f.survey, "ab".repeat(32)],
          )
        ).rows[0].id
      : null;
    await db.query("commit");
    return { user, ids, scope, ...f };
  } finally {
    await db.query("rollback");
    db.release();
  }
}
test("finds unmarked, unnamed observations in different ended surveys and restores a page", async ({
  page,
}) => {
  const first = await seed(23, false);
  const second = await seed(1, false, { owner: first.user });
  const excluded = [...first.ids].sort().at(-1)!;
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("set local session_replication_role='replica'");
    await db.query("update public.surveys set ended_at=now() where id=any($1::uuid[])", [
      [first.survey, second.survey],
    ]);
    await db.query(
      `update public.observations set observed_at='2020-01-01T12:00:00Z',
        current_vernacular_name=null, current_scientific_name=null, notes='記録 ' || id::text
        where id=any($1::uuid[])`,
      [[...first.ids, ...second.ids]],
    );
    await db.query("update public.media_assets set observation_id=$1 where id=$2", [
      excluded,
      first.own[0],
    ]);
    await db.query("commit");
  } finally {
    await db.query("rollback");
    db.release();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const images: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/media\/[^/]+\/(?:thumbnail|delivery)/.test(request.url()))
      images.push(request.url());
  });
  await login(page, first.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  const search = page.getByRole("region", { name: "自分の観察を探す" });
  await search.getByLabel("観察日時の開始").fill("2019-01-01T00:00");
  await search.getByLabel("観察日時の終了").fill("2021-01-01T00:00");
  await search.getByRole("checkbox", { name: "名前未入力のみ" }).check();
  await search.getByRole("button", { name: "検索する" }).click();
  const links = search.getByRole("link", { name: "名前未入力の観察" });
  await expect(search.locator(`a[href="/observations/${excluded}/edit"]`)).toBeVisible();
  const attachmentFilter = search.getByRole("checkbox", { name: "添付なしのみ" });
  await attachmentFilter.check();
  const searchResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/test-delete") &&
      response.request().method() === "POST" &&
      response.request().postDataJSON()?.withoutAttachments === true,
  );
  await search.getByRole("button", { name: "検索する" }).click();
  await expect(search.getByText("添付なし", { exact: true })).toHaveCount(20);
  const authorized = await searchResponse;
  expect(authorized.status()).toBe(200);
  expect((await authorized.allHeaders())["cache-control"]).toContain("no-store");
  const requestHeaders = authorized.request().headers();
  const denied = await page.request.post(authorized.url(), {
    data: authorized.request().postDataJSON(),
    headers: {
      origin: new URL(authorized.url()).origin,
      authorization: requestHeaders.authorization,
      "x-auth-context-id": requestHeaders["x-auth-context-id"],
      "x-installation-id": randomUUID(),
    },
  });
  expect(denied.status()).toBe(403);
  expect(await denied.text()).toBe("");
  await expect(links).toHaveCount(20);
  const firstPage = await links.evaluateAll((items) =>
    items.map((item) => item.getAttribute("href")),
  );
  await search.getByRole("button", { name: "次のページ" }).click();
  await expect(links).toHaveCount(3);
  const secondPage = await links.evaluateAll((items) =>
    items.map((item) => item.getAttribute("href")),
  );
  expect([...firstPage, ...secondPage].sort()).toEqual(
    [...first.ids, ...second.ids]
      .filter((id) => id !== excluded)
      .map((id) => `/observations/${id}/edit`)
      .sort(),
  );
  expect(images).toEqual([]);
  await links.first().click();
  await page.getByRole("link", { name: "自分の観察検索に戻る" }).click();
  await expect(search.getByRole("checkbox", { name: "名前未入力のみ" })).toBeChecked();
  await expect(links).toHaveCount(3);
  await expect(attachmentFilter).toBeChecked();
  expect(new URL(page.url()).search).toBe("");
});

test("real UI → Auth/binding → sealed preview → sequential DB jobs, with retained local files", async ({
  page,
}) => {
  const f = await seed();
  await login(page, f.user.email);
  let installation = "";
  page.on("request", (r) => {
    if (r.url().endsWith("/api/test-delete"))
      installation = r.headers()["x-installation-id"] ?? installation;
  });
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toBeEnabled();
  const d = (
    await pool.query(
      "select * from public.device_installations where installation_id=$1 and state='active'",
      [installation],
    )
  ).rows[0];
  const owner = {
    installation_id: d.installation_id,
    auth_context_id: d.auth_context_id,
    participant_id: d.participant_id,
    binding_id: d.binding_id,
    binding_epoch: Number(d.binding_epoch),
    auth_kind: d.auth_kind,
  };
  await page.evaluate(async (owner) => {
    localStorage.setItem("pr2-preserved-export", "keep");
    const request = indexedDB.open(`satoyama-field-queue-v2-${owner.installation_id}`);
    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(["local_originals", "original_blobs"], "readwrite");
        // Actual Vault stores, including an independent Account's namespace.
        for (const namespace of [
          owner,
          {
            ...owner,
            auth_context_id: crypto.randomUUID(),
            participant_id: crypto.randomUUID(),
            binding_id: crypto.randomUUID(),
          },
        ]) {
          const local_id = crypto.randomUUID(),
            id = `${namespace.installation_id}:${namespace.auth_context_id}:${namespace.participant_id}:${local_id}`;
          tx.objectStore("original_blobs").put({
            ...namespace,
            id,
            local_id,
            blob: new Blob(["original-bytes"], { type: "image/jpeg" }),
          });
          tx.objectStore("local_originals").put({
            ...namespace,
            id,
            local_id,
            received_via: "file_picker",
            received_at: Date.now(),
            mime_type: "image/jpeg",
            original_filename: "retained.jpg",
            file_last_modified: null,
            size_bytes: 14,
            storage_state: "saved",
            checksum_sha256: null,
            verification_state: "pending",
            verification_error: null,
            verified_at: null,
            verification_attempted_at: null,
          });
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
      };
    });
  }, owner);
  let confirmations = 0;
  const payloads: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/test-delete")) {
      payloads.push(r.postData() ?? "");
      if (r.postDataJSON()?.action === "confirm") confirmations++;
    }
  });
  await page.getByRole("button", { name: "表示中の削除候補をすべて選択" }).click();
  await page.getByRole("button", { name: "選択した2件の削除内容を確認" }).click();
  await expect(page.getByLabel("削除内容の確認")).toContainText("元に戻せません");
  await page.getByRole("button", { name: "確認した内容で削除する" }).dblclick();
  await expect(page.getByRole("status")).toContainText("削除が完了しました", { timeout: 30000 });
  expect(confirmations).toBe(2);
  expect(payloads.join("")).not.toContain("review_sha256");
  expect(payloads.join("")).not.toContain(f.scope);
  expect(
    (
      await pool.query(
        "select count(*)::int n from private.test_delete_jobs where scope_id=$1 and state='done'",
        [f.scope],
      )
    ).rows[0].n,
  ).toBe(2);
  expect(
    (
      await pool.query("select count(*)::int n from public.observations where id=any($1::uuid[])", [
        f.ids,
      ])
    ).rows[0].n,
  ).toBe(0);
  await page.reload();
  await expect(page.getByText("削除を依頼した観察：完了")).toHaveCount(2);
  expect(confirmations).toBe(2);
  expect(await page.evaluate(() => localStorage.getItem("pr2-preserved-export"))).toBe("keep");
  expect(
    await page.evaluate(async (installation) => {
      const r = indexedDB.open(`satoyama-field-queue-v2-${installation}`);
      return new Promise<string[]>((resolve) => {
        r.onsuccess = () => {
          const db = r.result;
          const get = db.transaction("original_blobs").objectStore("original_blobs").getAll();
          get.onsuccess = () => {
            void Promise.all(get.result.map((row: { blob: Blob }) => row.blob.text())).then(
              resolve,
            );
            db.close();
          };
        };
      });
    }, installation),
  ).toEqual(["original-bytes", "original-bytes"]);
});
async function settleCleanupCandidates(targets: { tab: Page; target: Locator }[]) {
  // Opening another tab can trigger Auth revalidation in the first tab. Settle
  // both lists before making exactly one fresh read for a held or refused list.
  await Promise.all(
    targets.map(({ tab, target }) => {
      const held = tab.getByText("保留中の観察", { exact: true });
      const unavailable = tab.getByRole("status").filter({ hasText: /^現在一覧を確認できません/ });
      return expect(target.or(held).or(unavailable).first()).toBeVisible();
    }),
  );
  for (const { tab, target } of targets) {
    if (!(await target.count()) || !(await target.isEnabled()))
      await tab.getByRole("button", { name: "一覧・依頼済みの状態を照合する" }).click();
    await expect(target).toBeEnabled();
  }
}

test("different-target tabs retain both request IDs after simultaneous network loss", async ({
  page,
  context,
}) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  const firstTarget = page.getByRole("checkbox", { name: /削除試験の観察1/ });
  await expect(firstTarget).toBeEnabled();
  const other = await context.newPage();
  await other.goto("/my/test-records");
  const targets = [
    { tab: page, target: firstTarget },
    { tab: other, target: other.getByRole("checkbox", { name: /削除試験の観察2/ }) },
  ];
  await settleCleanupCandidates(targets);
  for (const { tab, target } of targets) {
    await target.check();
    await tab.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
    await expect(tab.getByLabel("削除内容の確認")).toBeVisible();
  }
  let mutations = 0;
  await context.route("**/api/test-delete", async (route) => {
    if (route.request().postDataJSON().action === "confirm") {
      mutations++;
      await route.abort("failed");
    } else await route.continue();
  });
  await Promise.all(
    [page, other].map((tab) => tab.getByRole("button", { name: "確認した内容で削除する" }).click()),
  );
  for (const tab of [page, other])
    await expect(tab.getByRole("status")).toContainText("確認が必要");
  const receipts = await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("satoyama.test-delete.requests.v1:"))
      .flatMap((k) => JSON.parse(localStorage.getItem(k)!)),
  );
  expect(receipts).toHaveLength(2);
  expect(receipts.map((r: { observationId: string }) => r.observationId).sort()).toEqual(
    [...f.ids].sort(),
  );
  expect(new Set(receipts.map((r: { requestId: string }) => r.requestId)).size).toBe(2);
  // The concurrent-loss assertion is complete. Cold-start recovery is a
  // separate phase: end the other renderer's visibility/Auth revalidation so
  // its canonical reader cannot contend with the server's NOWAIT identity
  // checks and intentionally turn this reload into an unavailable result.
  await other.close();
  const inspections = receipts.map(({ requestId }: { requestId: string }) =>
    page.waitForResponse((response) => {
      const request = response.request();
      if (!response.url().endsWith("/api/test-delete") || request.method() !== "POST") return false;
      const input = request.postDataJSON();
      return input.action === "inspect" && input.requestId === requestId;
    }),
  );
  await page.reload();
  for (const response of await Promise.all(inspections))
    expect(await response.json()).toEqual({ status: "needs_check" });
  await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toBeEnabled();
  await expect(page.getByRole("checkbox", { name: /削除試験の観察2/ })).toBeEnabled();
  // Neither response confirms an admitted job. The receipts remain private
  // reconciliation hints while the current server list still shows the records.
  await expect(page.getByText("確認が必要", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/削除を依頼した観察/)).toHaveCount(0);
  expect(mutations).toBe(2);
  expect(
    (
      await pool.query("select count(*)::int n from private.test_delete_jobs where scope_id=$1", [
        f.scope,
      ])
    ).rows[0].n,
  ).toBe(0);
});

test("ended/archived self record remains deletable after contributor removal, without general SELECT", async ({
  page,
}) => {
  const f = await seed();
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("set local session_replication_role='replica'");
    await db.query("update public.surveys set ended_at=now(),archived_at=now() where id=$1", [
      f.survey,
    ]);
    await db.query("update public.observations set archived_at=now() where id=any($1::uuid[])", [
      f.ids,
    ]);
    await db.query(
      "delete from public.session_memberships where survey_id=$1 and participant_id=$2",
      [f.survey, f.actors.creator.participant],
    );
    await db.query("commit");
  } finally {
    await db.query("rollback");
    db.release();
  }
  await login(page, f.user.email);
  let authorization = "";
  page.on("request", (r) => {
    if (r.url().endsWith("/api/test-delete"))
      authorization = r.headers().authorization ?? authorization;
  });
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toBeEnabled();
  const ordinary = await page.request.get(
    `${SUPABASE_URL}/rest/v1/observations?select=id&id=eq.${f.ids[0]}`,
    { headers: { apikey: SUPABASE_ANON_KEY, Authorization: authorization } },
  );
  expect(ordinary.status()).toBe(200);
  expect(await ordinary.json()).toEqual([]);
  await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
  await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("削除が完了しました", { timeout: 30000 });
  await page.reload();
  await expect(page.getByText("削除を依頼した観察：完了")).toHaveCount(1);
});

test("load more reaches eligible records behind twenty ineligible records and selects only loaded candidates", async ({
  page,
}) => {
  const f = await seed(),
    db = await pool.connect();
  try {
    await db.query("begin");
    await claims(db, f.user);
    await db.query("set local session_replication_role='replica'");
    for (let n = 0; n < 20; n++) {
      const id = randomUUID();
      await db.query(
        "insert into public.observations(id,survey_id,creator_participant_id,current_vernacular_name,created_at) values($1,$2,$3,$4,now()+interval '1 minute')",
        [id, f.survey, f.actors.creator.participant, `削除不可の試験${n + 1}`],
      );
      await db.query(
        "insert into public.media_assets(owner_id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes) values($1,$2,$3,'image',$4,'image/jpeg',123)",
        [f.user.id, id, randomUUID(), randomUUID()],
      );
    }
    await db.query("commit");
  } finally {
    await db.query("rollback");
    db.release();
  }
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await expect(page.getByText("表示中の記録には削除候補がありません。")).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByText("削除不可の試験20", { exact: true })).toBeHidden();
  await page.getByText("保留中の観察", { exact: true }).click();
  await expect(page.getByText("削除不可の試験20", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "さらに読み込む", exact: true }).click();
  await expect(page.getByRole("checkbox")).toHaveCount(2);
  await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toBeEnabled();
  await page.getByRole("button", { name: "表示中の削除候補をすべて選択" }).click();
  await page.getByRole("button", { name: "選択した2件の削除内容を確認" }).click();
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("削除が完了しました", { timeout: 30000 });
  expect(
    (
      await pool.query(
        "select count(*)::int n from private.test_delete_jobs where scope_id=$1 and state='done'",
        [f.scope],
      )
    ).rows[0].n,
  ).toBe(2);
});

test("older deleted jobs survive local state loss and are recovered with a separate bounded cursor", async ({
  page,
}) => {
  const f = await seed(21);
  await login(page, f.user.email);
  let headers: Record<string, string> = {};
  page.on("request", (r) => {
    if (r.url().endsWith("/api/test-delete")) headers = r.headers();
  });
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await page.getByRole("button", { name: "さらに読み込む", exact: true }).click();
  await expect(page.getByRole("checkbox")).toHaveCount(21);
  const ownerHeaders = Object.fromEntries(
    Object.entries(headers).filter(([key]) =>
      ["authorization", "x-installation-id", "x-auth-context-id"].includes(key),
    ),
  );
  ownerHeaders.origin = new URL(page.url()).origin;
  for (const observationId of f.ids) {
    const preview = await page.request.post("/api/test-delete", {
      headers: ownerHeaders,
      data: { action: "preview", observationId, requestId: randomUUID() },
    });
    const value = await preview.json();
    expect(value.status).toBe("preview");
    const done = await page.request.post("/api/test-delete", {
      headers: ownerHeaders,
      data: { action: "confirm", token: value.token },
    });
    expect(await done.json()).toEqual({ status: "done" });
  }
  let mutations = 0;
  await page.route("**/api/test-delete", async (route) => {
    if (route.request().postDataJSON().action === "confirm") mutations++;
    await route.continue();
  });
  await page.reload();
  await expect(page.getByRole("list", { name: "削除依頼の履歴" })).toBeHidden();
  await page.getByText("削除履歴", { exact: true }).click();
  await expect(page.getByText("削除を依頼した観察：完了")).toHaveCount(20);
  await page.getByRole("button", { name: "以前の削除依頼をさらに読み込む" }).click();
  await expect(page.getByText("削除を依頼した観察：完了")).toHaveCount(21);
  expect(mutations).toBe(0);
});

test("lost HTTP result is never resent; reload uses only limited inspect", async ({ page }) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
  await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
  let confirmations = 0;
  await page.route("**/api/test-delete", async (route) => {
    if (route.request().postDataJSON().action === "confirm") {
      confirmations++;
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("確認が必要", { timeout: 30000 });
  expect(
    (
      await pool.query(
        "select count(*)::int n from private.test_delete_jobs where scope_id=$1 and state='done'",
        [f.scope],
      )
    ).rows[0].n,
  ).toBe(1);
  // Simulate losing the minimal local request registry. Recovery must still be
  // a current-identity read of the server index, never another mutation.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("satoyama.test-delete.requests.v1:")) localStorage.removeItem(key);
  });
  await page.reload();
  await expect(page.getByText("削除を依頼した観察：完了")).toHaveCount(1);
  expect(confirmations).toBe(1);
});
test("changed review requires re-confirmation and creates no job", async ({ page }) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
  await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
  await expect(page.getByLabel("削除内容の確認")).toBeVisible();
  await pool.query("update private.test_delete_scopes set review_sha256=$1 where id=$2", [
    "cd".repeat(32),
    f.scope,
  ]);
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("再確認してください", { timeout: 30000 });
  expect(
    (
      await pool.query("select count(*)::int n from private.test_delete_jobs where scope_id=$1", [
        f.scope,
      ])
    ).rows[0].n,
  ).toBe(0);
});

test("a second target changing during the batch leaves the first independent job complete", async ({
  page,
}) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await page.getByRole("button", { name: "表示中の削除候補をすべて選択" }).click();
  await page.getByRole("button", { name: "選択した2件の削除内容を確認" }).click();
  let confirmations = 0;
  await page.route("**/api/test-delete", async (route) => {
    if (route.request().postDataJSON().action === "confirm" && ++confirmations === 2) {
      const db = await pool.connect();
      try {
        await db.query("begin");
        await db.query("set local session_replication_role='replica'");
        await db.query(
          "update public.observations set notes='synthetic concurrent owner edit' where id=any($1::uuid[])",
          [f.ids],
        );
        await db.query("commit");
      } finally {
        await db.query("rollback");
        db.release();
      }
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("一部完了しました", { timeout: 30000 });
  expect(
    (
      await pool.query(
        "select count(*)::int n from private.test_delete_jobs where scope_id=$1 and state='done'",
        [f.scope],
      )
    ).rows[0].n,
  ).toBe(1);
  expect(
    (
      await pool.query("select count(*)::int n from public.observations where id=any($1::uuid[])", [
        f.ids,
      ])
    ).rows[0].n,
  ).toBe(1);
});

test("parallel tabs keep one receipt and submit one single-target job", async ({
  page,
  context,
}) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  // Settle initial lists before exercising concurrent confirmation: list and
  // preview share NOWAIT validation locks on the same observation.
  await expect(page.getByRole("checkbox", { name: /削除試験の観察1/ })).toBeEnabled();
  const other = await context.newPage();
  await other.goto("/my/test-records");
  const targets = [page, other].map((tab) => ({
    tab,
    target: tab.getByRole("checkbox", { name: /削除試験の観察1/ }),
  }));
  await settleCleanupCandidates(targets);
  for (const { tab, target } of targets) {
    await target.check();
    await tab.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
    await expect(tab.getByLabel("削除内容の確認")).toBeVisible();
  }
  let mutations = 0;
  for (const tab of [page, other])
    tab.on("request", (r) => {
      if (r.url().endsWith("/api/test-delete") && r.postDataJSON()?.action === "confirm")
        mutations++;
    });
  await Promise.all(
    [page, other].map((tab) => tab.getByRole("button", { name: "確認した内容で削除する" }).click()),
  );
  for (const tab of [page, other])
    await expect(tab.getByRole("status")).toContainText("削除が完了しました", { timeout: 30000 });
  expect(mutations).toBe(1);
  expect(
    (
      await pool.query("select count(*)::int n from private.test_delete_jobs where scope_id=$1", [
        f.scope,
      ])
    ).rows[0].n,
  ).toBe(1);
});

test("Account switch hides earlier names and jobs; another valid Account cannot inspect them", async ({
  page,
}) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
  await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("削除が完了しました", { timeout: 30000 });
  const job = (
    await pool.query(
      "select request_id,observation_id from private.test_delete_jobs where scope_id=$1",
      [f.scope],
    )
  ).rows[0];
  await page.goto("/");
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await page.waitForURL(/\/login/);
  const other = await createUser("delete-ui-other");
  await login(page, other.email);
  let headers: Record<string, string> = {};
  page.on("request", (r) => {
    if (r.url().endsWith("/api/test-delete")) headers = r.headers();
  });
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await expect(page.getByRole("status")).toContainText("表示できる本人の記録はありません");
  await expect(page.getByText(/削除試験の観察/)).toHaveCount(0);
  await expect(page.getByText(/削除を依頼した観察/)).toHaveCount(0);
  const input = { action: "inspect", observationId: job.observation_id, requestId: job.request_id };
  // Reuse only the verified browser credential/context, never the original
  // list request's Content-Length or transport headers for a different body.
  const ownerHeaders = Object.fromEntries(
    Object.entries(headers).filter(([key]) =>
      ["authorization", "x-installation-id", "x-auth-context-id"].includes(key),
    ),
  );
  ownerHeaders.origin = new URL(page.url()).origin;
  const self = await page.request.post("/api/test-delete", {
    headers: ownerHeaders,
    data: { action: "list" },
  });
  expect((await self.json()).status).toBe("listed");
  const result = await page.request.post("/api/test-delete", {
    headers: ownerHeaders,
    data: input,
  });
  const absent = await page.request.post("/api/test-delete", {
    headers: ownerHeaders,
    data: { ...input, requestId: randomUUID() },
  });
  expect(result.status()).toBe(absent.status());
  expect(await result.json()).toEqual(await absent.json());
  expect(await result.json()).toEqual({ status: "needs_check" });
});

test("revoked Auth cannot refresh job details and clears the previously displayed private list", async ({
  page,
}) => {
  const f = await seed();
  await login(page, f.user.email);
  await page.getByRole("link", { name: "観察記録の整理" }).click();
  await page.getByRole("checkbox", { name: /削除試験の観察1/ }).check();
  await page.getByRole("button", { name: "選択した1件の削除内容を確認" }).click();
  await page.getByRole("button", { name: "確認した内容で削除する" }).click();
  await expect(page.getByRole("status")).toContainText("削除が完了しました", { timeout: 30000 });
  await pool.query("delete from auth.sessions where user_id=$1", [f.user.id]);
  await page.getByRole("button", { name: "一覧・依頼済みの状態を照合する" }).click();
  await expect(page.getByText(/削除試験の観察/)).toHaveCount(0);
  await expect(page.getByText(/削除を依頼した観察/)).toHaveCount(0);
  expect(
    (
      await pool.query(
        "select count(*)::int n from private.test_delete_jobs where scope_id=$1 and state='done'",
        [f.scope],
      )
    ).rows[0].n,
  ).toBe(1);
});
