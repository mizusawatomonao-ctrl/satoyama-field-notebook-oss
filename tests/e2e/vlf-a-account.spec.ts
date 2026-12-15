import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test as baseTest, expect } from "@playwright/test";
import { admin, closeDb, queryAs, deleteTestUsers } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";
import type { ObservationDraft, DraftOriginalLink } from "../../src/lib/local-drafts/types";
import type { CapturedSync } from "../../src/lib/local-drafts/split-sync-types";
import type { LocalOriginal } from "../../src/lib/original-vault/types";

// Existing CI disposable stack only. No new Supabase privilege or server path.
const test = baseTest.extend<
  { captureEnabled: boolean; captureURL: string },
  { vlfDatabase: void }
>({
  vlfDatabase: [
    async ({}, run) => {
      try {
        await run();
      } finally {
        await closeDb();
      }
    },
    { scope: "worker", auto: true },
  ],
  captureEnabled: [false, { option: true }],
  captureURL: async ({ captureEnabled }, run) => {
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
        windowsHide: true,
        env: {
          ...process.env,
          V2_VAULT_FIRST_CAPTURE_ENABLED: String(captureEnabled),
          NEXT_PUBLIC_V2_VAULT_FIRST_CAPTURE_ENABLED: "true",
          NATIVE_MEDIA_UPLOAD_ENABLED: "true",
          MEDIA_DELIVERY_ENABLED: "false",
          PHOTO_CUSTODY_TRIAL_ENABLED: "false",
          NATIVE_MEDIA_UPLOAD_DATABASE_URL: "",
          NATIVE_MEDIA_UPLOAD_DATABASE_CA: "",
          NATIVE_MEDIA_UPLOAD_STORAGE_KEY: "",
          MEDIA_DELIVERY_DATABASE_URL: "",
          MEDIA_DELIVERY_DATABASE_CA: "",
          MEDIA_DELIVERY_STORAGE_KEY: "",
        },
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    const url = `http://127.0.0.1:${port}`;
    try {
      await expect
        .poll(
          async () => {
            if (child.exitCode !== null) throw new Error("isolated server exited");
            return fetch(`${url}/login`)
              .then((r) => r.status)
              .catch(() => 0);
          },
          { timeout: 30_000 },
        )
        .toBe(200);
      await run(url);
    } finally {
      child.kill();
    }
  },
  baseURL: async ({ captureURL }, run) => run(captureURL),
});
test.use({ serviceWorkers: "block" });

async function setup() {
  const user = await createUser("vlf-a-account");
  const participant = (
    await admin.query("select id from public.participants where legacy_profile_id=$1", [user.id])
  ).rows[0].id;
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'VLF-A fixture')",
    [participant],
  );
  const rpc = async (sql: string, values: unknown[] = []) =>
    (await queryAs<{ id: string }>(user, sql, values)).rows[0].id;
  const program = await rpc("select public.create_program('VLF-A program','VLF-A fixture') id");
  await queryAs(user, "select public.grant_program_leader($1,$2,null,'VLF-A fixture')", [
    program,
    participant,
  ]);
  const site = await rpc("select public.create_site_v2('VLF-A field') id");
  const survey = await rpc(
    "select public.create_official_survey($1,$2,null,null,'Asia/Tokyo',null,null,null,$3) id",
    [program, site, randomUUID()],
  );
  return { user, survey };
}

test("OFF real Account route keeps current R3 despite query/cookie/localStorage overrides", async ({
  page,
}) => {
  const f = await setup();
  try {
    await login(page, f.user.email);
    await page.evaluate(() => {
      localStorage.setItem("V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
      document.cookie = "V2_VAULT_FIRST_CAPTURE_ENABLED=true; path=/";
    });
    await page.goto(`/surveys/${f.survey}?V2_VAULT_FIRST_CAPTURE_ENABLED=true`);
    await expect(page.getByTestId("vault-first-workspace")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "写真を撮る", exact: true })).toBeVisible();
  } finally {
    await deleteTestUsers([f.user]);
  }
});

test.describe("ON, R3 enabled, same OFF-built Production artifact", () => {
  test.use({ captureEnabled: true });
  test("verified open Session continues JPEG/MP4 and two observations offline, then current-authorized same-ID body sync without Media", async ({
    page,
    context,
  }) => {
    const f = await setup();
    const offlinePosts: string[] = [],
      mediaRequests: string[] = [];
    let disconnected = false;
    try {
      await login(page, f.user.email);
      await page.locator(`a[href="/surveys/${f.survey}"]`).click();
      await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
      const originals = await page.evaluate(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 32;
        canvas.getContext("2d")!.fillRect(0, 0, 32, 32);
        const jpeg = await new Promise<Blob>((resolve) =>
          canvas.toBlob((b) => resolve(b!), "image/jpeg"),
        );
        const mimeType = ["video/mp4;codecs=vp9", "video/mp4"].find((m) =>
          MediaRecorder.isTypeSupported(m),
        );
        if (!mimeType) throw new Error("MP4 recording unavailable");
        const stream = canvas.captureStream(10),
          recorder = new MediaRecorder(stream, { mimeType });
        const chunks: Blob[] = [];
        const stopped = new Promise<void>((resolve) => {
          recorder.ondataavailable = (e) => chunks.push(e.data);
          recorder.onstop = () => resolve();
        });
        recorder.start();
        await new Promise<void>((resolve) => {
          let frame = 0;
          const timer = setInterval(() => {
            const ctx = canvas.getContext("2d")!;
            ctx.fillStyle = frame % 2 ? "red" : "blue";
            ctx.fillRect(0, 0, 32, 32);
            if (++frame === 12) {
              clearInterval(timer);
              resolve();
            }
          }, 60);
        });
        recorder.stop();
        await stopped;
        stream.getTracks().forEach((track) => track.stop());
        return [
          Array.from(new Uint8Array(await jpeg.arrayBuffer())),
          Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer())),
        ];
      });
      page.on("request", (request) => {
        if (disconnected && request.method() === "POST") offlinePosts.push(request.url());
        if (/\/api\/media\/|\/storage\/v1\//.test(request.url())) mediaRequests.push(request.url());
      });
      await context.setOffline(true);
      disconnected = true;
      // Android returns to this still-open document after toggling airplane mode.
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByTestId("vault-first-workspace")).toContainText(
        "端末への記録を続けられます",
      );
      for (const [index, label, name, mimeType] of [
        [0, "写真を撮る", "offline.jpg", "image/jpeg"],
        [1, "動画を撮る", "offline.mp4", "video/mp4"],
      ] as const) {
        await expect(page.getByLabel(label, { exact: true })).toBeEnabled();
        await page
          .getByLabel(label, { exact: true })
          .setInputFiles({ name, mimeType, buffer: Buffer.from(originals[index]) });
        await expect(page.getByTestId("capture-entries").locator("li")).toHaveCount(index + 1);
        await expect(page.getByTestId("capture-entries").locator("li").last()).toContainText(
          "関連付け済み",
        );
        if (index === 0) {
          await page
            .getByTestId("capture-entries")
            .getByTestId("vault-media-preview")
            .scrollIntoViewIfNeeded();
          await expect(
            page.getByTestId("capture-entries").getByAltText("写真の縮小表示"),
          ).toBeVisible();
        } else {
          await expect(
            page.getByTestId("capture-entries").getByRole("img", { name: "動画", exact: true }),
          ).toBeVisible();
        }
      }
      await page.getByTestId("save-observation").click();
      await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
      await page.locator("form details summary").click();
      await page.locator('[name="notes"]').fill("second offline memo");
      await page.getByTestId("save-observation").click();
      await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
      const snapshot = () =>
        page.evaluate(async () => {
          const entry = (await indexedDB.databases()).find((e) =>
            e.name?.startsWith("satoyama-field-queue-v2-"),
          )!;
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(entry.name!);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          const rows = <T>(store: string) =>
            new Promise<T[]>((resolve, reject) => {
              const request = db.transaction(store).objectStore(store).getAll();
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
          try {
            const drafts = await rows<ObservationDraft>("observation_drafts");
            const links = await rows<DraftOriginalLink>("draft_original_links");
            const receipts = await rows<LocalOriginal>("local_originals");
            const sync = await rows<CapturedSync>("captured_sync");
            const blobs = await rows<{ id: string; blob: Blob }>("original_blobs");
            const binaries = await Promise.all(
              blobs.map(async (b) => ({
                id: b.id,
                mime: b.blob.type,
                bytes: Array.from(new Uint8Array(await b.blob.arrayBuffer())),
              })),
            );
            return { drafts, links, receipts, sync, binaries };
          } finally {
            db.close();
          }
        });
      const before = await snapshot();
      expect(before.drafts).toHaveLength(2);
      expect(before.drafts.every((d) => d.state === "local_saved" && !!d.v2_capture?.commit)).toBe(
        true,
      );
      expect(new Set(before.drafts.map((d) => d.v2_capture!.observation_local_id)).size).toBe(2);
      expect(before.links).toHaveLength(2);
      expect(new Set(before.links.map((l) => l.draft_id)).size).toBe(1);
      expect(before.receipts.every((r) => r.verification_state === "verified")).toBe(true);
      expect(before.binaries.find((b) => b.mime === "image/jpeg")!.bytes).toEqual(originals[0]);
      expect(before.binaries.find((b) => b.mime === "video/mp4")!.bytes).toEqual(originals[1]);
      expect(offlinePosts).toEqual([]);
      expect(
        (
          await admin.query("select count(*)::int n from public.observations where survey_id=$1", [
            f.survey,
          ])
        ).rows[0].n,
      ).toBe(0);
      disconnected = false;
      await context.setOffline(false);
      await expect(page.getByTestId("split-sync-panel")).toHaveCount(2);
      for (const panel of await page.getByTestId("split-sync-panel").all())
        await expect(panel).toContainText("本文同期済み");
      const after = await snapshot();
      const server = (
        await admin.query("select id,client_sync_id from public.observations where survey_id=$1", [
          f.survey,
        ])
      ).rows;
      expect(server).toHaveLength(2);
      expect(
        after.sync.every(
          (s) =>
            s.body_state === "synced" &&
            server.some(
              (r) =>
                r.id === s.observation_server_id && r.client_sync_id === s.observation_local_id,
            ),
        ),
      ).toBe(true);
      expect(
        after.sync.flatMap((s) => s.media).every((m) => m.state === "unsent" && !m.intent),
      ).toBe(true);
      expect(after.drafts.map((d) => d.v2_capture!.observation_local_id).sort()).toEqual(
        before.drafts.map((d) => d.v2_capture!.observation_local_id).sort(),
      );
      expect(mediaRequests).toEqual([]);
      expect(after.binaries).toEqual(before.binaries);
    } finally {
      await context.setOffline(false);
      await deleteTestUsers([f.user]);
    }
  });
  test("real Account Home → official Session → local photo → body-only auto sync → next memo → reload/export; no Media dispatch", async ({
    page,
  }) => {
    const f = await setup();
    try {
      await login(page, f.user.email);
      await page.locator(`a[href="/surveys/${f.survey}"]`).click();
      await expect(page.getByTestId("vault-first-workspace")).toBeVisible();
      const mediaRequests: string[] = [];
      await page.route("**/api/media/**", async (route) => {
        mediaRequests.push(route.request().method());
        await route.abort();
      });
      await page.route("**/storage/v1/**", async (route) => {
        mediaRequests.push(route.request().method());
        await route.abort();
      });
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1sAAAAASUVORK5CYII=",
        "base64",
      );
      await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
      await page
        .getByLabel("写真を撮る", { exact: true })
        .setInputFiles({ name: "account-original.png", mimeType: "image/png", buffer: bytes });
      await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
      await page.getByTestId("save-observation").click();
      await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
      await page.locator("form details summary").click();
      await page.locator('[name="notes"]').fill("account local memo");
      await page.getByTestId("save-observation").click();
      await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
      await expect(page.getByTestId("split-sync-panel")).toHaveCount(2);
      await expect(page.getByTestId("split-sync-panel").first()).toContainText("本文同期済み");
      await expect(page.getByTestId("split-sync-panel").last()).toContainText("本文同期済み");
      await page.reload();
      await page.getByText("この端末の保存済み記録・中断した記録", { exact: true }).click();
      await expect(page.getByTestId("vault-first-workspace")).toContainText("account local memo");
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "原本を書き出す", exact: true }).click();
      expect(await readFile((await (await download).path())!)).toEqual(bytes);
      expect(mediaRequests).toEqual([]);
      expect(
        (
          await admin.query("select count(*)::int n from public.observations where survey_id=$1", [
            f.survey,
          ])
        ).rows[0].n,
      ).toBe(2);
    } finally {
      await deleteTestUsers([f.user]);
    }
  });
});
// Real Server Action: receipt commits, response is lost, then Session closes.
// Ordinary creator SELECT may acknowledge the old body; no new write/Media right.
test.describe("AUD-01 actual Account receipt reconciliation", () => {
  test.use({ captureEnabled: true });
  test("lost accepted response + closed Session converges through read-only receipt, with zero Media dispatch", async ({
    page,
  }) => {
    const f = await setup();
    const mediaRequests: string[] = [];
    let lost = false,
      acceptedId: string | null = null;
    try {
      await login(page, f.user.email);
      await page.goto(`/surveys/${f.survey}`);
      await page.route("**/api/media/**", async (route) => {
        mediaRequests.push(route.request().method());
        await route.abort();
      });
      await page.route("**/storage/v1/**", async (route) => {
        mediaRequests.push(route.request().method());
        await route.abort();
      });
      await page.route(`**/surveys/${f.survey}`, async (route) => {
        if (route.request().method() !== "POST" || !route.request().headers()["next-action"]) {
          await route.continue();
          return;
        }
        const response = await route.fetch();
        const text = await response.text();
        const match = /"ok":true,"id":"([a-f0-9-]+)"/.exec(text);
        if (match) {
          if (!lost) {
            lost = true;
            acceptedId = match[1];
            await queryAs(
              f.user,
              "select public.end_official_survey($1,'unknown',null,'AUD-01 fixture','AUD-01 fixture',$2)",
              [f.survey, randomUUID()],
            );
          }
          await route.abort();
          return;
        }
        await route.fulfill({ response });
      });
      await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
      await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
        name: "receipt.jpg",
        mimeType: "image/jpeg",
        buffer: Buffer.from("AUD-01 preserved bytes"),
      });
      await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
      await page.getByTestId("save-observation").click();
      await expect(page.getByTestId("split-sync-panel")).toContainText("受領結果は未確認");
      expect(lost).toBe(true);
      expect(acceptedId).not.toBeNull();
      const readEvidence = () =>
        page.evaluate(async () => {
          const entries = await indexedDB.databases(),
            entry = entries.find((e) => e.name?.startsWith("satoyama-field-queue-v2-"))!;
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open(entry.name!);
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
          });
          try {
            return await new Promise<
              Array<{
                body_state: string;
                observation_local_id: string;
                observation_server_id: string | null;
              }>
            >((resolve, reject) => {
              const request = database
                .transaction("captured_sync")
                .objectStore("captured_sync")
                .getAll();
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
          } finally {
            database.close();
          }
        });
      const before = await readEvidence();
      expect(before[0].body_state).toBe("uncertain");
      await page.goto("/");
      await expect(page.getByTestId("captured-records")).toContainText("本文同期済み");
      const after = await readEvidence();
      expect(after[0].observation_local_id).toBe(before[0].observation_local_id);
      expect(after[0].observation_server_id).toBe(acceptedId);
      expect(
        (
          await admin.query(
            "select id,client_sync_id from public.observations where survey_id=$1",
            [f.survey],
          )
        ).rows,
      ).toEqual([{ id: acceptedId, client_sync_id: before[0].observation_local_id }]);
      const panel = page.getByTestId("split-sync-panel");
      await panel.getByRole("button", { name: "写真・動画を同期する", exact: true }).click();
      await panel.getByRole("button", { name: "選択した原本の同期を開始", exact: true }).click();
      await expect(panel).toContainText("送信失敗・結果不明");
      expect(mediaRequests).toEqual([]);
    } finally {
      await deleteTestUsers([f.user]);
    }
  });
});
