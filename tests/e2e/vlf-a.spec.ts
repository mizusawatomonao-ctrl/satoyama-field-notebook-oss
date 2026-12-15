import { test, expect, type Page } from "@playwright/test";
import { build } from "esbuild";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
import type { LocalOriginal } from "../../src/lib/original-vault/types";
import type { DraftOriginalLink } from "../../src/lib/local-drafts/types";
import { installPreviewProbe, previewProbe } from "./vault-preview-probe";
let server: Server;
let origin: string;
test.use({ serviceWorkers: "block" });
test.beforeAll(async () => {
  const boundary = path.resolve("tests/fixtures/v2-observation-media-boundaries.ts");
  const bundle = await build({
    entryPoints: ["tests/fixtures/vlf-a.tsx"],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    alias: {
      "@/components/field/split-sync-panel": path.resolve(
        "tests/fixtures/empty-split-sync-panel.tsx",
      ),
      "next/link": path.resolve("tests/fixtures/v2-observation-link.tsx"),
      "next/navigation": path.resolve("tests/fixtures/v2-observation-link.tsx"),
      "@/components/installation/active-namespace-provider": path.resolve(
        "tests/fixtures/v2-observation-namespace.ts",
      ),
      "@/lib/queue/sync": boundary,
      "@/lib/field/actions": boundary,
      "@/lib/media/native-v2/browser": boundary,
    },
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_MEDIA_MAX_BYTES": "undefined",
    },
  });
  const files = (await readdir(".next/static/chunks", { recursive: true })).filter((p) =>
    p.endsWith(".css"),
  );
  const css = (
    await Promise.all(files.map((p) => readFile(path.join(".next/static/chunks", p), "utf8")))
  ).join("\n");
  server = createServer((req, res) => {
    res.setHeader(
      "Content-Type",
      req.url === "/fixture.js"
        ? "text/javascript"
        : req.url === "/fixture.css"
          ? "text/css"
          : "text/html; charset=utf-8",
    );
    res.end(
      req.url === "/fixture.js"
        ? bundle.outputFiles[0].contents
        : req.url === "/fixture.css"
          ? css
          : '<!doctype html><html lang="ja"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><main class="mx-auto max-w-md p-4"><div id="root"></div></main><script type="module" src="/fixture.js"></script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function setup(page: Page) {
  const writes: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const req = route.request();
    if (new URL(req.url()).origin !== origin || req.method() !== "GET") {
      writes.push(req.url());
      await route.abort();
    } else await route.continue();
  });
  await page.goto(origin);
  await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
  return { writes, errors };
}
const entries = (page: Page) => page.getByTestId("capture-entries");
const refused = (page: Page) => page.getByTestId("rejected-capture");
const evidence = (page: Page) =>
  page.evaluate(() =>
    (
      window as unknown as {
        vlf: {
          evidence(): Promise<{
            originals: LocalOriginal[];
            links: DraftOriginalLink[];
            binaries: { id: string; bytes: number[] }[];
          }>;
        };
      }
    ).vlf.evidence(),
  );
const recovery = (page: Page) =>
  page
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "この端末の保存済み記録" }) });
async function jpeg(page: Page) {
  return Buffer.from(
    await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = c.height = 16;
      c.getContext("2d")!.fillRect(0, 0, 16, 16);
      const b = await new Promise<Blob>((resolve) => c.toBlob((b) => resolve(b!), "image/jpeg"));
      return Array.from(new Uint8Array(await b.arrayBuffer()));
    }),
  );
}
async function mp4(page: Page) {
  return Buffer.from(
    await page.evaluate(async () => {
      const mime = ["video/mp4;codecs=vp9", "video/mp4"].find((m) =>
        MediaRecorder.isTypeSupported(m),
      );
      if (!mime) throw new Error("MP4 recording unavailable in this test browser");
      const c = document.createElement("canvas");
      c.width = c.height = 32;
      const stream = c.captureStream(10);
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      const chunks: Blob[] = [];
      const stopped = new Promise<void>((resolve) => {
        recorder.ondataavailable = (e) => chunks.push(e.data);
        recorder.onstop = () => resolve();
      });
      recorder.start();
      c.getContext("2d")!.fillRect(0, 0, 32, 32);
      await new Promise<void>((resolve) => {
        let frame = 0;
        const timer = setInterval(() => {
          const ctx = c.getContext("2d")!;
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
      stream.getTracks().forEach((t) => t.stop());
      return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    }),
  );
}

test("verified JPEG thumbnail and video marker survive two observations without changing stored originals or mixing previews", async ({
  page,
}) => {
  await installPreviewProbe(page);
  const proof = await setup(page),
    photo = await jpeg(page),
    video = await mp4(page);
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "one.jpg", mimeType: "image/jpeg", buffer: photo });
  const current = entries(page);
  await current.getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect(current.getByAltText("写真の縮小表示")).toBeVisible();
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "one.mp4", mimeType: "video/mp4", buffer: video });
  await expect(current.getByRole("img", { name: "動画", exact: true })).toBeVisible();
  await expect(current).toContainText("one.mp4");
  await expect(current).toContainText("MiB");
  await current.getByTestId("vault-media-preview").first().scrollIntoViewIfNeeded();
  await expect(current.getByAltText("写真の縮小表示")).toBeVisible();
  const firstUrl = await current.getByAltText("写真の縮小表示").getAttribute("src");
  const before = await evidence(page);
  await page.getByTestId("save-observation").click();
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await expect(current.getByTestId("vault-media-preview")).toHaveCount(0);
  expect((await previewProbe(page)).revoked).toContain(firstUrl);
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "two.jpg", mimeType: "image/jpeg", buffer: photo });
  await current.getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect(current.getByAltText("写真の縮小表示")).toBeVisible();
  await expect(current).not.toContainText("one.jpg");
  const secondUrl = await current.getByAltText("写真の縮小表示").getAttribute("src");
  expect(secondUrl).not.toBe(firstUrl);
  const after = await evidence(page);
  expect(after.originals.filter((o) => before.originals.some((p) => p.id === o.id))).toEqual(
    before.originals,
  );
  expect(after.binaries.filter((o) => before.binaries.some((p) => p.id === o.id))).toEqual(
    before.binaries,
  );
  expect(new Set(after.links.map((l) => l.draft_id)).size).toBe(2);
  await current.screenshot({ path: test.info().outputPath("capture-preview.png") });
  await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent === "Synthetic binding change")!
      .click(),
  );
  await expect(page.getByAltText("写真の縮小表示")).toHaveCount(0);
  expect((await previewProbe(page)).revoked).toContain(secondUrl);
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("quota/rejected File never gets a saved preview; decoder failure preserves the verified original and links", async ({
  page,
}) => {
  await installPreviewProbe(page);
  const proof = await setup(page),
    photo = await jpeg(page);
  await fault(page, "original_blobs", "add");
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "held.jpg", mimeType: "image/jpeg", buffer: photo });
  await expect(entries(page)).toContainText("保存失敗");
  await expect(entries(page).getByTestId("vault-media-preview")).toHaveCount(0);
  expect((await previewProbe(page)).decodes).toBe(0);
  await restore(page);
  await page.evaluate(() => {
    window.previewProbe.fail = true;
  });
  await page.getByRole("button", { name: "同じ原本の保存・関連付けを再試行", exact: true }).click();
  await entries(page).getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect(entries(page)).toContainText("画像表示を作れません");
  await expect(entries(page)).toContainText("アプリ内に保管済み");
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  const before = await evidence(page);
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "refused.mov",
    mimeType: "video/quicktime",
    buffer: Buffer.from("unpreserved movie"),
  });
  await expect(refused(page)).toHaveAttribute("data-state", "unresolved");
  await expect(refused(page).getByTestId("vault-media-preview")).toHaveCount(0);
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  expect(await evidence(page)).toEqual(before);
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("revalidation revokes thumbnails and a decoder finishing in the old context cannot publish a URL", async ({
  page,
}) => {
  await installPreviewProbe(page);
  const proof = await setup(page),
    photo = await jpeg(page);
  await page.evaluate(() => {
    window.previewProbe.hold = true;
  });
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "private.jpg", mimeType: "image/jpeg", buffer: photo });
  await entries(page).getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(() => !!window.previewProbe.release)).toBe(true);
  let confirm!: () => void;
  await page.route("**/synthetic-verify", async (route) => {
    await new Promise<void>((resolve) => {
      confirm = resolve;
    });
    await route.fulfill({ json: {} });
  });
  const request = page.waitForRequest("**/synthetic-verify");
  await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent === "Synthetic refresh")!
      .click(),
  );
  await request;
  await page.evaluate(() => window.previewProbe.release!());
  await expect(page.getByAltText("写真の縮小表示")).toHaveCount(0);
  confirm();
  await entries(page).getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect(entries(page).getByAltText("写真の縮小表示")).toBeVisible();
  const url = await entries(page).getByAltText("写真の縮小表示").getAttribute("src");
  await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent === "Synthetic auth expiry")!
      .click(),
  );
  await expect(page.getByAltText("写真の縮小表示")).toHaveCount(0);
  expect((await previewProbe(page)).revoked).toContain(url);
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("refused movie survives JPEG verify/refresh/another JPEG; only explicit external confirmation releases it", async ({
  page,
}) => {
  const proof = await setup(page),
    bytes = await jpeg(page);
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "one.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect(entries(page)).toContainText("関連付け済み");
  const movie = Buffer.from("unaccepted original movie bytes");
  await expect(page.getByLabel("動画を撮る", { exact: true })).toBeEnabled();
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "refused.mov", mimeType: "video/quicktime", buffer: movie });
  await expect(refused(page)).toContainText("形式は現在対応していません");
  await expect(refused(page)).toContainText("アプリ内には保存されていません");
  await entries(page).getByRole("button", { name: "保存状態を再確認", exact: true }).click();
  await expect(refused(page)).toHaveAttribute("data-state", "unresolved");
  await expect(page.getByLabel("端末から選ぶ", { exact: true })).toBeEnabled();
  await page
    .getByLabel("端末から選ぶ", { exact: true })
    .setInputFiles({ name: "two.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect(entries(page).locator("li")).toHaveCount(2);
  await expect(entries(page).locator("li").last()).toContainText("関連付け済み");
  await recovery(page).locator("summary").first().click();
  await recovery(page).getByRole("button", { name: "保存状況を読み直す", exact: true }).click();
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toHaveCount(0);
  const dialog = page.waitForEvent("dialog");
  const click = page.getByRole("link", { name: "別画面へ移動（テスト）" }).click();
  const warning = await dialog;
  expect(warning.message()).toContain("保存を確認できない");
  await warning.dismiss();
  await click;
  const download = page.waitForEvent("download");
  await refused(page).getByRole("button", { name: "元ファイルを書き出す", exact: true }).click();
  expect(await readFile((await (await download).path())!)).toEqual(movie);
  await expect(refused(page)).toHaveAttribute("data-state", "unresolved");
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  const before = await evidence(page);
  await expect(
    refused(page).getByRole("button", { name: "この選択を今回の観察から除外" }),
  ).toBeDisabled();
  await refused(page).getByRole("checkbox").check();
  await refused(page).getByRole("button", { name: "この選択を今回の観察から除外" }).click();
  await expect(refused(page)).toHaveAttribute("data-state", "excluded");
  expect(
    await page
      .getByLabel("動画を撮る", { exact: true })
      .evaluate((e: HTMLInputElement) => e.files!.length),
  ).toBe(0);
  expect(await evidence(page)).toEqual(before);
  // Same element and same bytes: explicit resolution cleared its value, so a
  // new selection is received and needs its own independent confirmation.
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "refused.mov", mimeType: "video/quicktime", buffer: movie });
  await expect(refused(page)).toHaveCount(2);
  await expect(refused(page).last()).toHaveAttribute("data-state", "unresolved");
  await expect(refused(page).last().getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  await refused(page).last().getByRole("checkbox").check();
  await refused(page).last().getByRole("button", { name: "この選択を今回の観察から除外" }).click();
  await page.getByTestId("save-observation").click();
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await expect(refused(page)).toHaveCount(0);
  await expect(page.getByText("元ファイルの書出しを要求しました。", { exact: false })).toHaveCount(
    0,
  );
  // Explicit exclusion cleared this input: selecting the same bytes is a new
  // unresolved attempt, never silent reuse of the earlier confirmation.
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "refused.mov", mimeType: "video/quicktime", buffer: movie });
  await expect(refused(page)).toHaveAttribute("data-state", "unresolved");
  await expect(refused(page).getByRole("checkbox")).not.toBeChecked();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("excluding an old refused selection cannot clear a newer unpreserved File in the same input", async ({
  page,
}) => {
  const proof = await setup(page);
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "old.mov", mimeType: "video/quicktime", buffer: Buffer.from("old") });
  await expect(refused(page)).toBeVisible();
  await fault(page, "original_blobs", "add");
  await expect(page.getByLabel("動画を撮る", { exact: true })).toBeEnabled();
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "new.mp4", mimeType: "video/mp4", buffer: Buffer.from("new original") });
  await expect(entries(page)).toContainText("保存失敗");
  await refused(page).getByRole("checkbox").check();
  await refused(page).getByRole("button", { name: "この選択を今回の観察から除外" }).click();
  expect(
    await page
      .getByLabel("動画を撮る", { exact: true })
      .evaluate((e: HTMLInputElement) => e.files![0]?.name),
  ).toBe("new.mp4");
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  await restore(page);
  await page.getByRole("button", { name: "同じ原本の保存・関連付けを再試行", exact: true }).click();
  await expect(entries(page)).toContainText("関連付け済み");
  await expect
    .poll(() =>
      page
        .getByLabel("動画を撮る", { exact: true })
        .evaluate((e: HTMLInputElement) => e.files!.length),
    )
    .toBe(0);
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("JPEG-only consecutive records, then JPEG+MP4 preserve distinct links, clear old messages and export/reload exact video", async ({
  page,
}) => {
  const proof = await setup(page),
    photo = await jpeg(page),
    video = await mp4(page);
  for (let i = 0; i < 3; i++) {
    await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
    await page
      .getByLabel("写真を撮る", { exact: true })
      .setInputFiles({ name: `photo-${i}.jpg`, mimeType: "image/jpeg", buffer: photo });
    await expect(entries(page)).toContainText("関連付け済み");
    if (i === 2) {
      await expect(page.getByLabel("動画を撮る", { exact: true })).toBeEnabled();
      await page
        .getByLabel("動画を撮る", { exact: true })
        .setInputFiles({ name: "saved.mp4", mimeType: "video/mp4", buffer: video });
      await expect(entries(page).locator("li")).toHaveCount(2);
      await expect(entries(page).locator("li").last()).toContainText("関連付け済み");
    } else {
      await entries(page).getByRole("button", { name: "保存状態を再確認", exact: true }).click();
      await expect(
        page.getByText("原本のバイト照合を確認しました。", { exact: true }),
      ).toBeVisible();
    }
    await page.getByTestId("save-observation").click();
    if (i < 2) {
      await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
      await expect(page.getByText("原本のバイト照合を確認しました。", { exact: true })).toHaveCount(
        0,
      );
      await expect(entries(page).locator("li")).toHaveCount(0);
      expect(
        await page
          .getByLabel("写真を撮る", { exact: true })
          .evaluate((e: HTMLInputElement) => e.files!.length),
      ).toBe(0);
    }
  }
  const before = await evidence(page);
  expect(new Set(before.links.map((l) => l.draft_id)).size).toBe(3);
  expect(new Set(before.links.map((l) => l.local_original_id)).size).toBe(4);
  const download = page.waitForEvent("download");
  await entries(page)
    .locator("li")
    .last()
    .getByRole("button", { name: "原本を書き出す", exact: true })
    .click();
  expect(await readFile((await (await download).path())!)).toEqual(video);
  await page.reload();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page).locator("li")).toHaveCount(3);
  expect(await evidence(page)).toEqual(before);
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("lost temporary File reference is an unresolved read failure, never preservation success", async ({
  page,
}) => {
  const proof = await setup(page);
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "lost-ref.mov",
    mimeType: "video/quicktime",
    buffer: Buffer.from("original"),
  });
  await expect(refused(page)).toBeVisible();
  await page.evaluate(() => {
    Blob.prototype.slice = () => {
      throw new DOMException("synthetic", "NotReadableError");
    };
  });
  await refused(page).getByRole("button", { name: "元ファイルを書き出す", exact: true }).click();
  await expect(refused(page)).toContainText("元ファイルの読取りを確認できません");
  await expect(refused(page)).toHaveAttribute("data-state", "unresolved");
  await expect(refused(page).getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("binding change hides refused names, counts, confirmations and File actions", async ({
  page,
}) => {
  const proof = await setup(page);
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "private-refusal.mov",
    mimeType: "video/quicktime",
    buffer: Buffer.from("private"),
  });
  await expect(refused(page)).toBeVisible();
  await refused(page).getByRole("checkbox").check();
  await page.getByRole("button", { name: "Synthetic binding change", exact: true }).click();
  await expect(refused(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("private-refusal.mov");
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("JPEG/MP4 mixed capture → unnamed atomic save → next memo → reload/play/export with no server writes", async ({
  page,
}) => {
  const proof = await setup(page);
  const photo = await jpeg(page),
    video = await mp4(page);
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "field.jpg", mimeType: "image/jpeg", buffer: photo });
  await expect(entries(page)).toContainText("関連付け済み");
  await expect(page.getByLabel("動画を撮る", { exact: true })).toBeEnabled();
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "field.mp4", mimeType: "video/mp4", buffer: video });
  await expect(entries(page).locator("li")).toHaveCount(2);
  await expect(entries(page).locator("li").last()).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await expect(entries(page).locator("li")).toHaveCount(0);
  await expect(page.locator('[name="observed_at"]')).not.toHaveValue("");
  await page.locator("form details summary").click();
  await page.locator('[name="notes"]').fill("second memo only");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page)).toContainText("second memo only");
  const first = recovery(page).locator("li").first();
  await first.getByRole("button", { name: "原本を表示", exact: true }).nth(1).click();
  await expect(page.locator("video")).toBeVisible();
  await expect
    .poll(() => page.locator("video").evaluate((e: HTMLVideoElement) => e.readyState))
    .toBeGreaterThanOrEqual(2);
  await page.locator("video").evaluate((e: HTMLVideoElement) => e.play());
  await expect
    .poll(() => page.locator("video").evaluate((e: HTMLVideoElement) => e.currentTime))
    .toBeGreaterThan(0);
  const download = page.waitForEvent("download");
  await first.getByRole("button", { name: "原本を書き出す", exact: true }).nth(1).click();
  expect(await readFile((await (await download).path())!)).toEqual(video);
  const snapshot = await page.evaluate(async () => {
    const api = (
      window as unknown as {
        vlf: {
          snapshot: () => Promise<{
            drafts: {
              draft: { v2_capture: { observation_local_id: string; commit: unknown } };
              links: unknown[];
            }[];
          }>;
          inspect: () => Promise<{
            queue: unknown[];
            blobs: number;
            legacy: number;
            originals: { verification_state: string }[];
          }>;
        };
      }
    ).vlf;
    return { snapshot: await api.snapshot(), stores: await api.inspect() };
  });
  expect(snapshot.snapshot.drafts).toHaveLength(2);
  expect(
    new Set(snapshot.snapshot.drafts.map((d) => d.draft.v2_capture.observation_local_id)).size,
  ).toBe(2);
  expect(snapshot.snapshot.drafts.map((d) => d.links.length).sort()).toEqual([0, 2]);
  expect(snapshot.stores.queue).toEqual([]);
  expect(snapshot.stores.blobs).toBe(2);
  expect(snapshot.stores.legacy).toBe(0);
  expect(snapshot.stores.originals.every((o) => o.verification_state === "verified")).toBe(true);
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
  await page.screenshot({ path: "test-results/vlf-a-mobile.png", fullPage: true });
});

async function fault(page: Page, store: string, method: "add" | "put") {
  await page.evaluate(
    ({ store, method }) => {
      const prototype = IDBObjectStore.prototype;
      const original = prototype[method];
      Object.assign(window, {
        restoreVlfFault: () => {
          prototype[method] = original;
        },
      });
      prototype[method] = function (...args: Parameters<typeof original>) {
        if (this.name === store) throw new DOMException("synthetic", "QuotaExceededError");
        return original.apply(this, args);
      };
    },
    { store, method },
  );
}
const restore = (page: Page) =>
  page.evaluate(() => (window as unknown as { restoreVlfFault: () => void }).restoreVlfFault());

test("quota keeps input/File and stable handle; retry and double submit produce one observation", async ({
  page,
}) => {
  const proof = await setup(page);
  await fault(page, "original_blobs", "add");
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "quota.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
  await expect(entries(page)).toContainText("保存失敗");
  expect(
    await page
      .getByLabel("写真を撮る", { exact: true })
      .evaluate((e: HTMLInputElement) => e.files?.length),
  ).toBe(1);
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  await restore(page);
  await page.getByRole("button", { name: "同じ原本の保存・関連付けを再試行" }).click();
  await expect(entries(page)).toContainText("関連付け済み");
  // Linking is published before recovery finishes and clears the recorder's busy flag.
  // DOM click() silently ignores a disabled button; exercise two actionable submits.
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await page.getByTestId("save-observation").evaluate((e: HTMLButtonElement) => {
    e.click();
    e.click();
  });
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  await page.reload();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page).locator("li")).toHaveCount(1);
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("link failure leaves preserved unlinked original; reload explicitly recovers it without old File", async ({
  page,
}) => {
  const proof = await setup(page);
  await fault(page, "draft_original_links", "add");
  await page
    .getByLabel("端末から選ぶ", { exact: true })
    .setInputFiles({ name: "unlinked.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
  await expect(entries(page)).toContainText("アプリ内に保管済み");
  await expect(entries(page)).toContainText("関連付けは保存待ち・要確認");
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  await page.reload();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page)).toContainText("unlinked.jpg");
  await recovery(page).getByRole("button", { name: "この観察に関連付ける" }).click();
  await expect(entries(page)).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("read failure never clears original selection or shows success; no wrong-file substitution", async ({
  page,
}) => {
  const proof = await setup(page);
  const bytes = await jpeg(page);
  await page.evaluate(() => {
    Blob.prototype.arrayBuffer = async () => {
      throw new DOMException("synthetic", "NotReadableError");
    };
  });
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "lost.mp4", mimeType: "video/mp4", buffer: Buffer.from("synthetic") });
  await expect(entries(page)).toContainText("保存失敗");
  await expect(entries(page)).not.toContainText("保管済み");
  await page
    .getByLabel("端末から選ぶ", { exact: true })
    .setInputFiles({ name: "other.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect(entries(page).locator("li")).toHaveCount(1);
  await expect(entries(page)).toContainText("lost.mp4");
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("auth revalidation hides names/counts and retains same-binding draft; changed binding never reuses it", async ({
  page,
}) => {
  const proof = await setup(page);
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "private.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
  await expect(entries(page)).toContainText("関連付け済み");
  await page.locator('[name="current_vernacular_name"]').fill("private pending name");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/synthetic-verify", async (route) => {
    await gate;
    await route.fulfill({ body: "ok" });
  });
  await page.getByRole("button", { name: "Synthetic refresh", exact: true }).click();
  await expect(page.getByTestId("vault-first-workspace")).toHaveCount(0);
  expect(await page.locator("body").textContent()).not.toContain("private.jpg");
  release();
  await expect(entries(page)).toContainText("private.jpg");
  await expect(page.locator('[name="current_vernacular_name"]')).toHaveValue(
    "private pending name",
  );
  await page.getByRole("button", { name: "Synthetic binding change", exact: true }).click();
  await expect(entries(page).locator("li")).toHaveCount(0);
  expect(await page.locator("body").textContent()).not.toContain("private.jpg");
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("empty observation retains explicit confirmation; failed final commit preserves original and unfinished links", async ({
  page,
}) => {
  const proof = await setup(page);
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await page
    .getByLabel("端末から選ぶ", { exact: true })
    .setInputFiles({ name: "commit.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
  await expect(entries(page)).toContainText("関連付け済み");
  await fault(page, "observation_drafts", "put");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("alert")).toContainText("要確認");
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toHaveCount(0);
  await expect(entries(page)).toContainText("アプリ内に保管済み");
  await page.reload();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page)).toContainText("保存待ち・要確認");
  await recovery(page).getByRole("button", { name: "この記録を開く", exact: true }).click();
  await expect(entries(page)).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("32MiB sequential video bound commits/reloads exact size/hash; larger input is explicitly rejected", async ({
  page,
}) => {
  const proof = await setup(page);
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "bound.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.alloc(32 * 1024 * 1024, 23),
  });
  await expect(entries(page)).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  await page.reload();
  await recovery(page).locator("summary").first().click();
  await recovery(page).getByRole("button", { name: "保存状態を再確認", exact: true }).click();
  await expect(page.getByText("原本のバイト照合を確認しました。", { exact: true })).toBeVisible();
  await expect(page.getByLabel("動画を撮る", { exact: true })).toBeEnabled();
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "too-large.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.alloc(32 * 1024 * 1024 + 1),
  });
  await expect(page.getByRole("alert")).toContainText("保存失敗");
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("page termination after Blob/receipt commit recovers an unlinked original without assuming completed verification", async ({
  page,
}) => {
  const proof = await setup(page);
  const bytes = await jpeg(page);
  await page.evaluate(() => {
    Blob.prototype.arrayBuffer = () => {
      Object.assign(window, { waitingVlfRead: true });
      return new Promise<ArrayBuffer>(() => {});
    };
  });
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "interrupted.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean((window as unknown as { waitingVlfRead: boolean }).waitingVlfRead),
      ),
    )
    .toBe(true);
  await expect(entries(page)).toContainText("保存中");
  await expect(entries(page)).not.toContainText("保管済み");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.reload();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page)).toContainText("interrupted.jpg");
  await expect(recovery(page)).toContainText("読み取り確認待ち");
  await recovery(page).getByRole("button", { name: "保存状態を再確認", exact: true }).click();
  await expect(page.getByText("原本のバイト照合を確認しました。", { exact: true })).toBeVisible();
  await expect(
    recovery(page).getByRole("button", { name: "この観察に関連付ける", exact: true }),
  ).toBeEnabled();
  await recovery(page).getByRole("button", { name: "この観察に関連付ける", exact: true }).click();
  await expect(entries(page)).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});

test("opening an old recovery listing displays the current committed input from another writer", async ({
  page,
}) => {
  const proof = await setup(page);
  await page.locator("form details summary").click();
  await page.locator('[name="notes"]').fill("old listing values");
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "two-writers.jpg", mimeType: "image/jpeg", buffer: await jpeg(page) });
  await expect(entries(page)).toContainText("関連付け済み");
  await page.reload();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await recovery(page).locator("summary").first().click();
  await expect(recovery(page)).toContainText("old listing values");
  await page.evaluate(() =>
    (
      window as unknown as { vlf: { commitFromOtherWriter: () => Promise<unknown> } }
    ).vlf.commitFromOtherWriter(),
  );
  await recovery(page).getByRole("button", { name: "この記録を開く", exact: true }).click();
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeEnabled();
  await expect(page.locator('[name="notes"]')).toHaveValue("committed by another writer");
  expect(proof.writes).toEqual([]);
  expect(proof.errors).toEqual([]);
});
