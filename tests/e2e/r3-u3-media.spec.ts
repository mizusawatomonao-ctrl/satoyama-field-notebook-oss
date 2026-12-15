import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { expect, test as baseTest, type Page } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";
import type { Intent, Receipt, Reservation } from "../../src/lib/media/native-v2/contract";

// Browser contract fixtures deliberately replace only U2/Storage/M4 responses.
// Real Auth, canonical installation binding, official parent and routing are used.
// Real bytes/server receipt/RLS are tested separately by the Stack suites.
const users: TestUser[] = [];
const test = baseTest.extend<{ nativeURL: string; deliveryEnabled: boolean }, { u3Database: void }>(
  {
    // A unique worker fixture keeps this file's pool lifetime isolated from the
    // other E2E files (Playwright may otherwise reuse a worker after afterAll).
    u3Database: [
      async ({}, runTests) => {
        try {
          await runTests();
        } finally {
          await closeDb();
        }
      },
      { scope: "worker", auto: true },
    ],
    deliveryEnabled: [true, { option: true }],
    nativeURL: [
      async ({ deliveryEnabled }, runTests) => {
        expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
        expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
        const socket = createServer();
        await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
        const port = (socket.address() as { port: number }).port;
        await new Promise<void>((resolve) => socket.close(() => resolve()));
        const require = createRequire(`${process.cwd()}/package.json`);
        const child = spawn(
          process.execPath,
          [require.resolve("next/dist/bin/next"), "start", "-p", String(port), "-H", "127.0.0.1"],
          {
            cwd: process.cwd(),
            windowsHide: true,
            env: {
              ...process.env,
              NATIVE_MEDIA_UPLOAD_ENABLED: "true",
              MEDIA_DELIVERY_ENABLED: String(deliveryEnabled),
              // Boundary responses are fixtures; never inherit a real dedicated
              // database/storage credential into this UI-only test server.
              NATIVE_MEDIA_UPLOAD_DATABASE_URL: "",
              NATIVE_MEDIA_UPLOAD_DATABASE_CA: "",
              NATIVE_MEDIA_UPLOAD_STORAGE_KEY: "",
              MEDIA_DELIVERY_DATABASE_URL: "",
              MEDIA_DELIVERY_DATABASE_CA: "",
              MEDIA_DELIVERY_STORAGE_KEY: "",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let output = "";
        child.stdout.on("data", (chunk) => {
          output = (output + chunk).slice(-4000);
        });
        child.stderr.on("data", (chunk) => {
          output = (output + chunk).slice(-4000);
        });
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
              { timeout: 30_000 },
            )
            .toBe(200);
          await runTests(url);
        } finally {
          child.kill();
        }
      },
      { scope: "test" },
    ],
    baseURL: async ({ nativeURL }, runWithURL) => runWithURL(nativeURL),
  },
);
// These boundary fixtures must see GET requests. A real service worker's
// NetworkOnly fetch otherwise bypasses page.route and reaches the OFF API.
// The existing PWA/offline suites continue using their normal worker settings.
test.use({ serviceWorkers: "block" });
test.afterAll(async () => {
  await deleteTestUsers(users);
});

async function setup() {
  const user = await createUser("u3-creator");
  users.push(user);
  const participant = (
    await admin.query("select id from public.participants where legacy_profile_id=$1", [user.id])
  ).rows[0].id;
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'U3 fixture')",
    [participant],
  );
  const rpc = async (sql: string, values: unknown[] = []) =>
    (await queryAs<{ id: string }>(user, sql, values)).rows[0].id;
  const program = await rpc("select public.create_program('U3 program','U3 fixture') id");
  await queryAs(user, "select public.grant_program_leader($1,$2,null,'U3 fixture')", [
    program,
    participant,
  ]);
  const site = await rpc("select public.create_site_v2('U3 field') id");
  const survey = await rpc(
    "select public.create_official_survey($1,$2,null,null,'Asia/Tokyo',null,null,null,$3) id",
    [program, site, randomUUID()],
  );
  const observation = await rpc(
    "insert into public.observations(survey_id,current_vernacular_name,client_sync_id) values($1,'U3 観察',$2) returning id",
    [survey, randomUUID()],
  );
  return { user, survey, observation };
}
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOZ8AAAAASUVORK5CYII=",
  "base64",
);

async function freezeInstallation(page: Page) {
  await page.evaluate(() => {
    const installationId = localStorage.getItem("satoyama.installation-id.v1");
    if (!installationId) throw new Error("missing canonical installation");
    // A compatibility freeze is fail closed; it cannot grant or restore access.
    const channel = new BroadcastChannel(`satoyama-installation-${installationId}`);
    channel.postMessage({ type: "freeze", installationId, generation: 1 });
    channel.close();
  });
  await expect(page.getByText("本人認証の確認・切替中は操作できません。")).toBeVisible();
}

async function responses(
  page: Page,
  observation: string,
  original = png,
  mime = "image/png",
  loseFinalize = false,
) {
  let reservation: Reservation;
  let receipt: Receipt | undefined;
  const protectedObject = randomUUID();
  const protectedKey = randomUUID();
  const wireReceipt = () => ({
    ...receipt!,
    protected_object_id: protectedObject,
    protected_key_id: protectedKey,
  });
  let uploaded = false;
  let lost = false;
  const calls: Record<string, unknown>[] = [];
  let uploadCount = 0;
  let deliveryCount = 0;
  await page.route("**/api/media/observation-list?detail=1", (route) =>
    route.fulfill({ status: 501 }),
  );
  await page.route("**/rest/v1/rpc/get_observation_media_creator_safe", (route) =>
    route.fulfill({
      json: receipt
        ? [
            {
              media_asset_id: receipt.media_asset_id,
              observation_id: observation,
              media_type: mime.startsWith("video") ? "video" : "image",
              media_role: "original",
              display_order: 0,
            },
          ]
        : [],
    }),
  );
  await page.route("**/api/media/native-v2", async (route) => {
    const input = route.request().postDataJSON() as Intent & { action: string };
    calls.push(input as unknown as Record<string, unknown>);
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    expect(route.request().headers()["x-installation-id"]).toBeTruthy();
    expect(route.request().headers()["x-auth-context-id"]).toBeTruthy();
    if (input.action === "reserve") {
      reservation ??= {
        id: randomUUID(),
        operation_id: input.operationId,
        observation_id: observation,
        storage_bucket: "v2-media",
        storage_path: `fixture/native-v2/${randomUUID()}`,
        expected_size_bytes: input.size,
        expected_mime_type: input.mime,
        expected_sha256: input.sha256,
        expires_at: "2099-01-01T00:00:00Z",
        state: "reserved",
      };
      return route.fulfill({ json: { status: "reserved", reservation } });
    }
    if (input.action === "finalize" && loseFinalize && !lost) {
      lost = true;
      return route.fulfill({ status: 503, json: { status: "uncertain" } });
    }
    if (input.action === "finalize") {
      receipt ??= {
        id: randomUUID(),
        reservation_id: reservation.id,
        operation_id: reservation.operation_id,
        media_asset_id: randomUUID(),
        verified_size_bytes: reservation.expected_size_bytes,
        verified_mime_type: reservation.expected_mime_type,
        verified_sha256: reservation.expected_sha256,
        finalized_at: new Date().toISOString(),
      };
      return route.fulfill({ json: { status: "finalized", receipt: wireReceipt() } });
    }
    return route.fulfill({
      json: receipt
        ? { status: "finalized", receipt: wireReceipt() }
        : { status: uploaded ? "matched" : "missing", reservation },
    });
  });
  await page.route("**/storage/v1/object/v2-media/**", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-upsert"]).toBe("false");
    uploadCount++;
    uploaded = true;
    await route.fulfill({
      json: { Id: randomUUID(), Key: `v2-media/${reservation.storage_path}` },
    });
  });
  await page.route(/\/api\/media\/[0-9a-f-]+\/delivery\?class=original$/, async (route) => {
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    expect(route.request().headers()["x-auth-context-id"]).toBeTruthy();
    deliveryCount++;
    await route.fulfill({ status: 200, contentType: mime, body: original });
  });
  return { calls, uploads: () => uploadCount, deliveries: () => deliveryCount };
}

test("v2 detail: selection → receipt → authenticated photo; no eager original fetch; Blob cleanup", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.user.email);
  const mocked = await responses(page, f.observation);
  await page.goto(`/surveys/${f.survey}`);
  await expect(page.getByRole("button", { name: "端末から選ぶ", exact: true })).toBeVisible();
  await page.getByRole("link", { name: /U3 観察/ }).click();
  await expect(page.getByTestId("native-observation-media")).toBeVisible();
  await expect(page.getByTestId("media-import-panel")).toHaveCount(0);
  await page
    .getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)
    .setInputFiles({ name: "original.png", mimeType: "image/png", buffer: png });
  await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
  await page.getByRole("button", { name: "原本を登録", exact: true }).click();
  await expect(page.getByTestId("native-media-status")).toHaveText("正式保存済み");
  await expect(page.getByTestId("native-media-receipt")).toContainText("検証済み容量");
  expect(mocked.uploads()).toBe(1);
  expect(mocked.deliveries()).toBe(0);
  await page.getByRole("button", { name: "原本を表示", exact: true }).click();
  const image = page.getByAltText("本人が登録した原本");
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBe(1);
  const url = await image.getAttribute("src");
  await page.screenshot({ path: test.info().outputPath("native-media-saved.png"), fullPage: true });
  await page.getByRole("button", { name: "表示を閉じる" }).click();
  expect(
    await page.evaluate(async (value) => {
      try {
        await fetch(value!);
        return true;
      } catch {
        return false;
      }
    }, url),
  ).toBe(false);
  await page.getByRole("button", { name: "原本を表示", exact: true }).click();
  await expect(image).toHaveAttribute("src", /^blob:/);
  const beforeFreeze = await image.getAttribute("src");
  await freezeInstallation(page);
  await expect(image).toHaveCount(0);
  await expect(page.getByTestId("native-media-receipt")).toHaveCount(0);
  expect(
    await page.evaluate(async (value) => {
      try {
        await fetch(value!);
        return true;
      } catch {
        return false;
      }
    }, beforeFreeze),
  ).toBe(false);
  await page.getByRole("link", { name: "調査に戻る" }).click();
  await expect(page).toHaveURL(`/surveys/${f.survey}`);
});

test("duplicate taps and a delayed receipt cannot cross an installation freeze", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.user.email);
  const mocked = await responses(page, f.observation);
  let release!: () => void;
  let finalizing = false;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/media/native-v2", async (route) => {
    if (route.request().postDataJSON().action === "finalize") {
      finalizing = true;
      await delayed;
    }
    await route.fallback();
  });
  try {
    await page.goto(`/observations/${f.observation}/edit`);
    await page
      .getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)
      .setInputFiles({ name: "original.png", mimeType: "image/png", buffer: png });
    await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
    await page.getByRole("button", { name: "原本を登録", exact: true }).evaluate((button) => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await expect.poll(() => finalizing).toBe(true);
    await expect(page.getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)).toBeDisabled();
    expect(mocked.uploads()).toBe(1);
    expect(mocked.calls.filter((call) => call.action === "reserve")).toHaveLength(1);
    await freezeInstallation(page);
    release();
    await expect(page.getByTestId("native-media-receipt")).toHaveCount(0);
    await expect(page.getByTestId("native-media-status")).toHaveCount(0);
  } finally {
    release();
  }
});

test("503 recovery preserves operation across reload and never sends another original", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.user.email);
  const mocked = await responses(page, f.observation, png, "image/png", true);
  await page.goto(`/observations/${f.observation}/edit`);
  await page
    .getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)
    .setInputFiles({ name: "original.png", mimeType: "image/png", buffer: png });
  await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
  await page.getByRole("button", { name: "原本を登録", exact: true }).click();
  await expect(page.getByTestId("native-media-status")).toHaveText("結果不明・再照合可能");
  await expect(page.getByTestId("native-media-receipt")).toHaveCount(0);
  page.on("dialog", (dialog) => dialog.accept());
  await page.reload();
  await expect(page.getByTestId("native-media-status")).toHaveText("結果不明・再照合可能");
  await page.getByRole("button", { name: "同じ操作を再照合・再試行" }).click();
  await expect(page.getByTestId("native-media-status")).toHaveText("正式保存済み");
  expect(mocked.uploads()).toBe(1);
  expect(mocked.calls.filter((call) => call.action === "reserve")).toHaveLength(1);
  expect(
    new Set(
      mocked.calls.filter((call) => call.action !== "reserve").map((call) => call.reservationId),
    ).size,
  ).toBe(1);
});

test("same-binding provider revalidation retains selected File while all media controls are hidden", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.user.email);
  const mocked = await responses(page, f.observation);
  await page.goto(`/observations/${f.observation}/edit`);
  await page
    .getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)
    .setInputFiles({ name: "retained.png", mimeType: "image/png", buffer: png });
  await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
  let release!: () => void;
  let revalidating = false;
  let hold = true;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/rest/v1/rpc/ensure_device_installation_context", async (route) => {
    if (hold) {
      hold = false;
      revalidating = true;
      await pending;
    }
    await route.continue();
  });
  try {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => revalidating).toBe(true);
    await expect(page.getByText("本人認証の確認・切替中は操作できません。")).toBeVisible();
    await expect(page.getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)).toHaveCount(0);
    release();
    await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
    await expect(page.getByText("retained.png", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "原本を登録", exact: true }).click();
    await expect(page.getByTestId("native-media-status")).toHaveText("正式保存済み");
    expect(mocked.uploads()).toBe(1);
  } finally {
    release();
  }
});

test("unsupported/empty files rejected; feature OFF has no upload or delivery controls", async ({
  page,
  nativeURL,
}) => {
  const f = await setup();
  await login(page, f.user.email);
  const mocked = await responses(page, f.observation);
  await page.goto(`/observations/${f.observation}/edit`);
  for (const item of [
    { name: "x.txt", mimeType: "text/plain", buffer: Buffer.from("x") },
    { name: "empty.png", mimeType: "image/png", buffer: Buffer.alloc(0) },
  ]) {
    await page.getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/).setInputFiles(item);
    await expect(page.getByTestId("native-media-status")).toHaveText("拒否・利用不可");
    await expect(page.getByRole("button", { name: "原本を登録", exact: true })).toBeDisabled();
  }
  expect(mocked.calls).toHaveLength(0);
  const disabledURL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";
  expect(disabledURL).not.toBe(nativeURL);
  await page.goto(`${disabledURL}/observations/${f.observation}/edit`);
  await expect(
    page.getByText("現在、写真・動画の登録と原本の閲覧は利用できません。"),
  ).toBeVisible();
  await expect(page.getByTestId("native-observation-media")).toHaveCount(0);
  expect(mocked.deliveries()).toBe(0);
});

test("video is fetched on demand and playable through its authenticated Blob URL", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.user.email);
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 16;
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const done = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.start();
    canvas.getContext("2d")!.fillRect(0, 0, 16, 16);
    await new Promise((resolve) => setTimeout(resolve, 250));
    recorder.stop();
    await done;
    stream.getTracks().forEach((track) => track.stop());
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
  const original = Buffer.from(bytes);
  const mocked = await responses(page, f.observation, original, "video/webm");
  await page.goto(`/observations/${f.observation}/edit`);
  await page
    .getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)
    .setInputFiles({ name: "original.webm", mimeType: "video/webm", buffer: original });
  await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
  await page.getByRole("button", { name: "原本を登録", exact: true }).click();
  await expect(page.getByTestId("native-media-status")).toHaveText("正式保存済み");
  expect(mocked.deliveries()).toBe(0);
  await page.getByRole("button", { name: "原本を再生" }).click();
  await expect(page.locator("video")).toHaveAttribute("src", /^blob:/);
  await expect
    .poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.readyState))
    .toBeGreaterThanOrEqual(2);
  expect(
    await page.locator("video").evaluate(async (video: HTMLVideoElement) => {
      video.loop = true;
      await video.play();
      return !video.paused;
    }),
  ).toBe(true);
});

test.describe("upload enabled with M4 OFF", () => {
  test.use({ deliveryEnabled: false });
  test("shows receipt separately from unavailable viewing and sends no original GET", async ({
    page,
  }) => {
    const f = await setup();
    await login(page, f.user.email);
    const mocked = await responses(page, f.observation);
    await page.goto(`/observations/${f.observation}/edit`);
    await page
      .getByLabel(/^(端末から選ぶ|同じ原本を再選択)$/)
      .setInputFiles({ name: "original.png", mimeType: "image/png", buffer: png });
    await expect(page.getByTestId("native-media-status")).toHaveText("選択済み");
    await page.getByRole("button", { name: "原本を登録", exact: true }).click();
    await expect(page.getByTestId("native-media-status")).toHaveText("正式保存済み");
    await expect(
      page.getByText("原本の閲覧・再生は現在利用できません。正式保存の結果とは別の状態です。"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "原本を表示", exact: true })).toHaveCount(0);
    expect(mocked.deliveries()).toBe(0);
  });
});
