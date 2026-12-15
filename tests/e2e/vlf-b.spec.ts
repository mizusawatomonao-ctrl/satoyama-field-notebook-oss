import { test, expect, type Page } from "@playwright/test";
import type { CapturedSync } from "../../src/lib/local-drafts/split-sync-types";
import { installPreviewProbe, previewProbe } from "./vault-preview-probe";
import { installBulkDirectoryProbe } from "./bulk-directory-probe";
import { build } from "esbuild";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
let server: Server;
let origin: string;
test.use({ serviceWorkers: "block" });
test.beforeAll(async () => {
  const boundary = path.resolve("tests/fixtures/vlf-b-boundaries.ts");
  const bundle = await build({
    entryPoints: ["tests/fixtures/vlf-b.tsx"],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    alias: {
      "@/lib/field/vlf-sync-actions": boundary,
      "@/lib/installation/namespace": boundary,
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
      "process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_ENABLED": '"true"',
      "process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_BINDINGS": '""',
      "process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS": "window.syntheticDiscardTargets",
    },
  });
  // Turbopack emits chunks/*.css; webpack emits css/*.css. Both must render
  // the actual production layout rather than silently testing an unstyled UI.
  const files = (await readdir(".next/static", { recursive: true })).filter((p) =>
    p.endsWith(".css"),
  );
  if (!files.length) throw new Error("Production CSS missing; build the app before E2E");
  const css = (
    await Promise.all(files.map((p) => readFile(path.join(".next/static", p), "utf8")))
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

async function setup(page: Page, loseFinalize = false, previewOnly = false) {
  const parents = new Map<string, string>(),
    reservations = new Map<string, Record<string, unknown>>(),
    receipts = new Map<string, Record<string, unknown>>(),
    uploaded = new Map<string, Buffer>();
  const actions: string[] = [];
  const errors: string[] = [];
  let lose = loseFinalize,
    refused = false;
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/synthetic-vlf-enabled", (route) => route.fulfill({ json: true }));
  await page.route("**/synthetic-vlf-body", async (route) => {
    const i = route.request().postDataJSON();
    if (refused) {
      await route.fulfill({ json: { ok: false, reason: "UNAVAILABLE" } });
      return;
    }
    let id = parents.get(i.payload.client_sync_id);
    if (!id) {
      id = crypto.randomUUID();
      parents.set(i.payload.client_sync_id, id);
    }
    await route.fulfill({ json: { ok: true, id } });
  });
  await page.route("**/synthetic-upload?*", async (route) => {
    actions.push("upload");
    uploaded.set(
      new URL(route.request().url()).searchParams.get("path")!,
      route.request().postDataBuffer()!,
    );
    await route.fulfill({ json: {} });
  });
  await page.route("**/synthetic-media", async (route) => {
    const i = route.request().postDataJSON();
    actions.push(i.action);
    if (i.action === "reserve") {
      let r = reservations.get(i.operationId);
      if (!r) {
        r = {
          id: crypto.randomUUID(),
          operation_id: i.operationId,
          observation_id: i.observationId,
          storage_bucket: "v2-media",
          storage_path: crypto.randomUUID(),
          expected_size_bytes: i.size,
          expected_mime_type: i.mime,
          expected_sha256: i.sha256,
          expires_at: "2099-01-01T00:00:00Z",
          state: "reserved",
        };
        reservations.set(i.operationId, r);
      }
      await route.fulfill({ json: { status: "reserved", reservation: r } });
      return;
    }
    const r = reservations.get(i.operationId)!;
    if (receipts.has(i.operationId)) {
      await route.fulfill({ json: { status: "finalized", receipt: receipts.get(i.operationId) } });
      return;
    }
    if (i.action === "reconcile") {
      await route.fulfill({
        json: {
          status: uploaded.has(r.storage_path as string) ? "matched" : "missing",
          reservation: r,
        },
      });
      return;
    }
    const receipt = {
      id: crypto.randomUUID(),
      reservation_id: r.id,
      operation_id: r.operation_id,
      media_asset_id: crypto.randomUUID(),
      verified_size_bytes: r.expected_size_bytes,
      verified_mime_type: r.expected_mime_type,
      verified_sha256: r.expected_sha256,
      finalized_at: new Date().toISOString(),
    };
    receipts.set(i.operationId, receipt);
    if (lose) {
      lose = false;
      await route.abort();
      return;
    }
    await route.fulfill({ json: { status: "finalized", receipt } });
  });
  if (previewOnly)
    await page.route(origin + "/", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replace(
          '<html lang="ja">',
          '<html lang="ja" data-owner-preview="true">',
        ),
      });
    });
  await page.goto(origin);
  await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
  return {
    parents,
    reservations,
    receipts,
    uploaded,
    actions,
    errors,
    refuse: () => {
      refused = true;
    },
  };
}
async function save(page: Page, filename: string, type: string, bytes: Buffer) {
  await page
    .getByLabel(type.startsWith("video") ? "動画を撮る" : "写真を撮る", { exact: true })
    .setInputFiles({ name: filename, mimeType: type, buffer: bytes });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  const savedCount = await page.getByTestId("split-sync-panel").count();
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toHaveCount(savedCount + 1);
  await expect(page.getByTestId("split-sync-panel").last()).toContainText("本文同期済み");
}
async function consent(panel: ReturnType<Page["getByTestId"]>) {
  await panel.getByRole("button", { name: "写真・動画を同期する", exact: true }).click();
  await panel.getByRole("button", { name: "選択した原本の同期を開始", exact: true }).click();
}

test("owner previews preserve both Vault sources, send selected stills and recover a lost receipt", async ({
  page,
}) => {
  const f = await setup(page, false, true);
  const photo = await readFile("public/icons/icon-192.png");
  const video = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const stream = canvas.captureStream(10),
        recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
      const parts: Blob[] = [];
      recorder.ondataavailable = (e) => parts.push(e.data);
      const done = new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
      });
      recorder.start();
      canvas.getContext("2d")!.fillRect(0, 0, 32, 32);
      await new Promise((resolve) => setTimeout(resolve, 300));
      recorder.stop();
      await done;
      stream.getTracks().forEach((t) => t.stop());
      return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
    }),
  );
  const receipts = new Map<string, unknown>(),
    uploaded: Buffer[] = [];
  const display = new Map<string, { bytes: Buffer; profile: string }>();
  let revoked = false;
  await page.route("**/api/media/owner-preview?**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const params = new URL(request.url()).searchParams;
      if (revoked) return route.fulfill({ status: 404 });
      if (!params.has("media"))
        return route.fulfill({
          json: [...display].map(([mediaId, entry]) => ({ mediaId, profile: entry.profile })),
        });
      expect(params.get("kind")).toBe("preview");
      const entry = display.get(params.get("media")!)!;
      const etag = '"sfn1-' + createHash("sha256").update(entry.bytes).digest("base64url") + '"';
      return route.fulfill({
        contentType: "image/webp",
        headers: { etag, "Content-Length": String(entry.bytes.length) },
        body: entry.bytes,
      });
    }
    const i = JSON.parse(request.headers()["x-preview-intent"]);
    const bytes = request.postDataBuffer();
    if (bytes) {
      const { measurePreview } = await import("../../src/lib/media/owner-preview/verify");
      expect(await measurePreview(bytes)).toMatchObject({
        width: i.width,
        height: i.height,
        size: i.size,
        sha256: i.sha256,
      });
      expect([photo, video].some((source) => source.equals(bytes))).toBe(false);
      uploaded.push(bytes);
      display.set(i.mediaId, { bytes, profile: i.profile });
      receipts.set(i.operationId, {
        state: "preview_finalized",
        observationId: i.observationId,
        mediaId: i.mediaId,
        operationId: i.operationId,
        sourceId: i.sourceId,
        profile: i.profile,
        sha256: i.sha256,
        size: i.size,
        width: i.width,
        height: i.height,
        mime: "image/webp",
        finalizedAt: new Date().toISOString(),
      });
      if (uploaded.length === 1) {
        await route.abort();
        return;
      }
    }
    await route.fulfill({ json: receipts.get(i.operationId) });
  });
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "source.png", mimeType: "image/png", buffer: photo });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "source.webm", mimeType: "video/webm", buffer: video });
  await expect(page.getByTestId("capture-entries").locator("li").nth(1)).toContainText(
    "関連付け済み",
  );
  await page.getByTestId("save-observation").click();
  const panel = page.getByTestId("split-sync-panel");
  await expect(panel).toContainText("本文同期済み");
  expect(uploaded).toHaveLength(0);
  const select = async (index: number) => {
    await panel.locator("li").nth(index).getByRole("checkbox").check();
    await panel.getByRole("button", { name: "写真・動画を同期する", exact: true }).click();
    await panel.getByRole("button", { name: "選択したプレビューを同期", exact: true }).click();
  };
  await select(0);
  await expect(panel).toContainText("プレビュー結果不明");
  await page.reload();
  await select(0);
  await expect(panel.locator("li").nth(0)).toContainText("プレビュー同期済み");
  expect(uploaded).toHaveLength(1);
  await select(1);
  await expect(panel.locator("li").nth(1)).toContainText("プレビュー同期済み");
  expect(uploaded).toHaveLength(2);
  expect(f.actions).toEqual([]);
  const saved = await page.evaluate(() =>
    (
      window as unknown as {
        vlf: {
          inspect(): Promise<{
            captured: CapturedSync[];
            blobs: number;
            originals: { checksum_sha256: string }[];
          }>;
        };
      }
    ).vlf.inspect(),
  );
  expect(saved.blobs).toBe(2);
  expect(saved.originals.map((o) => o.checksum_sha256).sort()).toEqual(
    [photo, video].map((b) => createHash("sha256").update(b).digest("hex")).sort(),
  );
  expect(saved.captured[0].media.every((m) => m.receipt === null && m.preview?.receipt)).toBe(true);
  expect(
    await page.evaluate(async (id) => {
      const vlf = (
        window as unknown as {
          vlf: {
            enableDiscard(): Promise<void>;
            discardPreview(id: string): Promise<unknown>;
            custody(): Promise<unknown>;
          };
        }
      ).vlf;
      await vlf.enableDiscard();
      const eligible = await vlf.discardPreview(id).then(
        () => true,
        () => false,
      );
      return { eligible, inventory: await vlf.custody() };
    }, saved.captured[0].draft_id),
  ).toEqual({ eligible: false, inventory: { unresolved: 2, retained: 0 } });
  const observation = saved.captured[0].observation_server_id;
  for (const screen of ["list", "edit"]) {
    await page.goto(origin + "/?ownerObservation=" + observation + "&screen=" + screen);
    const images = page.getByRole("img", { name: "本人の観察プレビュー" });
    await expect(images).toHaveCount(screen === "list" ? 1 : 2);
    expect(
      await images.first().evaluate((el) => (el as HTMLImageElement).naturalWidth),
    ).toBeGreaterThan(0);
  }
  await expect(page.getByText(/サーバーに原本がない/)).toBeVisible();
  await expect(page.getByRole("button", { name: "原本を端末に保存" })).toHaveCount(0);
  await expect(page.getByText("撮影情報（EXIF）", { exact: true })).toHaveCount(0);
  await page
    .getByLabel("端末に原本を保管して追加")
    .setInputFiles({ name: "additional.png", mimeType: "image/png", buffer: photo });
  const sendAttachment = page.getByRole("button", { name: "このプレビューを送信" });
  await expect(sendAttachment).toBeVisible();
  expect(uploaded).toHaveLength(2);
  await page.reload();
  await sendAttachment.click();
  await expect(page.getByRole("img", { name: "本人の観察プレビュー" })).toHaveCount(3);
  expect(uploaded).toHaveLength(3);
  expect(f.actions).toEqual([]);
  revoked = true;
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("img")).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

test("expired missing resume requires fresh checkbox consent after reload and retains the same lost-response permit", async ({
  page,
}) => {
  const f = await setup(page),
    permits = new Map<
      string,
      {
        id: string;
        request_id: string;
        reservation_id: string;
        issued_at: string;
        expires_at: string;
      }
    >();
  let resumeCalls = 0,
    lose = true;
  await page.route("**/synthetic-media", async (route) => {
    const i = route.request().postDataJSON();
    if (i.action === "reserve") {
      const r = {
        id: crypto.randomUUID(),
        operation_id: i.operationId,
        observation_id: i.observationId,
        storage_bucket: "v2-media",
        storage_path: crypto.randomUUID(),
        expected_size_bytes: i.size,
        expected_mime_type: i.mime,
        expected_sha256: i.sha256,
        expires_at: "2000-01-01T00:00:00Z",
        state: "reserved",
      };
      f.reservations.set(i.operationId, r);
      await route.fulfill({ json: { status: "reserved", reservation: r } });
      return;
    }
    const r = f.reservations.get(i.operationId)!;
    if (
      i.action === "reconcile" &&
      !f.uploaded.has(r.storage_path as string) &&
      !f.receipts.has(i.operationId)
    ) {
      await route.fulfill({ json: { status: "expired" } });
      return;
    }
    if (i.action === "resume") {
      resumeCalls++;
      const p = permits.get(i.requestId) ?? {
        id: crypto.randomUUID(),
        request_id: i.requestId,
        reservation_id: r.id as string,
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      };
      permits.set(i.requestId, p);
      if (lose) {
        lose = false;
        await route.abort();
        return;
      }
      await route.fulfill({ json: { status: "resumable", reservation: r, permit: p } });
      return;
    }
    await route.fallback();
  });
  await save(page, "resume.jpg", "image/jpeg", Buffer.from("preserved resume original"));
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "later.mp4", "video/mp4", Buffer.from("untouched later original"));
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  const bulk = page.getByTestId("bulk-media-panel");
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  await bulk.getByRole("button", { name: "同期可能な原本をすべて選択" }).click();
  const start = async (explicit: boolean) => {
    await bulk.getByRole("button", { name: "選択した写真・動画を一括同期する" }).click();
    const checkbox = bulk.getByRole("checkbox", {
      name: "期限切れ・原本不在の場合、同じ原本を同じ保存先へ再アップロードする",
    });
    await expect(checkbox).not.toBeChecked();
    if (explicit) await checkbox.check();
    await bulk.getByRole("button", { name: "確認した対象の一括同期を開始" }).click();
  };
  await start(false);
  await expect(bulk).toContainText("結果不明・要確認の原本で一括同期を停止");
  expect(resumeCalls).toBe(0);
  expect(f.uploaded.size).toBe(0);
  await bulk.getByRole("button", { name: "選択を解除" }).click();
  await bulk.getByTestId("bulk-observation").first().getByRole("checkbox").check();
  await start(true);
  await expect(bulk).toContainText("結果不明・要確認の原本で一括同期を停止");
  expect(resumeCalls).toBe(1);
  expect(permits.size).toBe(1);
  expect(f.uploaded.size).toBe(0);
  await page.reload();
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  expect(resumeCalls).toBe(1); // no automatic admission on reload or body sync
  await bulk.getByTestId("bulk-observation").first().getByRole("checkbox").check();
  await start(true);
  await expect(bulk).toContainText("正式登録確認：1 / 1件");
  expect(resumeCalls).toBe(2);
  expect(permits.size).toBe(1);
  expect(f.uploaded.size).toBe(1);
  const history = await page.evaluate(async () => {
    const w = window as unknown as {
      vlf: { inspect(): Promise<{ captured: CapturedSync[]; blobs: unknown[] }> };
    };
    return (await w.vlf.inspect()).captured.flatMap((r) => r.media);
  });
  const completed = history.find((m) => m.receipt)!;
  expect(completed.resume_requests).toHaveLength(1);
  expect(completed.resume_requests![0].permit!.id).toBe([...permits.values()][0].id);
  expect(history.find((m) => !m.receipt)!.consented_at).toBeNull();
});

test("Home bulk export lists thirty observations, preserves same-name JPEG/MP4 bytes and manifest, and never dispatches Media", async ({
  page,
}) => {
  const f = await setup(page);
  const bytes = Buffer.from("synthetic persisted JPEG");
  const video = Buffer.from("synthetic persisted MP4");
  await save(page, "same.jpg", "image/jpeg", bytes);
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "same.mp4", "video/mp4", video);
  await page.evaluate(
    (values) =>
      (
        window as unknown as {
          vlf: { seedExportPhotos(count: number, bytes: number[]): Promise<void> };
        }
      ).vlf.seedExportPhotos(29, values),
    Array.from(bytes),
  );
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await installBulkDirectoryProbe(page);
  const bulk = page.getByTestId("bulk-media-panel");
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  await expect(bulk.getByTestId("bulk-observation")).toHaveCount(31);
  await expect(bulk).toContainText("原本：31件");
  const before = await page.evaluate(() =>
    (window as unknown as { vlf: { inspect(): Promise<unknown> } }).vlf.inspect(),
  );
  await bulk.getByRole("button", { name: "全原本とmanifestをフォルダに書き出す" }).click();
  await expect(bulk).toContainText("書込終了：31 / 31件");
  const exported = await page.evaluate(() => window.bulkDirectoryProbe);
  expect(exported.peak).toBe(1);
  const manifestEntry = Object.entries(exported.files).find(([name]) =>
    name.endsWith("/manifest.json"),
  )!;
  const manifest = JSON.parse(Buffer.from(manifestEntry[1]).toString());
  expect(manifest.external_preservation).toBe("not_confirmed");
  expect(manifest.entries).toHaveLength(31);
  for (const entry of manifest.entries) {
    const saved = Object.entries(exported.files).find(([name]) =>
      name.endsWith(`/${entry.filename}`),
    )![1];
    const original = entry.receipt.mime_type === "video/mp4" ? video : bytes;
    expect(Buffer.from(saved)).toEqual(original);
    expect(entry.receipt.size_bytes).toBe(original.length);
    expect(entry.receipt.checksum_sha256).toBe(createHash("sha256").update(original).digest("hex"));
    expect(entry.state).toBe("write_closed");
  }
  expect(
    await page.evaluate(() =>
      (window as unknown as { vlf: { inspect(): Promise<unknown> } }).vlf.inspect(),
    ),
  ).toEqual(before);
  expect(f.actions).toEqual([]);
});

test("Home bulk Media confirms once, sends exact selected links across observations and cannot resend finalized Media", async ({
  page,
}) => {
  const f = await setup(page);
  for (const [i, mime] of ["image/jpeg", "video/mp4", "image/jpeg"].entries()) {
    if (i) await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
    await save(page, `media-${i}`, mime, Buffer.from(`original-${i}`));
  }
  expect(f.actions).toEqual([]);
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  const bulk = page.getByTestId("bulk-media-panel");
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  const rows = bulk.getByTestId("bulk-observation");
  await expect(rows).toHaveCount(3);
  await rows.nth(0).getByRole("checkbox").check();
  await rows.nth(1).getByRole("checkbox").check();
  await bulk.getByRole("button", { name: "選択した写真・動画を一括同期する" }).click();
  await expect(bulk.getByRole("alertdialog")).toContainText("2観察の選択原本2件");
  await bulk.getByRole("alertdialog").scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath("bulk-sync-confirmation.png") });
  expect(f.actions).toEqual([]);
  await bulk.getByRole("button", { name: "確認した対象の一括同期を開始" }).click();
  await expect(bulk).toContainText("正式登録確認：2 / 2件");
  await expect(rows.nth(0).getByRole("checkbox")).toBeDisabled();
  await expect(rows.nth(1).getByRole("checkbox")).toBeDisabled();
  await expect(rows.nth(2).getByRole("checkbox")).not.toBeChecked();
  expect(Array.from(f.uploaded.values()).map((b) => b.toString())).toEqual([
    "original-0",
    "original-1",
  ]);
  expect(f.reservations.size).toBe(2);
  const snapshot = await page.evaluate(() =>
    (
      window as unknown as { vlf: { inspect(): Promise<{ captured: CapturedSync[] }> } }
    ).vlf.inspect(),
  );
  expect(snapshot.captured.filter((r) => r.media[0].receipt)).toHaveLength(2);
  expect(
    snapshot.captured.find((r) => r.media[0].original.original_filename === "media-2")!.media[0]
      .consented_at,
  ).toBeNull();
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await expect(bulk).not.toContainText("media-0");
  expect(f.reservations.size).toBe(2);
});

test("Home bulk unknown result stops later observations; reload reconciles the same operation and exports unsupported-browser manifest only", async ({
  page,
}) => {
  const f = await setup(page, true);
  await save(page, "first.jpg", "image/jpeg", Buffer.from("first"));
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "second.mp4", "video/mp4", Buffer.from("second"));
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  const bulk = page.getByTestId("bulk-media-panel");
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  await bulk.getByRole("button", { name: "同期可能な原本をすべて選択" }).click();
  await bulk.getByRole("button", { name: "選択した写真・動画を一括同期する" }).click();
  await bulk.getByRole("button", { name: "確認した対象の一括同期を開始" }).click();
  await expect(bulk).toContainText("結果不明・要確認の原本で一括同期を停止");
  expect(f.reservations.size).toBe(1);
  expect(f.uploaded.size).toBe(1);
  const operation = Array.from(f.reservations.keys())[0];
  await page.reload();
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  await expect(bulk).toContainText("中断・結果不明");
  const before = f.actions.length;
  await page.evaluate(() => Object.assign(window, { showDirectoryPicker: undefined }));
  // A metadata reload causes feature detection to reflect this unsupported browser.
  await bulk.getByRole("button", { name: "一括操作の一覧を読み直す" }).click();
  const download = page.waitForEvent("download");
  await bulk.getByRole("button", { name: "個別書き出し用manifestを保存する" }).click();
  const manifest = JSON.parse(await readFile((await (await download).path())!, "utf8"));
  expect(manifest.external_preservation).toBe("not_confirmed");
  expect(f.actions).toHaveLength(before);
  await bulk.getByRole("button", { name: "未送信の原本だけを選択" }).click();
  await expect(bulk).toContainText("選択：1件");
  await bulk.getByRole("button", { name: "選択した写真・動画を一括同期する" }).click();
  await bulk.getByRole("button", { name: "確認した対象の一括同期を開始" }).click();
  await expect(bulk).toContainText("正式登録確認：1 / 1件");
  await expect(bulk).toContainText("中断・結果不明");
  expect(f.reservations.size).toBe(2);
  expect(f.uploaded.size).toBe(2);
  expect(f.actions.slice(before).filter((a) => a === "reserve")).toHaveLength(1);
  await bulk.getByRole("button", { name: "同期可能な原本をすべて選択" }).click();
  await bulk.getByRole("button", { name: "選択した写真・動画を一括同期する" }).click();
  await bulk.getByRole("button", { name: "確認した対象の一括同期を開始" }).click();
  await expect(bulk).toContainText("正式登録確認：1 / 1件");
  expect(f.reservations.has(operation)).toBe(true);
  expect(f.reservations.size).toBe(2);
  expect(f.uploaded.size).toBe(2);
});

test("Home bulk destination failure and binding loss keep incomplete manifest and Vault originals intact", async ({
  page,
}) => {
  const f = await setup(page);
  await save(page, "first.jpg", "image/jpeg", Buffer.from("one"));
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "second.mp4", "video/mp4", Buffer.from("two"));
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await installBulkDirectoryProbe(page);
  const bulk = page.getByTestId("bulk-media-panel");
  await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
  const before = await page.evaluate(() =>
    (window as unknown as { vlf: { inspect(): Promise<unknown> } }).vlf.inspect(),
  );
  await page.evaluate(() => {
    window.bulkDirectoryProbe.failAt = 4;
  });
  await bulk.getByRole("button", { name: "全原本とmanifestをフォルダに書き出す" }).click();
  await expect(bulk).toContainText("書き出しは中止・失敗・結果未確認");
  const state = await page.evaluate(() => window.bulkDirectoryProbe);
  const manifest = JSON.parse(
    Buffer.from(
      Object.entries(state.files).find(([name]) => name.endsWith("/manifest.json"))![1],
    ).toString(),
  );
  expect(manifest.entries.map((e: { state: string }) => e.state)).toEqual([
    "write_closed",
    "not_confirmed",
  ]);
  expect(
    await page.evaluate(() =>
      (window as unknown as { vlf: { inspect(): Promise<unknown> } }).vlf.inspect(),
    ),
  ).toEqual(before);
  await page.evaluate(() => {
    const p = window.bulkDirectoryProbe;
    p.failAt = 0;
    p.holdAt = p.writes + 2;
  });
  await bulk.getByRole("button", { name: "全原本とmanifestをフォルダに書き出す" }).click();
  await expect.poll(() => page.evaluate(() => !!window.bulkDirectoryProbe.release)).toBe(true);
  await page.getByRole("button", { name: "Synthetic auth expiry" }).click();
  await expect(page.getByTestId("captured-records")).toHaveCount(0);
  await page.evaluate(() => window.bulkDirectoryProbe.release?.());
  await expect.poll(() => page.evaluate(() => window.bulkDirectoryProbe.active)).toBe(0);
  expect(f.actions).toEqual([]);
});

test("visible thumbnails select the exact link operations across two observations; finalized originals cannot be resent", async ({
  page,
}) => {
  await installPreviewProbe(page);
  const f = await setup(page);
  const photos = (
    await page.evaluate(async () => {
      const result: number[][] = [];
      for (const color of ["red", "green", "blue"]) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 16;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 16, 16);
        const blob = await new Promise<Blob>((resolve) =>
          canvas.toBlob((b) => resolve(b!), "image/jpeg"),
        );
        result.push(Array.from(new Uint8Array(await blob.arrayBuffer())));
      }
      return result;
    })
  ).map((bytes) => Buffer.from(bytes));
  for (const [i, bytes] of photos.slice(0, 2).entries()) {
    await expect(page.getByLabel("写真を撮る", { exact: true })).toBeEnabled();
    await page
      .getByLabel("写真を撮る", { exact: true })
      .setInputFiles({ name: `first-${i}.jpg`, mimeType: "image/jpeg", buffer: bytes });
    await expect(page.getByTestId("capture-entries").locator("li").nth(i)).toContainText(
      "関連付け済み",
    );
  }
  await page.getByTestId("save-observation").click();
  const panel = page.getByTestId("split-sync-panel").first();
  await expect(panel).toContainText("本文同期済み");
  for (const row of await panel.locator("li").all()) {
    await row.getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
    await expect(row.getByAltText("写真の縮小表示")).toBeVisible();
  }
  expect(f.actions).toEqual([]);
  const records = () =>
    page.evaluate(
      async () =>
        (
          await (
            window as unknown as { vlf: { inspect(): Promise<{ captured: CapturedSync[] }> } }
          ).vlf.inspect()
        ).captured,
    );
  const initial = (await records())[0];
  const chosen = initial.media.find((m) => m.original.original_filename === "first-1.jpg")!;
  await panel.locator("li").first().getByRole("checkbox").uncheck();
  await panel
    .locator("li")
    .last()
    .screenshot({ path: test.info().outputPath("sync-preview.png") });
  await consent(panel);
  await expect(panel).toContainText("正式登録済み：1件");
  expect(
    (await records())[0].media
      .filter((m) => m.consented_at !== null)
      .map((m) => m.link_operation_id),
  ).toEqual([chosen.link_operation_id]);
  expect([...f.uploaded.values()]).toEqual([photos[1]]);
  await expect(panel.locator("li").last().getByRole("checkbox")).toBeDisabled();
  await expect(panel.locator("li").last().getByRole("checkbox")).not.toBeChecked();
  await panel.locator("li").first().getByRole("checkbox").check();
  await consent(panel);
  await expect(panel).toContainText("正式登録済み：2件");
  expect([...f.uploaded.values()]).toEqual([photos[1], photos[0]]);
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "second.jpg", "image/jpeg", photos[2]);
  const next = page.getByTestId("split-sync-panel").last();
  await next.getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect(next.getByAltText("写真の縮小表示")).toBeVisible();
  await expect(next).toContainText("second.jpg");
  await expect(next).not.toContainText("first-1.jpg");
  expect(f.uploaded.size).toBe(2);
  await consent(next);
  await expect(next).toContainText("正式登録済み：1件");
  expect([...f.uploaded.values()]).toEqual([photos[1], photos[0], photos[2]]);
  expect(new Set([...f.reservations.values()].map((r) => r.observation_id)).size).toBe(2);
  await next.getByTestId("vault-media-preview").scrollIntoViewIfNeeded();
  await expect(next.getByAltText("写真の縮小表示")).toBeVisible();
  const oldUrl = await next.getByAltText("写真の縮小表示").getAttribute("src");
  await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .find((b) => b.textContent === "Leave recording / Home")!
      .click(),
  );
  await expect.poll(async () => (await previewProbe(page)).revoked).toContain(oldUrl);
  expect(f.uploaded.size).toBe(3);
  expect(f.errors).toEqual([]);
});

test("body auto sync precedes explicit mixed Media; restart restores state; two observations never mix", async ({
  page,
}) => {
  const f = await setup(page);
  const a = Buffer.from("JPEG original A"),
    b = Buffer.from("MP4 original B");
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "a.jpg", mimeType: "image/jpeg", buffer: a });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await expect(page.getByLabel("動画を撮る", { exact: true })).toBeEnabled();
  await page
    .getByLabel("動画を撮る", { exact: true })
    .setInputFiles({ name: "a.mp4", mimeType: "video/mp4", buffer: b });
  await expect(page.getByTestId("capture-entries").locator("li")).toHaveCount(2);
  await expect(page.getByTestId("capture-entries").locator("li").last()).toContainText(
    "関連付け済み",
  );
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
  expect(f.actions).toEqual([]);
  await page.reload();
  const panel = page.getByTestId("split-sync-panel").first();
  await expect(panel).toContainText("未送信");
  expect(f.actions).toEqual([]);
  await page.getByRole("button", { name: "写真・動画を同期する", exact: true }).click();
  expect(f.actions).toEqual([]);
  await page.getByRole("button", { name: "選択した原本の同期を開始", exact: true }).click();
  await expect(panel).toContainText("正式登録済み：2件");
  expect([...f.uploaded.values()]).toEqual([a, b]);
  expect(f.parents.size).toBe(1);
  await save(page, "second.jpg", "image/jpeg", Buffer.from("second original"));
  await expect(page.getByTestId("split-sync-panel").last()).toContainText("未送信");
  expect(f.uploaded.size).toBe(2);
  expect(f.parents.size).toBe(2);
  await consent(page.getByTestId("split-sync-panel").last());
  await expect(page.getByTestId("split-sync-panel").last()).toContainText("正式登録済み：1件");
  expect(new Set([...f.reservations.values()].map((r) => r.observation_id)).size).toBe(2);
  await page.reload();
  await expect(page.getByTestId("split-sync-panel").first()).toContainText("正式登録済み：2件");
  expect(f.uploaded.size).toBe(3);
  expect(f.errors).toEqual([]);
});
test("unknown finalize reload requires another explicit action; same reservation reconciles without second upload", async ({
  page,
}) => {
  const f = await setup(page, true);
  await save(page, "clip.mp4", "video/mp4", Buffer.from("MP4 original"));
  await consent(page.getByTestId("split-sync-panel"));
  await expect(page.getByTestId("split-sync-panel")).toContainText("中断・結果不明");
  const before = [...f.actions];
  await page.reload();
  await expect(page.getByTestId("split-sync-panel")).toContainText("中断・結果不明");
  expect(f.actions).toEqual(before);
  await consent(page.getByTestId("split-sync-panel"));
  await expect(page.getByTestId("split-sync-panel")).toContainText("正式登録済み：1件");
  expect(f.reservations.size).toBe(1);
  expect(f.actions.filter((x) => x === "upload")).toHaveLength(1);
  expect(f.errors).toEqual([]);
});
test("Auth expiry hides originals and cannot dispatch pending Media", async ({ page }) => {
  const f = await setup(page);
  await save(page, "private.jpg", "image/jpeg", Buffer.from("private original"));
  await page.getByRole("button", { name: "Synthetic auth expiry" }).click();
  await expect(page.getByTestId("split-sync-panel")).toHaveCount(0);
  expect(f.actions).toEqual([]);
});
test("offline local commit shows preserved unsent media, then connection starts body only", async ({
  page,
  context,
}) => {
  const f = await setup(page);
  await context.setOffline(true);
  await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
    name: "offline.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from("offline original"),
  });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  const panel = page.getByTestId("split-sync-panel");
  await expect(panel).toContainText("同期待ち");
  await expect(panel).toContainText("未送信");
  expect(f.parents.size).toBe(0);
  expect(f.actions).toEqual([]);
  await context.setOffline(false);
  await expect(panel).toContainText("本文同期済み");
  expect(f.actions).toEqual([]);
});
test("foreground Home worker syncs pending body after recording UI unmounts, without any Media", async ({
  page,
  context,
}) => {
  const f = await setup(page);
  await context.setOffline(true);
  await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
    name: "home.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from("home original"),
  });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("同期待ち");
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await expect(page.getByText("Home fixture", { exact: true })).toBeVisible();
  await context.setOffline(false);
  await expect.poll(() => f.parents.size).toBe(1);
  expect(f.actions).toEqual([]);
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
  expect(f.actions).toEqual([]);
});
test("missing persisted Blob removes stale saved labels and refuses all Media requests", async ({
  page,
}) => {
  const f = await setup(page);
  await save(page, "lost.jpg", "image/jpeg", Buffer.from("lost original"));
  await page.evaluate(async () => {
    const [record] = await indexedDB.databases();
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(record.name!);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction("original_blobs", "readwrite");
      tx.objectStore("original_blobs").clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    database.close();
  });
  await consent(page.getByTestId("split-sync-panel"));
  await expect(page.getByTestId("split-sync-panel")).toContainText("保存状況を確認できません");
  await expect(page.getByTestId("split-sync-panel")).not.toContainText("アプリ内に保管済み");
  expect(f.actions).toEqual([]);
});
test("Home keeps local observations visible with truthful refusal after Session/contributor loss", async ({
  page,
  context,
}) => {
  const f = await setup(page);
  await context.setOffline(true);
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "refused.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.from("refused original"),
  });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("同期待ち");
  f.refuse();
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await context.setOffline(false);
  await expect(page.getByTestId("captured-records")).toContainText("サーバーの受領結果は未確認");
  expect(f.actions).toEqual([]);
  expect(f.parents.size).toBe(0);
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await expect(page.getByTestId("captured-records")).not.toContainText("refused.mp4");
});
test("SHA mismatch fails closed and cannot retain a verified preservation label", async ({
  page,
}) => {
  const f = await setup(page);
  await save(page, "mismatch.jpg", "image/jpeg", Buffer.from("original bytes"));
  await page.evaluate(async () => {
    const [record] = await indexedDB.databases();
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(record.name!);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction("original_blobs", "readwrite"),
        store = tx.objectStore("original_blobs"),
        r = store.getAll();
      r.onsuccess = () => {
        const binary = r.result[0];
        store.put({
          ...binary,
          blob: new Blob([new Uint8Array(binary.blob.size).fill(88)], { type: binary.blob.type }),
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    database.close();
  });
  await consent(page.getByTestId("split-sync-panel"));
  await expect(page.getByTestId("split-sync-panel")).toContainText("保管状況は要確認");
  await expect(page.getByTestId("split-sync-panel")).not.toContainText("アプリ内に保管済み");
  expect(f.actions).toEqual([]);
});
test("Home exports receipt-matching original despite refused posting, then records explicit external confirmation", async ({
  page,
  context,
}) => {
  const f = await setup(page);
  const bytes = Buffer.from("backup original");
  await context.setOffline(true);
  await page
    .getByLabel("写真を撮る", { exact: true })
    .setInputFiles({ name: "backup.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("同期待ち");
  f.refuse();
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await context.setOffline(false);
  const panel = page.getByTestId("split-sync-panel");
  await expect(panel).toContainText("サーバーの受領結果は未確認");
  await expect(panel).toContainText("未送信");
  const download = page.waitForEvent("download");
  await panel.getByRole("button", { name: "この原本を書き出す", exact: true }).click();
  expect(await readFile((await (await download).path())!)).toEqual(bytes);
  await expect(panel).toContainText("端末外保存未確認");
  await panel.getByRole("button", { name: "書出し先で原本の保存を確認した", exact: true }).click();
  await expect(panel).toContainText("本人が保存を確認済み");
  expect(f.actions).toEqual([]);
});
test("unreadable persisted bytes refuse dispatch and remove the preservation success label", async ({
  page,
}) => {
  const f = await setup(page);
  await save(page, "unreadable.jpg", "image/jpeg", Buffer.from("unreadable original"));
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.type === "image/jpeg")
        return Promise.reject(new DOMException("synthetic read failure", "NotReadableError"));
      return read.call(this);
    };
  });
  await consent(page.getByTestId("split-sync-panel"));
  await expect(page.getByTestId("split-sync-panel")).toContainText("保管状況は要確認");
  expect(f.actions).toEqual([]);
});
test("delayed preceding body survives saving the next observation and refreshed link arrays", async ({
  page,
}) => {
  const f = await setup(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const requestStarted = new Promise<void>((resolve) => (entered = resolve));
  let first = true;
  await page.route("**/synthetic-vlf-body", async (route) => {
    const input = route.request().postDataJSON();
    let id = f.parents.get(input.payload.client_sync_id);
    if (!id) {
      id = crypto.randomUUID();
      f.parents.set(input.payload.client_sync_id, id);
    }
    if (first) {
      first = false;
      entered();
      await gate;
    }
    await route.fulfill({ json: { ok: true, id } });
  });
  try {
    await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
      name: "preceding.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.from("preceding original"),
    });
    await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
    await page.getByTestId("save-observation").click();
    await requestStarted;
    await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
    await page.locator("form details summary").click();
    await page
      .locator('[name="notes"]')
      .fill("next observation while previous response is pending");
    await page.getByTestId("save-observation").click();
    await expect(page.getByTestId("split-sync-panel")).toHaveCount(2);
    release();
    await expect(page.getByTestId("split-sync-panel").first()).toContainText("本文同期済み");
    await expect(page.getByTestId("split-sync-panel").last()).toContainText("本文同期済み");
    expect(f.parents.size).toBe(2);
    expect(f.actions).toEqual([]);
  } finally {
    release();
  }
});
async function bodyEvidence(page: Page) {
  return page.evaluate(async () => {
    const fixture = window as unknown as {
      vlf: {
        inspect(): Promise<{
          captured: Array<{
            observation_local_id: string;
            observation_server_id: string | null;
            body_state: string;
          }>;
        }>;
      };
    };
    return (await fixture.vlf.inspect()).captured.map((r) => ({
      local: r.observation_local_id,
      server: r.observation_server_id,
      state: r.body_state,
    }));
  });
}
for (const loss of ["UNAVAILABLE", "response-lost"] as const) {
  test(`${loss} after receipt stays uncertain, then restart reconciles the same client_sync_id`, async ({
    page,
  }) => {
    const f = await setup(page),
      ids: string[] = [];
    let recover = false;
    await page.route("**/synthetic-vlf-body", async (route) => {
      const { payload } = route.request().postDataJSON();
      ids.push(payload.client_sync_id);
      const id = f.parents.get(payload.client_sync_id) ?? crypto.randomUUID();
      f.parents.set(payload.client_sync_id, id);
      if (!recover) {
        if (loss === "response-lost") await route.abort();
        else await route.fulfill({ json: { ok: false, reason: "UNAVAILABLE" } });
        return;
      }
      await route.fulfill({ json: { ok: true, id } });
    });
    await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
      name: "uncertain.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.from("uncertain preserved original"),
    });
    await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
    await page.getByTestId("save-observation").click();
    await expect(page.getByTestId("split-sync-panel")).toContainText("受領結果は未確認");
    const before = await bodyEvidence(page);
    expect(before).toHaveLength(1);
    expect(before[0].state).toBe("uncertain");
    expect(f.parents.size).toBe(1);
    expect(f.actions).toEqual([]);
    recover = true;
    await page.reload();
    await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
    const after = await bodyEvidence(page);
    expect(after[0]).toEqual({
      local: before[0].local,
      server: f.parents.get(before[0].local),
      state: "synced",
    });
    expect(new Set(ids).size).toBe(1);
    expect(f.parents.size).toBe(1);
    expect(f.actions).toEqual([]);
  });
}
test("definite payload conflict is durably refused, independently of unknown receipt", async ({
  page,
}) => {
  const f = await setup(page);
  await page.route("**/synthetic-vlf-body", (route) =>
    route.fulfill({ json: { ok: false, reason: "CONFLICT" } }),
  );
  await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
    name: "conflict.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from("conflict preserved original"),
  });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("登録済みの内容と一致しない");
  expect((await bodyEvidence(page))[0].state).toBe("refused");
  expect(f.actions).toEqual([]);
});

test("Home diagnostic distinguishes VLF and held R3 without writes or network, survives restart and hides the old binding", async ({
  page,
}) => {
  const f = await setup(page);
  await page.getByLabel("写真を撮る", { exact: true }).setInputFiles({
    name: "unknown.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from("unique unnamed original"),
  });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
  await page.evaluate(() =>
    (window as unknown as { vlf: { diagnosticHold(): void } }).vlf.diagnosticHold(),
  );
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  const panel = page.getByTestId("local-observation-diagnostics");
  await panel.locator("summary").click();
  const inspect = () =>
    page.evaluate(() =>
      (window as unknown as { vlf: { inspect(): Promise<unknown> } }).vlf.inspect(),
    );
  const before = await inspect();
  const requests: string[] = [];
  const observe = (request: import("@playwright/test").Request) => requests.push(request.url());
  page.on("request", observe);
  await panel.getByRole("button", { name: "保存元と状態を読み取る" }).click();
  await expect(panel.getByTestId("local-observation-record")).toHaveCount(2);
  await expect(panel).toContainText("v2 / VLF・端末DBとVault");
  await expect(panel).toContainText("旧R3・このタブの保留journal");
  await expect(panel).toContainText("synced");
  await expect(panel).toContainText("キーあり・バイト未検証");
  await expect(panel).toContainText("journalでは判定不可");
  await expect(panel).not.toContainText("private held photo.jpg");
  expect(await inspect()).toEqual(before);
  expect(requests).toEqual([]);
  page.off("request", observe);
  expect(f.actions).toEqual([]);
  await page.reload();
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await panel.locator("summary").click();
  await expect(panel.getByTestId("local-observation-record")).toHaveCount(0);
  await panel.getByRole("button", { name: "保存元と状態を読み取る" }).click();
  await expect(panel.getByTestId("local-observation-record")).toHaveCount(2);
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await expect(panel.getByTestId("local-observation-record")).toHaveCount(0);
  await panel.getByRole("button", { name: "保存元と状態を読み取る" }).click();
  await expect(panel).toContainText("今回読み取れた範囲に観察はありません");
  expect(f.parents.size).toBe(1);
  expect(f.actions).toEqual([]);
});

test.describe("owner-scoped discard in an emulated iPhone browser (not physical iPhone acceptance)", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
  });
  type Harness = {
    vlf: {
      enableDiscard(): Promise<void>;
      snapshot(): Promise<{
        drafts: {
          draft: {
            draft_id: string;
            installation_id: string;
            auth_context_id: string;
            participant_id: string;
            binding_id: string;
            binding_epoch: number;
            auth_kind: string;
          };
        }[];
      }>;
      terminal(): Promise<{ operation_id: string; phase: string }[]>;
    };
  };
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN1sAAAAASUVORK5CYII=",
    "base64",
  );
  async function openDiscard(page: Page) {
    await page.evaluate(() => (window as unknown as Harness).vlf.enableDiscard());
    await page.getByRole("button", { name: "Leave recording / Home" }).click();
    const panel = page.getByTestId("local-observation-diagnostics");
    await panel.locator("summary").click();
    await panel.getByRole("button", { name: "保存元と状態を読み取る" }).click();
    const target = panel.getByRole("region", { name: "この端末のコピーを削除", exact: true });
    await target
      .getByRole("group", { name: "テスト記録の選択" })
      .getByRole("checkbox")
      .first()
      .check();
    await target.getByRole("button", { name: /件をテスト対象として削除を確認/ }).click();
    await expect(target).toContainText("削除プレビュー");
    return { panel, target };
  }
  async function confirmFirst(target: ReturnType<Page["locator"]>) {
    await target.getByRole("checkbox", { name: /他のブラウザタブ/ }).check();
    await target.getByRole("checkbox", { name: /選択した対象と件数/ }).check();
    await target.getByRole("button", { name: "内容を確認して最終確認へ" }).click();
  }
  test("one confirmation removes two selected finalized copies from a mixed Survey and bulk sync never re-sends them", async ({
    page,
  }) => {
    const f = await setup(page);
    for (const name of ["synthetic test one", "synthetic test two", "synthetic field survivor"]) {
      await page.locator('[name="current_vernacular_name"]').fill(name);
      await save(page, "synthetic.png", "image/png", png);
      await consent(page.getByTestId("split-sync-panel").last());
      await expect(page.getByTestId("split-sync-panel").last()).toContainText(
        "正式登録済み：1件 ／ 正式登録未確認：0件",
      );
      if (name !== "synthetic field survivor")
        await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
    }
    const before = {
      parents: [...f.parents.entries()],
      receipts: [...f.receipts.entries()],
      actions: [...f.actions],
    };
    await page.evaluate(() => (window as unknown as Harness).vlf.enableDiscard());
    await page.getByRole("button", { name: "Leave recording / Home" }).click();
    const panel = page.getByTestId("local-observation-diagnostics");
    await panel.locator("summary").click();
    await panel.getByRole("button", { name: "保存元と状態を読み取る" }).click();
    const target = panel.getByRole("region", { name: "この端末のコピーを削除", exact: true });
    const choices = target.getByRole("group", { name: "テスト記録の選択" });
    await expect(choices.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await choices.getByRole("checkbox", { name: /synthetic test one/ }).check();
    await choices.getByRole("checkbox", { name: /synthetic test two/ }).check();
    await expect(
      choices.getByRole("checkbox", { name: /synthetic field survivor/ }),
    ).not.toBeChecked();
    await target.getByRole("button", { name: "選択した2件をテスト対象として削除を確認" }).click();
    await expect(target).toContainText("削除候補 2件");
    await confirmFirst(target);
    await target.getByRole("button", { name: "選択した端末内コピーの削除を確定" }).click();
    await expect(target.getByTestId("discard-result").filter({ hasText: "削除済み" })).toHaveCount(
      2,
    );
    await expect(panel.getByTestId("local-observation-record")).toHaveCount(1);
    const config = await page.evaluate(
      () => (window as unknown as { syntheticDiscardTargets: string }).syntheticDiscardTargets,
    );
    await page.reload();
    await page.evaluate(
      (value) => Object.assign(window, { syntheticDiscardTargets: value }),
      config,
    );
    expect(
      (await page.evaluate(() => (window as unknown as Harness).vlf.snapshot())).drafts,
    ).toHaveLength(1);
    await page.getByRole("button", { name: "Leave recording / Home" }).click();
    const bulk = page.getByTestId("bulk-media-panel");
    await bulk.getByRole("button", { name: "一括操作の対象を確認する" }).click();
    await expect(bulk.getByTestId("bulk-observation")).toHaveCount(1);
    await expect(bulk).toContainText("synthetic field survivor");
    await bulk.getByRole("button", { name: "同期可能な原本をすべて選択" }).click();
    expect([...f.parents.entries()]).toEqual(before.parents);
    expect([...f.receipts.entries()]).toEqual(before.receipts);
    expect(f.actions).toEqual(before.actions);
    expect(f.errors).toEqual([]);
  });
  for (const state of ["zero", "editing", "saved"] as const) {
    test(`two-stage ${state} discard is target-only, survives reload, allows fresh save and no implicit Media upload`, async ({
      page,
    }) => {
      const f = await setup(page);
      await page.locator('[name="current_vernacular_name"]').fill("synthetic discard target");
      if (state !== "zero") {
        await page
          .getByLabel("写真を撮る", { exact: true })
          .setInputFiles({ name: "synthetic.png", mimeType: "image/png", buffer: png });
        await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
      }
      if (state !== "editing") {
        await page.getByTestId("save-observation").click();
        await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
      }
      const beforeParents = [...f.parents.entries()];
      const { target, panel } = await openDiscard(page);
      await expect(target.getByRole("button", { name: "内容を確認して最終確認へ" })).toBeDisabled();
      await expect(
        target.getByRole("button", { name: "選択した端末内コピーの削除を確定" }),
      ).toHaveCount(0);
      await confirmFirst(target);
      await expect
        .poll(() => page.evaluate(() => (window as unknown as Harness).vlf.terminal()))
        .toEqual([]);
      await target.getByRole("button", { name: "選択した端末内コピーの削除を確定" }).click();
      await expect(panel).toContainText("削除済み");
      await expect(panel.getByTestId("local-observation-record")).toHaveCount(0);
      const operation = await page.evaluate(() => (window as unknown as Harness).vlf.terminal());
      expect(operation).toHaveLength(1);
      expect(operation[0].phase).toBe("committed");
      expect([...f.parents.entries()]).toEqual(beforeParents);
      expect(f.actions).toEqual([]);
      const targetConfig = await page.evaluate(
        () => (window as unknown as { syntheticDiscardTargets: string }).syntheticDiscardTargets,
      );
      await page.reload();
      await page.evaluate(
        (config) => Object.assign(window, { syntheticDiscardTargets: config }),
        targetConfig,
      );
      expect(
        (await page.evaluate(() => (window as unknown as Harness).vlf.snapshot())).drafts,
      ).toHaveLength(0);
      await page.getByRole("button", { name: "Leave recording / Home" }).click();
      await panel.locator("summary").click();
      await panel.getByRole("button", { name: "保存元と状態を読み取る" }).click();
      await expect(panel).toContainText("確定を読取照合済み・最小来歴保持");
      await expect(panel.getByTestId("local-observation-record")).toHaveCount(0);
      await page.getByRole("button", { name: "Leave recording / Home" }).click();
      await page.locator('[name="current_vernacular_name"]').fill("synthetic next one");
      await page.getByTestId("save-observation").click();
      await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
      await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
      await page.locator('[name="current_vernacular_name"]').fill("synthetic next two");
      await page.getByTestId("save-observation").click();
      await expect(page.getByTestId("split-sync-panel")).toHaveCount(2);
      await expect(page.getByTestId("split-sync-panel").last()).toContainText("本文同期済み");
      expect(
        (await page.evaluate(() => (window as unknown as Harness).vlf.terminal()))[0].operation_id,
      ).toBe(operation[0].operation_id);
      expect(f.actions).toEqual([]);
      expect(f.errors).toEqual([]);
    });
  }
  test("another current tab holding the sync lock blocks deletion; read-only resolution precedes explicit retry", async ({
    page,
    context,
  }) => {
    await setup(page);
    await page.locator('[name="current_vernacular_name"]').fill("synthetic lock target");
    await page.getByTestId("save-observation").click();
    await expect(page.getByTestId("split-sync-panel")).toContainText("本文同期済み");
    const { target } = await openDiscard(page);
    const d = (await page.evaluate(() => (window as unknown as Harness).vlf.snapshot())).drafts[0]
      .draft;
    const other = await context.newPage();
    await other.goto(origin);
    const lockName = `satoyama-vlf-sync:${d.installation_id}:${d.auth_context_id}:${d.participant_id}:${d.binding_id}:${d.binding_epoch}:${d.auth_kind}:${d.draft_id}`;
    await other.evaluate(
      (name) =>
        new Promise<void>((entered) => {
          void navigator.locks.request(name, async () => {
            entered();
            await new Promise<void>((release) =>
              Object.assign(window, { releaseDiscardLock: release }),
            );
          });
        }),
      lockName,
    );
    await confirmFirst(target);
    await target.getByRole("button", { name: "選択した端末内コピーの削除を確定" }).click();
    await expect(target).toContainText("停止・この記録は削除未確定");
    expect(await page.evaluate(() => (window as unknown as Harness).vlf.terminal())).toEqual([]);
    await expect(target.getByRole("button", { name: "内容を確認して最終確認へ" })).toHaveCount(0);
    await target.getByRole("button", { name: "同じ削除操作の状態を照合" }).click();
    await expect(target).toContainText("この操作の準備記録はありません");
    await other.evaluate(() =>
      (window as unknown as { releaseDiscardLock(): void }).releaseDiscardLock(),
    );
    await other.close();
    await target.getByRole("button", { name: "対象を再読取・選び直す" }).click();
    await expect(
      target.getByRole("group", { name: "テスト記録の選択" }).getByRole("checkbox").first(),
    ).not.toBeChecked();
    await target
      .getByRole("group", { name: "テスト記録の選択" })
      .getByRole("checkbox")
      .first()
      .check();
    await target.getByRole("button", { name: /件をテスト対象として削除を確認/ }).click();
    await confirmFirst(target);
    await target.getByRole("button", { name: "選択した端末内コピーの削除を確定" }).click();
    await expect(page.getByTestId("local-observation-diagnostics")).toContainText("削除済み");
  });
  test("failed visual preview and binding change never grant final deletion", async ({ page }) => {
    await setup(page);
    await save(page, "invalid.jpg", "image/jpeg", Buffer.from("synthetic non-image bytes"));
    const { target, panel } = await openDiscard(page);
    await expect(target).toContainText("原本を表示できません");
    await expect(target).toContainText("停止 1件");
    await expect(target.getByRole("button", { name: "内容を確認して最終確認へ" })).toHaveCount(0);
    await panel.locator("summary").click();
    await page.getByRole("button", { name: "Synthetic binding change" }).click();
    await panel.locator("summary").click();
    await expect(panel.getByTestId("local-observation-record")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as Harness).vlf.terminal())).toEqual([]);
  });
});

test("Home Vault folder backup resumes only missing originals and reuses the same external copy for B and L2", async ({
  page,
}) => {
  const synthetic = await setup(page);
  const photo = await readFile("public/icons/icon-192.png");
  const video = Buffer.from("unsubmitted Vault original");
  const survey = "00000000-0000-4000-8000-000000000005";
  await save(page, "leaf.png", "image/png", photo);
  const sync = page.getByTestId("split-sync-panel").last();
  await consent(sync);
  await expect(sync).toContainText("正式登録済み：1件");
  const [[clientId, observation]] = synthetic.parents;
  const [{ media_asset_id: mediaId }] = synthetic.receipts.values();
  await page.route("**/synthetic-custody-observation?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    const row = {
      id: observation,
      survey_id: survey,
      client_sync_id: clientId,
      creator_participant_id: query.get("creator_participant_id"),
      current_vernacular_name: "端末の写真",
    };
    return route.fulfill({ json: query.has("list") ? [row] : row });
  });
  await page.route("**/api/media/observation-list?detail=1", (route) =>
    route.fulfill({
      json: {
        detail: [
          {
            id: observation,
            entries: [
              {
                media_asset_id: mediaId,
                observation_id: observation,
                media_type: "image",
                media_role: "original",
                display_order: 0,
              },
            ],
            derivatives: [{ id: mediaId, decision: "none", filename: null }],
          },
        ],
      },
    }),
  );
  let serverInventory = 0;
  await page.route("**/api/media/original-custody?*", (route) => {
    serverInventory++;
    return route.fulfill({
      json: {
        rows: [
          {
            id: mediaId,
            survey,
            observation,
            label: "サーバーの写真",
            observedAt: "2026-11-08T06:30:00Z",
            lineage: "native",
            availability: "catalog_present",
            name: "leaf.png",
            mime: "image/png",
            size: photo.length,
            sha256: createHash("sha256").update(photo).digest("hex"),
            derivatives: [],
            holds: [],
            metadata: null,
          },
        ],
        next: null,
      },
    });
  });
  let originalGets = 0;
  await page.route("**/api/media/*/delivery?class=original", (route) => {
    originalGets++;
    return route.abort();
  });

  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  synthetic.refuse();
  await page.getByLabel("動画を撮る", { exact: true }).setInputFiles({
    name: "unsent.mp4",
    mimeType: "video/mp4",
    buffer: video,
  });
  await expect(page.getByTestId("capture-entries")).toContainText("関連付け済み");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("split-sync-panel")).toHaveCount(1);
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  const home = page.getByRole("region", { name: "Vault原本の外部保全" });
  const opened = home.getByRole("button", { name: "Vault原本の一括保存・照合を開く" });
  await installBulkDirectoryProbe(page);
  await opened.click();
  const summary = (label: string) =>
    home.getByText(label, { exact: true }).locator("xpath=following-sibling::dd[1]");
  await expect(summary("Vault原本")).toContainText("2件");
  await page.evaluate(() => {
    window.bulkDirectoryProbe.holdAt = 2;
  });
  await home.getByRole("button", { name: "Vault原本をすべて一括保存" }).click();
  await expect.poll(() => page.evaluate(() => window.bulkDirectoryProbe.writes)).toBe(2);
  await home.getByRole("button", { name: "中断", exact: true }).click();
  await page.evaluate(() => window.bulkDirectoryProbe.release!());
  await expect(home.getByRole("status")).toContainText("中断しました");
  await expect(summary("実ファイル照合済み")).toContainText("1件");
  await home.getByRole("button", { name: "外部保全の未確認・不足分だけ一括保存" }).click();
  await expect(summary("実ファイル照合済み")).toContainText("2件");
  await expect(summary("L2確認用ファイル照合済み")).toContainText("1件");
  const exported = await page.evaluate(() => window.bulkDirectoryProbe);
  const outputs = Object.entries(exported.files);
  expect(exported.peak).toBe(1);
  expect(exported.reads).toHaveLength(3);
  const photoOutput = outputs.find(([path]) => path.endsWith(".png"))!;
  expect(Buffer.from(photoOutput[1])).toEqual(photo);
  expect(Buffer.from(outputs.find(([path]) => path.endsWith(".mp4"))![1])).toEqual(video);
  const [manifestPath, manifestBytes] = outputs.find(([path]) => path.endsWith(".json"))!;
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString());
  expect(manifest.files).toHaveLength(1);
  expect(manifest.files[0].associations[0].media).toBe(mediaId);
  expect(serverInventory).toBe(0);
  const external = [
    { name: photoOutput[0].split("/").at(-1)!, mimeType: "image/png", buffer: photo },
    {
      name: manifestPath.split("/").at(-1)!,
      mimeType: "application/json",
      buffer: Buffer.from(manifestBytes),
    },
  ];

  await page.reload();
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await opened.click();
  await expect(summary("過去の照合履歴")).toContainText("2件");
  await expect(summary("実ファイル照合済み")).toContainText("0件");
  await home.getByLabel("保存場所の名前").fill(manifest.location);
  await home.getByLabel("保存先から写真・動画と確認用ファイルを選ぶ").setInputFiles(external);
  await expect(summary("L2確認用ファイル照合済み")).toContainText("1件");

  await page.getByRole("link", { name: "原本の保全・容量管理" }).click();
  const custody = page.getByTestId("unified-original-custody");
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await custody.getByLabel("保存場所の名前").fill(manifest.location);
  await custody.locator("fieldset input[type=file]").setInputFiles(external);
  await expect(custody.getByRole("status")).toContainText("2 / 2 件が原本と一致");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);
  expect(originalGets).toBe(0);
});

test("Android vault backup without folder access saves a bounded batch and retries only the SHA mismatch", async ({
  page,
}) => {
  const synthetic = await setup(page);
  const photo = Buffer.from("mobile Vault photo");
  const video = Buffer.from("mobile Vault video");
  await save(page, "photo.jpg", "image/jpeg", photo);
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "clip.mp4", "video/mp4", video);
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await page.evaluate(() => {
    Object.assign(window, { showDirectoryPicker: undefined });
    Object.assign(navigator, { canShare: () => false });
  });
  const home = page.getByRole("region", { name: "Vault原本の外部保全" });
  await home.getByRole("button", { name: "Vault原本の一括保存・照合を開く" }).click();
  await home.getByRole("button", { name: "Vault原本をすべて一括保存" }).click();
  const zip = home.getByRole("button", { name: "この組のZIPを保存" });
  await expect(zip).toBeEnabled();
  const download = page.waitForEvent("download");
  await zip.click();
  const contents = unzipSync(await readFile(await (await download).path()));
  const files = Object.entries(contents);
  expect(files.map(([, bytes]) => Buffer.from(bytes))).toEqual([photo, video]);
  await expect(
    home.getByText("実ファイル照合済み").locator("xpath=following-sibling::dd[1]"),
  ).toContainText("0件");
  await home.getByLabel("保存場所の名前").fill("Downloads");
  const picker = home.getByLabel("保存先から写真・動画と確認用ファイルを選ぶ");
  await picker.setInputFiles(
    files.map(([name, bytes]) => ({
      name,
      mimeType: name.endsWith(".mp4") ? "video/mp4" : "image/jpeg",
      buffer: name.endsWith(".mp4") ? Buffer.alloc(bytes.length) : Buffer.from(bytes),
    })),
  );
  await expect(
    home.getByText("不一致", { exact: true }).locator("xpath=following-sibling::dd[1]"),
  ).toContainText("1件");
  await home.getByRole("button", { name: "外部保全の未確認・不足分だけ一括保存" }).click();
  const retry = page.waitForEvent("download");
  await home.getByRole("button", { name: "この原本をファイルに保存" }).click();
  const saved = await retry;
  expect(saved.suggestedFilename()).toBe(files.find(([name]) => name.endsWith(".mp4"))![0]);
  expect(await readFile(await saved.path())).toEqual(video);
  await picker.setInputFiles({
    name: saved.suggestedFilename(),
    mimeType: "video/mp4",
    buffer: video,
  });
  await expect(
    home.getByText("実ファイル照合済み").locator("xpath=following-sibling::dd[1]"),
  ).toContainText("2件");
  await page.evaluate(() => {
    Object.assign(navigator, {
      canShare: (data: ShareData) => data.files?.length === 2,
      share: async (data: ShareData) => {
        document.body.dataset.sharedVaultFiles = data.files?.map((file) => file.name).join(",");
      },
    });
  });
  await home.getByRole("button", { name: "Vault原本をすべて一括保存" }).click();
  await home.getByRole("button", { name: "この組を共有して保存" }).click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-shared-vault-files",
    files.map(([name]) => name).join(","),
  );
  await expect(home.getByRole("status")).toContainText("端末にファイルを引き渡しました");
  await expect(
    home.getByText("実ファイル照合済み").locator("xpath=following-sibling::dd[1]"),
  ).toContainText("0件");
  expect(synthetic.actions).toEqual([]);
});

test("idle L2 verification becomes history after screen lock or a network drop and can be rechecked", async ({
  page,
  context,
}) => {
  const synthetic = await setup(page);
  const original = {
    name: "leaf.png",
    mimeType: "image/png",
    buffer: await readFile("public/icons/icon-192.png"),
  };
  await save(page, original.name, original.mimeType, original.buffer);
  const sync = page.getByTestId("split-sync-panel").last();
  await consent(sync);
  await expect(sync).toContainText("正式登録済み：1件");

  const [[clientId, observation]] = synthetic.parents;
  const [{ media_asset_id: mediaId }] = synthetic.receipts.values();
  await page.route("**/api/media/original-custody?*", (route) =>
    route.fulfill({ json: { rows: [], next: null } }),
  );
  await page.route("**/synthetic-custody-observation?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    const row = {
      id: observation,
      survey_id: "00000000-0000-4000-8000-000000000005",
      client_sync_id: clientId,
      creator_participant_id: query.get("creator_participant_id"),
      current_vernacular_name: "端末の写真",
      observed_at: null,
      observed_at_source: "unknown",
    };
    return route.fulfill({ json: query.has("list") ? [row] : row });
  });
  await page.route("**/api/media/observation-list?detail=1", (route) =>
    route.fulfill({
      json: {
        detail: [
          {
            id: observation,
            entries: [
              {
                media_asset_id: mediaId,
                observation_id: observation,
                media_type: "image",
                media_role: "original",
                display_order: 0,
              },
            ],
            derivatives: [{ id: mediaId, decision: "none", filename: null }],
          },
        ],
      },
    }),
  );
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await page.getByRole("link", { name: "原本の保全・容量管理" }).click();
  const custody = page.getByTestId("unified-original-custody");
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  const row = custody.getByRole("listitem").filter({ hasText: "端末の写真" });
  const selected = row.getByRole("checkbox");
  const checked = row.getByText("バックアップ確認済み", { exact: true });
  await selected.check();
  await custody.getByLabel("保存場所の名前").fill("本人のFiles");
  const picker = custody.locator("fieldset input[type=file]");

  async function verifyOriginalAndManifest() {
    await picker.setInputFiles(original);
    await expect(row).toContainText("原本と一致 ／ 確認用ファイルは未確認");
    await expect(checked).toHaveCount(0);
    const download = page.waitForEvent("download");
    await custody.getByRole("button", { name: "バックアップ確認用ファイルを保存する" }).click();
    await custody.getByRole("button", { name: "ファイルとして保存" }).click();
    const file = await download;
    const manifest = {
      name: file.suggestedFilename(),
      mimeType: "application/json",
      buffer: await readFile(await file.path()),
    };
    await picker.setInputFiles([original, manifest]);
    await expect(checked).toBeVisible();
    return manifest;
  }

  const visibility = (state: DocumentVisibilityState) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  let manifest = await verifyOriginalAndManifest();
  for (const interruption of ["screen lock", "offline"] as const) {
    await test.step(interruption, async () => {
      await expect(custody.getByRole("button", { name: "中断", exact: true })).toHaveCount(0);
      if (interruption === "offline") await context.setOffline(true);
      else await visibility("hidden");
      await expect(custody).toBeHidden();
      if (interruption === "offline") await context.setOffline(false);
      else await visibility("visible");
      await expect(selected).toBeChecked();
      await expect(row).toContainText("バックアップ未確認 ／ 過去の照合履歴あり");
      await expect(checked).toHaveCount(0);
      await picker.setInputFiles(manifest);
      await expect(custody.getByRole("status")).toContainText("0 / 1 件が原本と一致");
      await expect(checked).toHaveCount(0);
      manifest = await verifyOriginalAndManifest();
    });
  }
});

test("mobile Vault custody reads existing originals, verifies a private manifest and resumes without restoring a current match", async ({
  page,
}) => {
  const synthetic = await setup(page);
  const photo = await readFile("public/icons/icon-192.png");
  const video = Buffer.from("synthetic video original");
  const survey = "00000000-0000-4000-8000-000000000005";
  await save(page, "leaf.png", "image/png", photo);
  await consent(page.getByTestId("split-sync-panel").last());
  await expect(page.getByTestId("split-sync-panel").last()).toContainText("正式登録済み：1件");
  await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  await save(page, "clip.mp4", "video/mp4", video);
  await consent(page.getByTestId("split-sync-panel").last());
  await expect(page.getByTestId("split-sync-panel").last()).toContainText("正式登録済み：1件");
  let deniedObservation: string | undefined;
  await page.route("**/synthetic-custody-observation?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("list")) {
      const photoId = [...synthetic.parents.values()][0];
      return route.fulfill({
        json: [...synthetic.parents]
          .filter(([, id]) => query.get("id")?.split(",").includes(id))
          .map(([client, id]) => ({
            id,
            survey_id: "00000000-0000-4000-8000-000000000005",
            client_sync_id: client,
            creator_participant_id: query.get("creator_participant_id"),
            current_vernacular_name: id === photoId ? "端末の写真" : "端末の動画",
            observed_at: "2026-11-08T06:30:00Z",
            observed_at_source: id === photoId ? "manual" : "unknown",
          })),
      });
    }
    if (query.get("id") === deniedObservation) return route.fulfill({ json: null });
    return route.fulfill({
      json: {
        id: query.get("id"),
        survey_id: query.get("survey_id"),
        client_sync_id: query.get("client_sync_id"),
        creator_participant_id: query.get("creator_participant_id"),
      },
    });
  });
  let includeServer = false;
  const serverId = crypto.randomUUID();
  const serverBytes = Buffer.from("separate server video");
  await page.route("**/api/media/original-custody?*", (route) =>
    route.fulfill({
      json: {
        rows: includeServer
          ? [
              {
                id: serverId,
                survey,
                observation: [...synthetic.parents.values()][0],
                label: "端末の写真",
                observedAt: "2026-11-08T06:30:00Z",
                lineage: "native",
                availability: "catalog_present",
                name: "server.mp4",
                mime: "video/mp4",
                size: serverBytes.length,
                sha256: createHash("sha256").update(serverBytes).digest("hex"),
                derivatives: [],
                holds: [],
                metadata: null,
              },
            ]
          : [],
        next: null,
      },
    }),
  );
  await page.route(`**/api/media/${serverId}/delivery?class=original`, (route) =>
    route.fulfill({
      body: serverBytes,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(serverBytes.length),
      },
    }),
  );
  await page.route("**/api/media/observation-list?detail=1", (route) => {
    const input = route.request().postDataJSON();
    const observation = input.rows[0].id;
    const matched = [...synthetic.reservations.values()].filter(
      (item) => item.observation_id === observation,
    );
    const entries = matched.map((item) => ({
      media_asset_id: synthetic.receipts.get(item.operation_id as string)!.media_asset_id,
      observation_id: observation,
      media_type: String(item.expected_mime_type).split("/")[0],
      media_role: "original",
      display_order: 0,
    }));
    return route.fulfill({
      json: {
        detail: [
          {
            id: observation,
            entries,
            derivatives: entries.map((entry) => ({
              id: entry.media_asset_id,
              decision: "none",
              filename: null,
            })),
          },
        ],
      },
    });
  });
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await page.getByRole("link", { name: "原本の保全・容量管理" }).click();
  const custody = page.getByTestId("unified-original-custody");
  const photoRow = custody.getByRole("listitem").filter({ hasText: "端末の写真" });
  const clipRow = custody.getByRole("listitem").filter({ hasText: "端末の動画" });
  await page.evaluate((size) => {
    Object.assign(window, { showDirectoryPicker: undefined });
    const activation = navigator.userActivation;
    Object.defineProperty(navigator, "userActivation", { value: { isActive: false } });
    Object.assign(navigator, {
      canShare: () => true,
      share: async () => {
        if (!activation.isActive) throw new DOMException("Activation expired", "NotAllowedError");
        document.body.dataset.shareAttempt = "active";
        throw new DOMException(
          "Synthetic OS result",
          document.body.dataset.share === "fail" ? "DataError" : "AbortError",
        );
      },
    });
    const stream = Blob.prototype.stream;
    Blob.prototype.stream = function () {
      if (this.size === size && this.type === "image/png") {
        document.body.dataset.sourceStream = "failed";
        Blob.prototype.stream = stream;
        throw new DOMException("Synthetic IndexedDB stream failure", "NotReadableError");
      }
      return stream.call(this);
    };
  }, photo.length);
  await expect(photoRow.getByText("観察日時 2026-11-08 15:30 (Asia/Tokyo)").first()).toBeVisible();
  await expect(clipRow.getByText("観察日時 不明").first()).toBeVisible();
  await expect(photoRow.locator("details")).toHaveJSProperty("open", false);
  await custody.getByRole("button", { name: "保存容量を管理する" }).click();
  await expect(custody.getByText("この端末の原本", { exact: true })).toBeVisible();
  await expect(custody.getByText(/調査終了から7日以上/)).toBeVisible();
  await custody.getByRole("button", { name: "写真・動画を保存する", exact: true }).click();
  await photoRow.getByRole("checkbox").check();
  await custody.getByRole("button", { name: "選んだ写真・動画を保存する" }).click();
  await expect(custody.getByRole("group", { name: "保存方法" })).toBeFocused();
  await expect(page.locator("body")).toHaveAttribute("data-source-stream", "failed");
  await custody.getByRole("button", { name: "共有して保存先を選ぶ" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-share-attempt", "active");
  await expect(custody.getByRole("status")).toContainText("保存は取り消されたか");
  await page.evaluate(() => {
    document.body.dataset.share = "fail";
  });
  await custody.getByRole("button", { name: "共有して保存先を選ぶ" }).click();
  await expect(custody.getByRole("status")).toContainText("保存に失敗しました");
  const download = page.waitForEvent("download");
  await custody.getByRole("button", { name: "ファイルとして保存" }).click();
  expect(await readFile(await (await download).path())).toEqual(photo);
  await expect(custody.getByRole("status")).toContainText("保存を要求しました");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);

  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await custody
    .getByLabel("調査", { exact: true })
    .selectOption("00000000-0000-4000-8000-000000000005");
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await expect(custody.getByText("選択 2件", { exact: false })).toBeVisible();
  await custody.getByLabel("保存場所の名前").fill("本人のFiles");
  const picker = custody.locator("fieldset input[type=file]");
  await picker.dispatchEvent("cancel");
  await expect(custody.getByRole("status")).toContainText("ファイル選択を取り消しました");
  const pickedPhoto = { name: "renamed-leaf.png", mimeType: "image/png", buffer: photo };
  const pickedVideo = { name: "clip.mp4", mimeType: "video/mp4", buffer: video };
  await picker.setInputFiles([
    { name: "leaf.png", mimeType: "image/png", buffer: Buffer.alloc(photo.length) },
    pickedVideo,
  ]);
  await expect(custody.getByRole("status")).toContainText("1 / 2 件が原本と一致");
  await expect(photoRow).toContainText("保存先のファイルが原本と一致しません");
  await picker.setInputFiles(pickedPhoto);
  await expect(custody.getByRole("status")).toContainText("2 / 2 件が原本と一致");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  const managementDownload = page.waitForEvent("download");
  await custody.getByRole("button", { name: "バックアップ確認用ファイルを保存する" }).click();
  await custody.getByRole("button", { name: "ファイルとして保存" }).click();
  const file = await managementDownload;
  const saved = {
    name: file.suggestedFilename(),
    mimeType: "application/json",
    buffer: await readFile(await file.path()),
  };
  const tampered = JSON.parse(saved.buffer.toString("utf8"));
  tampered.files[0].result.externalFilename = "other.png";
  await picker.setInputFiles([
    pickedPhoto,
    pickedVideo,
    { ...saved, buffer: Buffer.from(JSON.stringify(tampered)) },
  ]);
  await expect(custody.getByRole("status")).toContainText("確認用ファイルが一致しません");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await picker.setInputFiles([pickedPhoto, pickedVideo, saved]);
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);

  // Inventory failure erases current evidence. History can only explain a past match.
  await page.evaluate(() => {
    const getAll = IDBIndex.prototype.getAll;
    IDBIndex.prototype.getAll = function (this: IDBIndex, ...args: Parameters<IDBIndex["getAll"]>) {
      if (this.objectStore.name === "local_originals") {
        IDBIndex.prototype.getAll = getAll;
        throw new DOMException("Synthetic inventory failure", "UnknownError");
      }
      return getAll.apply(this, args);
    };
  });
  await picker.setInputFiles(saved);
  await expect(custody.getByRole("status")).toContainText(
    "現在の本人確認または原本と観察の対応を確認できません",
  );
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await custody.getByRole("button", { name: "一覧を確認し直す" }).click();
  await expect(custody.getByText(/過去の照合履歴あり/)).toHaveCount(2);
  await picker.setInputFiles([pickedPhoto, pickedVideo]);
  await expect(custody.getByRole("status")).toContainText("2 / 2 件が原本と一致");
  deniedObservation = [...synthetic.parents.values()][0];
  await picker.setInputFiles([pickedPhoto, pickedVideo, saved]);
  await expect(custody.getByRole("status")).toContainText("1 / 2 件が原本と一致");
  await expect(photoRow).toContainText("対応を確認できません");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  deniedObservation = undefined;

  await page.reload();
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await custody.getByText("途中から再開・バックアップの詳細", { exact: true }).click();
  await custody.getByLabel("保存済みの確認用ファイルから対象を選ぶ").setInputFiles(saved);
  await expect(custody.getByRole("status")).toContainText("対象を選び直しました");
  await expect(custody.getByText(/過去の照合履歴あり/)).toHaveCount(2);
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);

  await installBulkDirectoryProbe(page);
  await custody.getByRole("button", { name: "写真・動画を保存する", exact: true }).click();
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  const folder = custody.getByRole("button", { name: "不足分の保存先フォルダーを選ぶ" });
  await page.evaluate(() => {
    window.bulkDirectoryProbe.rewriteOnRead = "manifest";
  });
  await folder.click();
  await expect(custody.getByRole("status")).toContainText("確認用ファイルの読戻しに失敗");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  // Start a separate selection to test original corruption on a fresh export.
  await custody.getByRole("button", { name: "選択を解除" }).click();
  await photoRow.getByRole("checkbox").check();
  await clipRow.getByRole("checkbox").check();
  await custody.getByLabel("保存場所の名前").fill("再試行");
  await page.evaluate(() => {
    window.bulkDirectoryProbe.rewriteOnRead = "original";
  });
  await folder.click();
  await expect(custody.getByRole("status")).toContainText("保存先で 0 / 2 件");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    delete window.bulkDirectoryProbe.rewriteOnRead;
  });
  await folder.click();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);
  const reads = await page.evaluate(() => window.bulkDirectoryProbe.reads);
  expect(reads).toHaveLength(9);
  expect(reads.filter((name) => name.endsWith(".json"))).toHaveLength(3);
  // The same selection and folder operation can include both sources.
  includeServer = true;
  await page.reload();
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await custody.getByLabel("調査", { exact: true }).selectOption(survey);
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await expect(custody.getByText("選択 3件", { exact: false })).toBeVisible();
  await installBulkDirectoryProbe(page);
  await custody.getByRole("button", { name: "写真・動画を保存する", exact: true }).click();
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await custody.getByLabel("保存場所の名前").fill("手元のフォルダー");
  await picker.setInputFiles(pickedVideo);
  await expect(custody.getByRole("status")).toContainText("1 / 3 件が原本と一致");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await folder.click();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);
  await expect(clipRow).toContainText("「手元のフォルダー」での照合履歴あり ／ 現在は未確認");
  await expect(folder).toHaveCount(0);
  const both = await page.evaluate(() => window.bulkDirectoryProbe.reads);
  expect(both).toHaveLength(4);
  expect(both).toContain(`original-${serverId}.mp4`);
  expect(both.filter((name) => name.endsWith(".mp4"))).toHaveLength(1);
  expect(both.filter((name) => name.endsWith(".json"))).toHaveLength(2);
  const folderManifest = await page.evaluate(() => {
    const entry = Object.entries(window.bulkDirectoryProbe.files).find(([path]) =>
      path.includes("/satoyama-vault-"),
    );
    if (!entry) throw new Error("Missing device manifest");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(entry[1])));
  });
  expect(folderManifest).toMatchObject({
    schema: "satoyama-local-vault-external-custody",
    files: [expect.objectContaining({ originalFilename: "leaf.png" })],
  });

  await custody.getByRole("button", { name: "「手元のフォルダー」の確認に切り替える" }).click();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await picker.setInputFiles(pickedVideo);
  await expect(clipRow).toContainText("原本と一致 ／ 確認用ファイルは未確認");
  const earlierDownload = page.waitForEvent("download");
  await custody.getByRole("button", { name: "一致した1件の確認用ファイルを保存する" }).click();
  await custody.getByRole("button", { name: "ファイルとして保存" }).click();
  const earlierFile = await earlierDownload;
  const earlierBytes = await readFile(await earlierFile.path());
  expect(JSON.parse(earlierBytes.toString("utf8"))).toMatchObject({
    schema: "satoyama-local-vault-external-custody",
    location: "手元のフォルダー",
    files: [expect.objectContaining({ originalFilename: "clip.mp4" })],
  });
  await picker.setInputFiles([
    pickedVideo,
    { name: earlierFile.suggestedFilename(), mimeType: "application/json", buffer: earlierBytes },
  ]);
  await expect(clipRow.getByText("バックアップ確認済み", { exact: true })).toBeVisible();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(1);
  await expect(folder).toHaveCount(0);
  includeServer = false;
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await custody.getByRole("button", { name: "保存容量を管理する" }).click();
  await expect(custody.locator("dd").filter({ hasText: "0件 ／ 0 B" }).last()).toBeVisible();
  await expect(photoRow).toHaveCount(0);
  expect(synthetic.errors).toEqual([]);
});

test("custody bulk selects available originals across surveys and within filters, then clears all selections", async ({
  page,
}) => {
  const synthetic = await setup(page);
  const firstSurvey = "00000000-0000-4000-8000-000000000005";
  const secondSurvey = crypto.randomUUID();
  const rows = [
    { survey: firstSurvey, label: "観察 1", size: 100, availability: "catalog_present" },
    { survey: secondSurvey, label: "観察 2", size: 200, availability: "catalog_present" },
    { survey: secondSurvey, label: "観察 3", size: 300, availability: "absent" },
  ].map((row) => ({
    ...row,
    id: crypto.randomUUID(),
    observation: crypto.randomUUID(),
    observedAt: "2026-11-09T00:00:00Z",
    lineage: "native",
    name: "original.jpg",
    mime: "image/jpeg",
    sha256: "a".repeat(64),
    metadata: null,
    derivatives: [],
    holds: [],
  }));
  await page.route("**/api/media/original-custody?*", (route) => {
    const survey = new URL(route.request().url()).searchParams.get("survey");
    return route.fulfill({
      json: { rows: rows.filter((row) => row.survey === survey), next: null },
    });
  });
  const originalRequests: string[] = [];
  await page.route("**/api/media/*/delivery?class=original", (route) => {
    originalRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto(`${origin}/?custody=1&additionalSurvey=${secondSurvey}`);
  const custody = page.getByTestId("unified-original-custody");
  const bulk = custody.getByRole("button", { name: "表示中の全件を選択" });
  const clear = custody.getByRole("button", { name: "選択を解除" });
  const survey = custody.getByLabel("調査", { exact: true });
  const status = custody.getByLabel("バックアップ状況", { exact: true });
  const search = custody.getByRole("searchbox", { name: "観察名で検索" });
  const date = custody.getByLabel("調査日", { exact: true });
  const first = custody.getByRole("checkbox", { name: "観察 1" });
  const second = custody.getByRole("checkbox", { name: "観察 2" });
  const unavailable = custody.getByRole("checkbox", { name: "観察 3" });
  const twoSelected = custody.getByText("選択 2件 ／ 300 B");

  await expect(survey).toHaveValue("");
  await expect(unavailable).toBeDisabled();
  await bulk.click();
  await expect(first).toBeChecked();
  await expect(second).toBeChecked();
  await expect(unavailable).not.toBeChecked();
  await expect(twoSelected).toBeVisible();
  await clear.click();
  await expect(custody.getByText("選択 0件 ／ 0 B")).toBeVisible();

  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await first.check();
  await survey.selectOption(secondSurvey);
  await date.fill("2026-11-10");
  await status.selectOption("attention");
  await expect(unavailable).toBeVisible();
  await expect(bulk).toBeDisabled();
  await status.selectOption("unchecked");
  await search.fill("観察 2");
  await expect(first).toHaveCount(0);
  await bulk.click();
  await expect(second).toBeChecked();
  await expect(twoSelected).toBeVisible();
  await clear.click();
  await expect(custody.getByText("選択 0件 ／ 0 B")).toBeVisible();
  await search.clear();
  await date.clear();
  await survey.selectOption("");
  await expect(first).not.toBeChecked();
  await expect(second).not.toBeChecked();
  expect(originalRequests).toEqual([]);
  expect(synthetic.actions).toEqual([]);
});

test("server custody separates ordinary save from existing-file checks and verifies folder bytes", async ({
  page,
}) => {
  await setup(page);
  const payload = await readFile("public/icons/icon-192.png");
  const nextPayload = Buffer.from(payload);
  nextPayload[nextPayload.length - 1] ^= 1;
  const distinct = [payload, nextPayload];
  const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
  const survey = "00000000-0000-4000-8000-000000000005";
  const stable = ids.map(() => crypto.randomUUID());
  let authorized = true;
  await page.route("**/api/media/original-custody?*", (route) =>
    route.fulfill({
      json: {
        rows: authorized
          ? ids.map((id, index) => ({
              id,
              survey,
              observation: stable[index],
              label: `観察 ${index + 1}`,
              observedAt: "2026-11-09T00:00:00Z",
              lineage: "native",
              availability: "catalog_present",
              name: `existing-${index}.png`,
              mime: "image/png",
              size: payload.length,
              sha256: createHash("sha256").update(distinct[index]).digest("hex"),
              metadata: null,
              derivatives: index === 0 ? ["thumbnail"] : ["preview"],
              holds: [],
            }))
          : [],
        next: null,
      },
    }),
  );
  const displays = new Set<string>();
  await page.route(
    /\/api\/media\/[^/]+\/delivery\?class=(thumbnail|preview)&version=1$/,
    (route) => {
      displays.add(new URL(route.request().url()).searchParams.get("class")!);
      return route.fulfill({
        headers: { "Content-Type": "image/png", "Content-Length": String(payload.length) },
        body: payload,
      });
    },
  );
  const received: string[] = [];
  await page.route("**/api/media/*/delivery?class=original", (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3];
    const bytes = distinct[ids.indexOf(id)];
    received.push(id);
    return route.fulfill({
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(payload.length),
      },
      body: bytes,
    });
  });
  await page.getByRole("button", { name: "Leave recording / Home" }).click();
  await page.getByRole("link", { name: "原本の保全・容量管理" }).click();
  const custody = page.getByTestId("unified-original-custody");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "userActivation", { value: { isActive: false } });
    Object.assign(navigator, { canShare: undefined });
  });
  await custody.getByRole("checkbox", { name: "観察 1", exact: true }).scrollIntoViewIfNeeded();
  await expect(custody.getByRole("img", { name: "写真の小容量プレビュー" }).first()).toBeVisible();
  await custody.getByRole("checkbox", { name: "観察 2", exact: true }).scrollIntoViewIfNeeded();
  await expect(custody.getByRole("img", { name: "写真の小容量プレビュー" })).toHaveCount(2);
  expect(displays).toEqual(new Set(["thumbnail", "preview"]));
  expect(received).toEqual([]);
  await expect(custody.getByLabel("保存場所の名前")).toHaveCount(0);
  await custody.getByRole("searchbox", { name: "観察名で検索" }).fill("観察 1");
  await expect(custody.getByText("観察 2", { exact: true })).toHaveCount(0);
  await custody.getByRole("checkbox", { name: "観察 1", exact: true }).check();
  await custody.getByRole("button", { name: "選んだ写真・動画を保存する" }).click();
  await expect(custody.getByRole("group", { name: "保存方法" })).toBeFocused();
  await expect(custody.getByRole("button", { name: "共有して保存先を選ぶ" })).toHaveCount(0);
  const ordinary = page.waitForEvent("download");
  await custody.getByRole("button", { name: "ファイルとして保存" }).click();
  expect(await readFile(await (await ordinary).path())).toEqual(payload);
  await expect(custody.getByRole("status")).toContainText("保存を要求しました");
  expect(received.splice(0)).toEqual([ids[0]]);

  await installBulkDirectoryProbe(page);
  await custody.getByRole("button", { name: "原本をバックアップする", exact: true }).click();
  await custody.getByRole("searchbox", { name: "観察名で検索" }).clear();
  await custody.getByLabel("調査", { exact: true }).selectOption(survey);
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await custody.getByLabel("保存場所の名前").fill("Files");
  await custody.getByLabel("手元の写真・動画をまとめて選ぶ").setInputFiles({
    name: "renamed.png",
    mimeType: "image/png",
    buffer: payload,
  });
  await expect(custody.getByRole("status")).toContainText("1 / 2 件が原本と一致");
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await expect(custody.getByRole("status")).toContainText("1 / 2 件が原本と一致");
  expect(received).toEqual([]);
  await custody.getByRole("button", { name: "不足分の保存先フォルダーを選ぶ" }).click();
  await expect(custody.getByRole("status")).toContainText(
    "確認用ファイルも保存先から読み戻しました。",
  );
  expect(received).toEqual([ids[1]]);
  const manifest = await page.evaluate(() => {
    const probe = window.bulkDirectoryProbe;
    const file = probe.reads.at(-1);
    if (!file?.endsWith(".json") || probe.reads.length !== 2)
      throw new Error("Missing independent reads");
    const entry = Object.entries(probe.files).find(([name]) => name.endsWith("/" + file));
    return JSON.parse(new TextDecoder().decode(new Uint8Array(entry?.[1] ?? [])));
  });
  expect(manifest).toMatchObject({
    schema: "satoyama-owner-original-custody",
    authority: "owner_preparation_only",
    files: [expect.objectContaining({ id: ids[1] })],
  });
  const first = custody.getByRole("listitem").filter({
    has: page.getByRole("checkbox", { name: "観察 1", exact: true }),
  });
  const second = custody.getByRole("listitem").filter({
    has: page.getByRole("checkbox", { name: "観察 2", exact: true }),
  });
  await expect(custody.getByRole("button", { name: "不足分の保存先フォルダーを選ぶ" })).toHaveCount(
    0,
  );
  await expect(first).toContainText("「Files」での照合履歴");
  await expect(first).toContainText("現在は未確認");
  await expect(second.getByText("バックアップ確認済み", { exact: true })).toBeVisible();
  await expect(custody.getByText(/で原本と一致 1件.*以前の保存場所で照合履歴 1件/)).toBeVisible();

  await custody.getByRole("button", { name: "「Files」の確認に切り替える" }).click();
  await expect(custody.getByLabel("保存場所の名前")).toHaveValue("Files");
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await custody.getByLabel("手元の写真・動画をまとめて選ぶ").setInputFiles({
    name: "renamed.png",
    mimeType: "image/png",
    buffer: payload,
  });
  await expect(first.getByText("バックアップ確認済み", { exact: true })).toBeVisible();
  await expect(second).toContainText("現在は未確認");
  await expect(custody.getByRole("button", { name: "不足分の保存先フォルダーを選ぶ" })).toHaveCount(
    0,
  );
  expect(received).toEqual([ids[1]]);
  authorized = false;
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await expect(custody.getByRole("img", { name: "写真の小容量プレビュー" })).toHaveCount(0);
});
