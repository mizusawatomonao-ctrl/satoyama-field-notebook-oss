import { test, expect, type Page } from "@playwright/test";
import { build } from "esbuild";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { readFile, readdir, writeFile } from "node:fs/promises";
import type { Intent, Reservation, Receipt } from "../../src/lib/media/native-v2/contract";
import type { ObservationListRequest } from "../../src/lib/media/observation-list-contract";
import { buildJpeg } from "../fixtures/jpeg-exif";
import sharp from "sharp";
let server: Server;
let origin: string;
test.use({ serviceWorkers: "block" });
test.beforeAll(async () => {
  const cssFiles = (await readdir(".next/static", { recursive: true })).filter((p) =>
    p.endsWith(".css"),
  );
  expect(cssFiles.length).toBeGreaterThan(0);
  const css = (
    await Promise.all(cssFiles.map((p) => readFile(path.join(".next/static", p), "utf8")))
  ).join("\n");
  const boundary = path.resolve("tests/fixtures/v2-observation-media-boundaries.ts");
  const bundle = await build({
    entryPoints: {
      form: "tests/fixtures/v2-observation-media.tsx",
      gallery: "tests/fixtures/v2-media-gallery.tsx",
    },
    outdir: "out",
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
      "@/lib/media/creator-safe-media-query": boundary,
    },
    define: {
      "process.env.NODE_ENV": '"development"',
      "process.env.NEXT_PUBLIC_MEDIA_MAX_BYTES": "undefined",
    },
  });
  server = createServer((req, res) => {
    if (req.url === "/fixture.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(css);
      return;
    }
    res.setHeader(
      "Content-Type",
      req.url?.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8",
    );
    res.end(
      req.url?.endsWith(".js")
        ? bundle.outputFiles.find((file) => path.basename(file.path) === req.url!.slice(1))!
            .contents
        : `<!doctype html><html lang="ja"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><main class="mx-auto max-w-md p-4"><div id="root"></div></main><script type="module" src="/${req.url?.split("?")[0] === "/gallery" ? "gallery" : "form"}.js"></script></body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1sAAAAASUVORK5CYII=",
  "base64",
);
const photo = (name: string) => ({ name, mimeType: "image/png", buffer: png });

async function ownerGallery(page: Page, migratedPreview = false) {
  const observation = "00000000-0000-4000-8000-000000000005";
  const ids = ["00000000-0000-4000-8000-000000000006", randomUUID(), randomUUID()];
  const thumbnail = await sharp({
    create: { width: 12, height: 12, channels: 3, background: "green" },
  })
    .webp()
    .toBuffer();
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const sha = digest(thumbnail);
  const original = [
    buildJpeg({ dateTimeOriginal: "2026:08:23 10:00:39", gps: { lat: 35.8565, lon: 139.3243 } }),
    Buffer.from("unsupported HEIC fixture"),
  ];
  const requests: string[] = [];
  let videoOriginal: Buffer | undefined;
  let revoked = false;
  let removed = false;
  await page.route("**/api/media/observation-list?detail=1", (route) => {
    requests.push("check");
    const input = route.request().postDataJSON() as ObservationListRequest;
    expect(input.rows).toEqual([{ id: observation, media: null }]);
    expect(input.binding).toHaveLength(6);
    expect(input.migratedMedia).toBe(true);
    const entries = ids
      .map((id, index) => ({
        media_asset_id: id,
        observation_id: observation,
        media_role: "original",
        media_type: index === 2 ? "video" : "image",
        display_order: index,
      }))
      .filter((entry) => !removed || entry.media_asset_id !== ids[0]);
    return route.fulfill({
      json: {
        detail: revoked
          ? []
          : [
              {
                id: observation,
                entries,
                derivatives: entries.map((entry) => ({
                  id: entry.media_asset_id,
                  decision: !input.images
                    ? "none"
                    : migratedPreview && entry.media_asset_id === ids[0]
                      ? "preview"
                      : input.candidates[entry.media_asset_id]?.sha256 === sha
                        ? "match"
                        : "delivery",
                  filename: entry.media_asset_id === ids[0] ? "里山撮影.jpeg" : null,
                  ...(migratedPreview && entry.media_asset_id !== ids[1] ? { migrated: true } : {}),
                })),
              },
            ],
      },
    });
  });
  await page.route("**/api/media/*/delivery?*", (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/")[3];
    const index = ids.indexOf(id);
    const kind = url.searchParams.get("class");
    requests.push(`${kind}:${id}`);
    const body = kind === "original" ? (index === 2 ? videoOriginal : original[index]) : thumbnail;
    if (!body) return route.fulfill({ status: 404 });
    return route.fulfill({
      body,
      headers: {
        "content-length": String(body.length),
        "content-type":
          kind === "original" ? ["image/jpeg", "image/heic", "video/webm"][index] : "image/webp",
        ...(["thumbnail", "poster"].includes(kind ?? "")
          ? { etag: `"sfn1-${"a".repeat(43)}"` }
          : {}),
      },
    });
  });
  if (migratedPreview) {
    await page.route("**/api/test-delete", (route) =>
      route.fulfill({ json: { status: "history", jobs: [] } }),
    );
  }
  await page.goto(`${origin}/gallery?owner=1${migratedPreview ? "&delete=1" : ""}`);
  return {
    ids,
    original,
    requests,
    digest,
    setVideoOriginal: (bytes: Buffer) => {
      videoOriginal = bytes;
    },
    revoke: () => {
      revoked = true;
    },
    remove: () => {
      removed = true;
    },
  };
}

test("B backup resumes unfinished work after screen lock, Auth failure and a network drop", async ({
  page,
  context,
}) => {
  const survey = "00000000-0000-4000-8000-000000000007";
  const observation = "00000000-0000-4000-8000-000000000005";
  const files = ["first.jpg", "second.jpg", "missing.jpg"].map((name, index) => ({
    name,
    mimeType: "image/jpeg",
    buffer: buildJpeg({ dateTimeOriginal: `2026:10:22 10:20:3${index}` }),
  }));
  const rows = files.map(({ name, mimeType, buffer }) => ({
    id: randomUUID(),
    name,
    survey,
    observation,
    label: "観察",
    observedAt: "2026-10-22T00:00:00Z",
    lineage: "legacy",
    availability: "catalog_present",
    mime: mimeType,
    size: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    metadata: null,
    derivatives: [],
    holds: [],
  }));
  let authStatus = 200;
  let authorizationChecks = 0;
  let inventoryStatus = 200;
  const downloads: string[] = [];
  let finishDelivery: () => void = () => {};
  const delivery = new Promise<void>((resolve) => {
    finishDelivery = resolve;
  });
  await page.route("**/synthetic-verify", (route) => {
    authorizationChecks++;
    return route.fulfill({ status: authStatus, body: "" });
  });
  await page.route("**/api/media/original-custody?*", (route) =>
    route.fulfill({ status: inventoryStatus, json: { rows, next: null } }),
  );
  await page.route("**/api/media/*/delivery?class=original", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3];
    downloads.push(id);
    if (downloads.length === 1) {
      await delivery;
      await route.abort("internetdisconnected").catch(() => {});
      return;
    }
    expect(id).toBe(rows[2].id);
    return route.fulfill({
      body: files[2].buffer,
      headers: {
        "content-type": files[2].mimeType,
        "content-length": String(files[2].buffer.length),
      },
    });
  });
  await page.goto(`${origin}/gallery?custody=1&custody-resume=1`);
  const custody = page.getByTestId("unified-original-custody");
  await custody.getByRole("button", { name: "原本をバックアップする" }).click();
  await custody.getByLabel("調査", { exact: true }).selectOption(survey);
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await custody.getByLabel("保存場所の名前").fill("端末の保存先");
  const picker = custody.getByLabel("手元の写真・動画をまとめて選ぶ");
  await page.evaluate(() => {
    const original = File.prototype.stream;
    const counters: Record<string, number> = {};
    let release: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(window, { custodyFileReads: counters, releaseCustodyRead: release });
    File.prototype.stream = function () {
      counters[this.name] = (counters[this.name] ?? 0) + 1;
      if (this.name === "second.jpg" && counters[this.name] === 1) {
        return new ReadableStream<Uint8Array<ArrayBuffer>>({
          async start(controller) {
            await paused;
            controller.close();
          },
        });
      }
      return original.call(this);
    };
  });
  const fileReads = () => page.evaluate(() => Reflect.get(window, "custodyFileReads"));
  const visibility = (state: DocumentVisibilityState) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await picker.setInputFiles(files.slice(0, 2));
  await expect.poll(fileReads).toEqual({ "first.jpg": 1, "second.jpg": 1 });
  await visibility("hidden");
  await expect(custody).toBeHidden();
  await page.evaluate(() => Reflect.get(window, "releaseCustodyRead")());
  authStatus = 503;
  await visibility("visible");
  const retryAuth = page.getByRole("button", { name: "本人確認して保全を再開" });
  await expect(retryAuth).toBeVisible();
  await expect(custody).toBeHidden();
  expect(authorizationChecks).toBeGreaterThan(1);
  authStatus = 200;
  await retryAuth.click();
  await expect(custody.getByText(/選択 3件/)).toBeVisible();
  await custody.getByRole("button", { name: "ファイルの照合を再開" }).click();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);
  expect(await fileReads()).toEqual({ "first.jpg": 1, "second.jpg": 2 });

  await custody.getByRole("button", { name: "不足分を1件ずつ保存する" }).click();
  await expect.poll(() => downloads).toEqual([rows[2].id]);
  await context.setOffline(true);
  await expect(custody).toBeHidden();
  finishDelivery();
  await context.setOffline(false);
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);
  await custody.getByRole("button", { name: "原本の取得を再開" }).click();
  await expect.poll(() => downloads).toEqual([rows[2].id, rows[2].id]);
  await expect(custody.getByRole("status")).toContainText(
    /保存を要求しました|保存方法を選んでください/,
  );
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(2);

  await page.reload();
  await expect(custody.getByText(/選択 3件/)).toBeVisible();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);
  await expect(custody.getByText(/「端末の保存先」での照合履歴あり/)).toHaveCount(2);
  await expect(custody.getByRole("button", { name: "不足分を1件ずつ保存する" })).toHaveCount(0);
  await custody.getByLabel("手元の写真・動画をまとめて選ぶ").setInputFiles(files);
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(3);

  // A confirmed inventory denial invalidates the affected selection/proof.
  inventoryStatus = 403;
  await visibility("hidden");
  await visibility("visible");
  await expect(custody.getByText(/選択 0件/)).toBeVisible();
  await expect(custody.getByText("バックアップ確認済み", { exact: true })).toHaveCount(0);

  inventoryStatus = 200;
  await visibility("hidden");
  await visibility("visible");
  await custody.getByLabel("調査", { exact: true }).selectOption(survey);
  await custody.getByRole("button", { name: "表示中の全件を選択" }).click();
  await expect(custody.getByText(/選択 3件/)).toBeVisible();
  await page.getByRole("button", { name: "Synthetic custody binding switch" }).click();
  await expect(custody.getByText(/選択 0件/)).toBeVisible();
  await page.getByRole("button", { name: "Synthetic custody sign out" }).click();
  await expect(custody).toHaveCount(0);
});

test("owner custody writes selected originals sequentially and requires independent file readback", async ({
  page,
}, testInfo) => {
  const survey = "00000000-0000-4000-8000-000000000007";
  const observation = "00000000-0000-4000-8000-000000000005";
  const fixture = [
    {
      id: randomUUID(),
      name: "保存済み.jpg",
      mime: "image/jpeg",
      data: buildJpeg({ dateTimeOriginal: "2026:10:22 10:20:30" }),
    },
    {
      id: randomUUID(),
      name: "動画.webm",
      mime: "video/webm",
      data: Buffer.alloc(33 * 1024 * 1024, 0x61),
    },
  ];
  const rows = fixture.map(({ data, ...target }, index) => ({
    ...target,
    survey,
    observation,
    label: "観察",
    observedAt: "2026-10-22T00:00:00Z",
    lineage: index === 0 ? "legacy" : "native",
    availability: "catalog_present",
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    metadata: null,
    derivatives: index ? [] : ["preview"],
    holds: [],
  }));
  const preview = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "teal" },
  })
    .webp()
    .toBuffer();
  const calls: string[] = [];
  const methods: string[] = [];
  let failVideo = true;
  await page.addInitScript(() => {
    const folders = new Map<string, Map<string, Blob>>();
    const reads: string[] = [];
    const identities = new WeakMap<object, Map<string, object>>();
    function createFolder(files: Map<string, Blob>) {
      let entries = identities.get(files);
      if (!entries) {
        entries = new Map();
        identities.set(files, entries);
      }
      const currentEntries = entries;
      return {
        async getFileHandle(name: string, options?: { create?: boolean }) {
          if (!options?.create && !files.has(name))
            throw new DOMException("absent", "NotFoundError");
          const identity = currentEntries.get(name) ?? {};
          currentEntries.set(name, identity);
          return {
            identity,
            async isSameEntry(other: { identity: object }) {
              return other.identity === identity;
            },
            async getFile() {
              const saved = files.get(name);
              if (!saved) throw new DOMException("absent", "NotFoundError");
              reads.push(name);
              return new File([saved], name);
            },
            async createWritable() {
              const chunks: BlobPart[] = [];
              return {
                async write(value: Blob | Uint8Array<ArrayBuffer>) {
                  chunks.push(value);
                },
                async close() {
                  files.set(name, new Blob(chunks));
                },
                async abort() {},
              };
            },
          };
        },
      };
    }
    Object.defineProperties(window, {
      custodyWrites: { value: folders },
      custodyReads: { value: reads },
      showDirectoryPicker: {
        value: () =>
          Promise.resolve({
            async getDirectoryHandle(name: string, options?: { create?: boolean }) {
              const existing = folders.get(name);
              if (existing) return createFolder(existing);
              if (!options?.create) throw new DOMException("absent", "NotFoundError");
              const files = new Map<string, Blob>();
              folders.set(name, files);
              return createFolder(files);
            },
          }),
      },
    });
  });
  await page.route("**/api/media/original-custody?*", (route) => {
    methods.push(route.request().method());
    return route.fulfill({ json: { rows, next: null } });
  });
  await page.route("**/api/media/*/delivery?*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("class") === "preview")
      return route.fulfill({
        body: preview,
        headers: { "content-type": "image/webp", "content-length": String(preview.length) },
      });
    const target = fixture.find((item) => item.id === url.pathname.split("/")[3])!;
    calls.push(target.id);
    methods.push(route.request().method());
    if (target === fixture[1] && failVideo) return route.fulfill({ status: 503 });
    return route.fulfill({
      body: target.data,
      headers: { "content-type": target.mime, "content-length": String(target.data.length) },
    });
  });
  await page.goto(`${origin}/gallery?custody=1`);
  await page.getByLabel("調査", { exact: true }).selectOption(survey);
  await page.getByRole("button", { name: "表示中の全件を選択" }).click();
  await page.getByRole("button", { name: "保存先フォルダーを選ぶ", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("に保存した 1 / 2 件");
  await expect(page.getByLabel("保存場所の名前")).toHaveCount(0);
  failVideo = false;
  await page.getByRole("button", { name: "保存先フォルダーを選ぶ", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("に保存した 1 / 1 件");
  expect(calls).toEqual([fixture[0].id, fixture[1].id, fixture[1].id]);
  const photo = `original-${fixture[0].id}.jpg`;
  const video = `original-${fixture[1].id}.webm`;
  const readNames = () =>
    page.evaluate(() => (window as unknown as { custodyReads: string[] }).custodyReads);
  expect(await readNames()).toEqual([photo, video]);
  const copiesOf = (name: string) =>
    page.evaluate(async (key) => {
      const folders = (window as unknown as { custodyWrites: Map<string, Map<string, Blob>> })
        .custodyWrites;
      const copies: { folder: string; size: number; sha256: string }[] = [];
      for (const [folder, files] of folders) {
        const file = files.get(key);
        if (!file) continue;
        const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
        const sha256 = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        copies.push({ folder, size: file.size, sha256 });
      }
      return copies;
    }, name);
  expect(await copiesOf(photo)).toEqual([
    expect.objectContaining({ size: fixture[0].data.length, sha256: rows[0].sha256 }),
  ]);
  const originalVideo = await copiesOf(video);
  expect(originalVideo).toEqual([
    expect.objectContaining({ size: fixture[1].data.length, sha256: rows[1].sha256 }),
  ]);

  await page.getByRole("button", { name: "原本をバックアップする" }).click();
  await expect(page.getByText("バックアップ未確認")).toHaveCount(2);
  await page.getByLabel("保存場所の名前").fill("確認用SSD");
  await page.getByLabel("手元の写真・動画をまとめて選ぶ").setInputFiles([
    { name: fixture[0].name, buffer: fixture[0].data, mimeType: fixture[0].mime },
    { name: video, buffer: Buffer.from("wrong"), mimeType: fixture[1].mime },
  ]);
  await expect(page.getByText("バックアップ確認済み")).toBeVisible();
  await expect(page.getByText("保存先のファイルが原本と一致しません")).toBeVisible();
  const preparationDetails = page.getByText("途中から再開・バックアップの詳細", {
    exact: true,
  });
  await preparationDetails.click();
  await page.getByRole("button", { name: "表示用ファイルを確認する" }).click();
  await expect(page.getByText("表示用ファイル確認済み")).toBeVisible();
  expect(calls).toHaveLength(3);

  const videoRow = page.getByRole("listitem").filter({ hasText: fixture[1].name });
  await page.getByRole("button", { name: "写真・動画を保存する", exact: true }).click();
  await videoRow.getByText("写真・動画の詳細", { exact: true }).click();
  await videoRow.getByRole("button", { name: "このファイルの保存先フォルダーを選ぶ" }).click();
  await expect(page.getByRole("status")).toContainText("に保存した 1 / 1 件");
  expect(await readNames()).toEqual([photo, video, video]);
  await page.getByRole("button", { name: "原本をバックアップする" }).click();
  await expect(videoRow.getByText("バックアップ未確認")).toBeVisible();
  expect(calls).toEqual([fixture[0].id, fixture[1].id, fixture[1].id, fixture[1].id]);
  const copies = await copiesOf(video);
  expect(copies).toEqual([
    originalVideo[0],
    expect.objectContaining({ size: fixture[1].data.length, sha256: rows[1].sha256 }),
  ]);
  expect(copies[0].folder).not.toBe(copies[1].folder);
  const selectedFile = testInfo.outputPath(video);
  await writeFile(selectedFile, fixture[1].data);
  await page.getByLabel("手元の写真・動画をまとめて選ぶ").setInputFiles([
    { name: video, buffer: await readFile(selectedFile), mimeType: fixture[1].mime },
    { name: fixture[0].name, buffer: fixture[0].data, mimeType: fixture[0].mime },
  ]);
  await expect(videoRow.getByText("バックアップ確認済み")).toBeVisible();
  await preparationDetails.click();
  await page.getByRole("checkbox", { name: /団体の保管義務/ }).check();
  await page.getByRole("button", { name: "保管責任の確認結果を反映する" }).click();
  await page.getByRole("button", { name: "表示用ファイルを確認する" }).click();
  await expect(page.getByText(/保全に必要な資料を確認済み/)).toBeVisible();
  await expect(page.getByText(/原本由来情報を読み取れません/)).toBeVisible();
  expect(new Set(methods)).toEqual(new Set(["GET"]));
});

test("owner edit reopens previews with zero GET and resumes a photo and poster in one check", async ({
  page,
}) => {
  const gallery = await ownerGallery(page);
  const cards = page.getByTestId("native-observation-media").locator("li");
  const smallImages = page.getByAltText(/の小容量プレビュー$/);
  await expect(smallImages).toHaveCount(3);
  expect(gallery.requests).toHaveLength(4);
  gallery.requests.length = 0;
  const preview = cards.first().getByRole("button", { name: /プレビュー/ });
  for (let i = 0; i < 2; i++) {
    await preview.click();
    await expect(page.getByAltText("写真のプレビュー", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "表示を閉じる" }).click();
  }
  expect(gallery.requests).toEqual([]);
  await page.getByRole("button", { name: "Leave edit" }).click();
  await page.getByRole("button", { name: "Return to edit" }).click();
  await expect(smallImages).toHaveCount(3);
  expect(gallery.requests).toEqual(["check"]);

  gallery.requests.length = 0;
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect.poll(() => gallery.requests).toEqual(["check"]);
  await expect(smallImages).toHaveCount(3);

  await page.getByRole("button", { name: "Leave edit" }).click();
  await page.getByRole("button", { name: "Lose first thumbnail" }).click();
  await expect(page.getByRole("button", { name: "First thumbnail removed" })).toBeVisible();
  gallery.requests.length = 0;
  await page.getByRole("button", { name: "Return to edit" }).click();
  await expect(smallImages).toHaveCount(3);
  expect(gallery.requests).toEqual(["check", `thumbnail:${gallery.ids[0]}`]);

  await page.getByRole("button", { name: "Leave edit" }).click();
  gallery.remove();
  gallery.requests.length = 0;
  await page.getByRole("button", { name: "Return to edit" }).click();
  await expect(smallImages).toHaveCount(2);
  await expect(cards).toHaveCount(2);
  expect(gallery.requests).toEqual(["check"]);
});

test("owner reuses a migrated preview, opens EXIF explicitly and saves exact original bytes", async ({
  page,
}) => {
  const gallery = await ownerGallery(page, true);
  const showOriginal = page.getByRole("button", { name: "原本を表示", exact: true });
  await expect(page.getByAltText(/の小容量プレビュー$/)).toHaveCount(3);
  expect(gallery.requests).toContain(`preview:${gallery.ids[0]}`);
  expect(gallery.requests).not.toContain(`thumbnail:${gallery.ids[0]}`);
  expect(gallery.requests.filter((request) => request.startsWith("original:"))).toEqual([]);
  await expect(page.getByRole("button", { name: /をサーバーから削除$/ })).toHaveCount(1);
  await page.getByRole("button", { name: "プレビュー", exact: true }).first().click();
  const expanded = page.getByAltText("写真のプレビュー", { exact: true });
  await expect(expanded).toBeVisible();
  await expect
    .poll(() => expanded.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(12);
  await page.getByRole("button", { name: "表示を閉じる" }).click();
  gallery.requests.length = 0;
  for (let i = 0; i < 2; i++) {
    await showOriginal.nth(i).click();
    await expect(page.getByText("緯度", { exact: true })).toHaveCount(0);
    if (i === 1) await expect(page.getByText(/この端末では表示できない形式/)).toBeVisible();
    await page.getByText("撮影情報（EXIF）", { exact: true }).click();
    if (i === 0) {
      await expect(page.getByText("2026:08:23 10:00:39", { exact: true })).toBeVisible();
      await expect(page.getByText("緯度", { exact: true })).toBeVisible();
    } else {
      await expect(page.getByText("表示できる撮影情報（EXIF）はありません。")).toBeVisible();
    }
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "原本を端末に保存" }).click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe(
      i === 0 ? "里山撮影.jpeg" : `original-${gallery.ids[i]}.heic`,
    );
    const bytes = await readFile((await file.path())!);
    expect(bytes.equals(gallery.original[i])).toBe(true);
    expect(gallery.digest(bytes)).toBe(gallery.digest(gallery.original[i]));
    await page.getByRole("button", { name: "表示を閉じる" }).click();
  }
  expect(gallery.requests).toEqual([
    `original:${gallery.ids[0]}`,
    "check",
    `original:${gallery.ids[1]}`,
    "check",
  ]);

  const videoBytes = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    const chunks: Blob[] = [];
    recorder.ondataavailable = ({ data }) => chunks.push(data);
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.start();
    canvas.getContext("2d")!.fillRect(0, 0, 16, 16);
    await new Promise((resolve) => setTimeout(resolve, 250));
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
  gallery.setVideoOriginal(Buffer.from(videoBytes));
  await page.getByRole("button", { name: "原本を再生", exact: true }).click();
  await expect
    .poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.videoWidth))
    .toBe(16);
  await page.getByRole("button", { name: "表示を閉じる" }).click();

  const originalPath = `**/api/media/${gallery.ids[0]}/delivery?class=original`;
  await page.route(originalPath, (route) => route.fulfill({ status: 404 }));
  await showOriginal.first().click();
  await expect(page.getByText(/原本を表示・保存できません/)).toBeVisible();
  await expect(page.getByRole("button", { name: "原本を端末に保存" })).toHaveCount(0);
  await page.unroute(originalPath);

  await showOriginal.first().click();
  await expect(page.getByRole("button", { name: "原本を端末に保存" })).toBeEnabled();
  gallery.revoke();
  await page.getByRole("button", { name: "原本を端末に保存" }).click();
  await expect(page.getByText(/原本を表示・保存できません/)).toBeVisible();
  await expect(page.getByRole("button", { name: "原本を端末に保存" })).toHaveCount(0);
});

test("owner edit rejects an original delivered after deletion fencing or binding expiry", async ({
  page,
}) => {
  const gallery = await ownerGallery(page);
  await expect(page.getByAltText(/の小容量プレビュー$/)).toHaveCount(3);
  for (const [index, action] of ["Fence first photo", "Expire owner access"].entries()) {
    const id = gallery.ids[index];
    await page.evaluate((target) => {
      const transport = window.fetch.bind(window);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const state = { release, ready: false, delivered: false };
      Object.assign(window, { originalGate: state });
      window.fetch = async (input, init) => {
        const response = await transport(input, init);
        if (!String(input).includes(`/${target}/delivery?class=original`)) return response;
        const blob = await response.blob();
        state.ready = true;
        await gate;
        state.delivered = true;
        return new Response(blob, { headers: response.headers });
      };
    }, id);
    await page.getByRole("button", { name: "原本を表示", exact: true }).nth(index).click();
    const gateState = () =>
      page.evaluate(() => {
        const state = (
          window as unknown as { originalGate: { ready: boolean; delivered: boolean } }
        ).originalGate;
        return { ready: state.ready, delivered: state.delivered };
      });
    await expect.poll(gateState).toEqual({ ready: true, delivered: false });
    await page.getByRole("button", { name: action }).click();
    await page.evaluate(() =>
      (window as unknown as { originalGate: { release(): void } }).originalGate.release(),
    );
    await expect.poll(gateState).toEqual({ ready: true, delivered: true });
    await expect(page.getByAltText("本人が登録した原本")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "原本を端末に保存" })).toHaveCount(0);
  }
});
async function boundaries(page: Page, mode = "normal") {
  const observationId = randomUUID();
  const reservations = new Map<string, Reservation>();
  const receipts = new Map<string, Receipt>();
  const calls: string[] = [];
  let uploads = 0;
  let observations = 0;
  let uncertain = mode === "partial";
  const parents = new Map<string, string>();
  let parentPending = mode === "parent-pending";
  await page.route("**/synthetic-list?*", (route) => {
    const observation = new URL(route.request().url()).searchParams.get("observation");
    const list = [...receipts.values()].map((receipt) => ({
      media_asset_id: receipt.media_asset_id,
      observation_id: observation,
      media_type: receipt.verified_mime_type.startsWith("video/") ? "video" : "image",
      media_role: "original",
      display_order: 0,
    }));
    if (mode === "local-display")
      list.push({
        media_asset_id: "00000000-0000-4000-8000-000000000099",
        observation_id: observation,
        media_type: "image",
        media_role: "original",
        display_order: 1,
      });
    return route.fulfill({ json: list });
  });
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== origin)
      throw new Error("unexpected external request");
    await route.fallback();
  });
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.route("**/synthetic-observation", async (route) => {
    if (parentPending) return route.fulfill({ status: 503, json: {} });
    const localId = route.request().postDataJSON().local_id as string;
    const serverId = parents.get(localId) ?? (parents.size ? randomUUID() : observationId);
    parents.set(localId, serverId);
    observations++;
    calls.push("observation");
    await route.fulfill({ json: { id: serverId } });
  });
  await page.route("**/synthetic-upload", async (route) => {
    uploads++;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/synthetic-media", async (route) => {
    const i = route.request().postDataJSON() as Intent & { action: string; reservationId: string };
    calls.push(i.action);
    expect(observations).toBeGreaterThanOrEqual(1);
    if (mode === "denied") return route.fulfill({ status: 403, json: { status: "uncertain" } });
    if (i.action === "reserve") {
      const r: Reservation = {
        id: randomUUID(),
        operation_id: i.operationId,
        observation_id: i.observationId,
        storage_bucket: "v2-media",
        storage_path: randomUUID(),
        expected_size_bytes: i.size,
        expected_mime_type: i.mime,
        expected_sha256: i.sha256,
        expires_at: "2099-01-01T00:00:00Z",
        state: "reserved",
      };
      reservations.set(r.id, r);
      return route.fulfill({ json: { status: "reserved", reservation: r } });
    }
    const r = reservations.get(i.reservationId)!;
    if (receipts.has(r.id))
      return route.fulfill({ json: { status: "finalized", receipt: receipts.get(r.id) } });
    if (i.action === "reconcile")
      return route.fulfill({ json: { status: "missing", reservation: r } });
    if (uncertain && reservations.size === 2)
      return route.fulfill({ json: { status: "uncertain" } });
    const receipt: Receipt = {
      id: randomUUID(),
      reservation_id: r.id,
      operation_id: r.operation_id,
      media_asset_id: randomUUID(),
      verified_size_bytes: r.expected_size_bytes,
      verified_mime_type: r.expected_mime_type,
      verified_sha256: r.expected_sha256,
      finalized_at: new Date().toISOString(),
    };
    receipts.set(r.id, receipt);
    return route.fulfill({ json: { status: "finalized", receipt } });
  });
  return {
    calls,
    observations: () => observations,
    uploads: () => uploads,
    receipts: () => [...receipts.values()],
    reservations: () => [...reservations.values()],
    parents: () => [...parents.entries()],
    recover: () => {
      uncertain = false;
      parentPending = false;
    },
  };
}

test("safe hold requires explicit memory-file consent, resumes new observations and reviews the original independently", async ({
  page,
}) => {
  const f = await boundaries(page, "partial");
  await page.goto(origin);
  await page.getByLabel("端末から選ぶ", { exact: true }).setInputFiles([
    photo("old.png"),
    {
      name: "old.mp4",
      mimeType: "video/mp4",
      buffer: Buffer.from("old video"),
    },
  ]);
  const active = page.getByTestId("observation-form");
  await active.getByTestId("save-observation").click();
  await expect(active.getByTestId("save-notice")).toContainText("残り1件は未確定");
  const oldReservations = f.reservations();
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("画面のメモリにしか");
    await dialog.dismiss();
  });
  await active.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(active.getByText("前の観察に未確認の写真・動画があります")).toBeVisible();
  await expect(active.locator("li").filter({ hasText: "old.mp4" })).toBeVisible();
  await expect(active.locator("video")).toHaveAttribute("src", /^blob:/);
  await active
    .locator("section")
    .first()
    .screenshot({ path: test.info().outputPath("hold-warning.png") });
  page.once("dialog", (dialog) => dialog.accept());
  await active.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(page.getByText("保留中の保存操作を確認する（1件）")).toBeVisible();
  await expect(active.getByTestId("save-observation")).toBeEnabled();
  await page.reload();
  await expect(active.getByTestId("save-observation")).toBeEnabled();
  for (let n = 0; n < 2; n++) {
    await active.getByLabel("端末から選ぶ", { exact: true }).setInputFiles([
      photo(`new-${n}.png`),
      {
        name: `new-${n}.mp4`,
        mimeType: "video/mp4",
        buffer: Buffer.from(`new video ${n}`),
      },
    ]);
    await active.getByTestId("save-observation").click();
    await expect(active.getByTestId("save-notice")).toContainText("写真・動画2件を保存しました");
    await active.getByRole("button", { name: "次の観察を記録", exact: true }).click();
  }
  expect(new Set(f.parents().map((parent) => parent[1])).size).toBe(3);
  expect(
    f
      .reservations()
      .slice(2)
      .every((r) => r.observation_id !== oldReservations[0].observation_id),
  ).toBe(true);
  await page.getByText("保留中の保存操作を確認する（1件）").click();
  await page
    .locator("summary")
    .filter({ hasText: /^保留した観察 / })
    .click();
  const held = page.getByTestId("held-observation-form");
  await expect(held).toContainText(oldReservations[0].observation_id);
  await expect(held).toContainText("old.mp4");
  expect(
    await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(false); // Metadata-only holds must not obstruct the new form/navigation.
  await active.getByLabel("端末から選ぶ", { exact: true }).setInputFiles(photo("new-draft.png"));
  f.recover();
  await held.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await expect(held.getByLabel("同じ原本を再選択", { exact: true })).toHaveCount(1);
  await expect(held.getByLabel("同じ原本を再選択", { exact: true })).toBeEnabled();
  await held
    .getByLabel("同じ原本を再選択", { exact: true })
    .setInputFiles({ name: "other.jpg", mimeType: "image/jpeg", buffer: png });
  await expect(held).toContainText("同一性を確認できません");
  await held
    .getByLabel("同じ原本を再選択", { exact: true })
    .setInputFiles({ name: "old.mp4", mimeType: "video/mp4", buffer: Buffer.from("old video") });
  let releaseVerification!: () => void;
  const verifying = new Promise<void>((resolve) => {
    releaseVerification = resolve;
  });
  await page.route("**/synthetic-verify", async (route) => {
    await verifying;
    await route.fulfill({ json: { ok: true } });
  });
  await page.getByRole("button", { name: "Synthetic same-binding refresh", exact: true }).click();
  try {
    await expect(held).toHaveCount(0);
    await expect(page.getByText("保留中の保存操作を確認する（1件）")).toHaveCount(0);
    await expect(page.locator("summary").filter({ hasText: /^保留した観察 / })).toHaveCount(0);
    expect(await page.locator("body").textContent()).not.toContain("old.mp4");
  } finally {
    releaseVerification();
  }
  await expect(active.getByAltText("new-draft.png の保存前プレビュー")).toBeVisible();
  await page
    .locator("summary")
    .filter({ hasText: /^保留した観察 / })
    .click();
  await expect(held.locator("video")).toHaveAttribute("src", /^blob:/);
  await active.getByLabel("名前（和名など、不明なら空欄可）").fill("次の観察の入力途中");
  await held.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await expect(held.getByTestId("save-notice")).toContainText("写真・動画2件を保存しました");
  expect(f.reservations()).toHaveLength(6);
  expect(f.reservations().slice(0, 2)).toEqual(oldReservations);
  await expect(active.getByTestId("save-observation")).toBeEnabled();
  await expect(active.getByAltText("new-draft.png の保存前プレビュー")).toBeVisible();
  await expect(active.getByLabel("名前（和名など、不明なら空欄可）")).toHaveValue(
    "次の観察の入力途中",
  );
  expect(f.observations()).toBe(3);
  await page.getByRole("button", { name: "Synthetic auth expiry", exact: true }).click();
  await expect(page.getByText("old.mp4", { exact: false })).toHaveCount(0);
  await expect(page.getByText("保留中の保存操作を確認する（1件）")).toHaveCount(0);
});

test("hold write failure keeps the active operation and its File; repeated holds never overwrite another record", async ({
  page,
}) => {
  await boundaries(page, "denied");
  await page.goto(origin);
  const active = page.getByTestId("observation-form");
  await active.getByLabel("端末から選ぶ", { exact: true }).setInputFiles(photo("first.png"));
  await active.getByTestId("save-observation").click();
  await expect(active.getByText("前の観察に未確認の写真・動画があります")).toBeVisible();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("satoyama.observation-media.holds.v1:"))
        throw new DOMException("full", "QuotaExceededError");
      write.call(this, key, value);
    };
    (window as unknown as { restoreStorage: () => void }).restoreStorage = () => {
      Storage.prototype.setItem = write;
    };
  });
  page.once("dialog", (dialog) => dialog.accept());
  await active.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(active).toContainText("切り替えませんでした");
  await expect(active.getByAltText("first.png の保存前プレビュー")).toBeVisible();
  await page.evaluate(() => (window as unknown as { restoreStorage: () => void }).restoreStorage());
  page.once("dialog", (dialog) => dialog.accept());
  await active.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(page.getByText("保留中の保存操作を確認する（1件）")).toBeVisible();
  await active.getByLabel("端末から選ぶ", { exact: true }).setInputFiles(photo("second.png"));
  await active.getByTestId("save-observation").click();
  await expect(active.getByText("前の観察に未確認の写真・動画があります")).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await active.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(page.getByText("保留中の保存操作を確認する（2件）")).toBeVisible();
  const records = await page.evaluate(() =>
    JSON.parse(
      Object.entries(sessionStorage).find(([key]) =>
        key.startsWith("satoyama.observation-media.holds.v1:"),
      )![1],
    ),
  );
  expect(
    records.held.map((record: { batch: string }) => JSON.parse(record.batch).entries[0].name),
  ).toEqual(["first.png", "second.png"]);
  await page.getByRole("button", { name: "Synthetic binding change", exact: true }).click();
  await expect(page.getByText(/保留中の保存操作を確認する/)).toHaveCount(0);
});

test("a Queue-only parent can be held and later synced without using the new observation", async ({
  page,
}) => {
  const f = await boundaries(page, "parent-pending");
  await page.goto(origin);
  const active = page.getByTestId("observation-form");
  await active.getByLabel("端末から選ぶ", { exact: true }).setInputFiles(photo("pending.png"));
  await active.getByTestId("save-observation").click();
  await expect(active.getByTestId("save-notice")).toContainText("サーバー保存を確認中");
  page.once("dialog", (dialog) => dialog.accept());
  await active.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(active.getByTestId("save-observation")).toBeEnabled();
  f.recover();
  await page.getByText("保留中の保存操作を確認する（1件）").click();
  await page
    .locator("summary")
    .filter({ hasText: /^保留した観察 / })
    .click();
  const held = page.getByTestId("held-observation-form");
  await held.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await held.getByLabel("同じ原本を再選択", { exact: true }).setInputFiles(photo("pending.png"));
  await held.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await expect(held.getByTestId("save-notice")).toContainText("写真・動画1件を保存しました");
  expect(f.observations()).toBe(1);
});

for (const mimes of [["image/jpeg"], ["video/mp4"], ["image/jpeg", "video/mp4"]]) {
  test(`original MIME agrees with finalized server-boundary receipts: ${mimes.join(" + ")}`, async ({
    page,
  }) => {
    const f = await boundaries(page);
    await page.goto(origin);
    await page.getByLabel("端末から選ぶ", { exact: true }).setInputFiles(
      mimes.map((mime, i) => ({
        name: mime.startsWith("video") ? "1000021179.mp4" : `photo-${i}.jpg`,
        mimeType: mime,
        buffer: Buffer.from(`original bytes ${i}`),
      })),
    );
    await page.getByTestId("save-observation").click();
    await expect(page.getByTestId("save-notice")).toContainText(
      `観察と写真・動画${mimes.length}件を保存しました`,
    );
    expect(f.receipts().map((r) => r.verified_mime_type)).toEqual(mimes);
    expect(new Set(f.receipts().map((r) => r.operation_id)).size).toBe(mimes.length);
    await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "保存した観察を見る", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "次の観察を記録", exact: true }).click();
    await expect(page.getByTestId("save-observation")).toBeEnabled();
  });
}

test("camera read failure remains unsaved and gives Japanese standard-camera guidance", async ({
  page,
}) => {
  const f = await boundaries(page);
  await page.addInitScript(() => {
    File.prototype.arrayBuffer = async function () {
      throw new DOMException(
        "The requested file could not be read, typically due to permission problems",
        "NotReadableError",
      );
    };
  });
  await page.goto(origin);
  await page.getByLabel("写真を撮る", { exact: true }).setInputFiles(photo("camera.png"));
  await expect(page.getByText(/写真・動画を読み取れません/)).toBeVisible();
  await expect(page.getByText(/標準カメラで撮影して原本を保管/)).toBeVisible();
  await expect(page.getByAltText(/保存前プレビュー/)).toHaveCount(0);
  expect(f.observations()).toBe(0);
  expect(f.uploads()).toBe(0);
  expect(f.receipts()).toEqual([]);
  await expect(page.getByText("正式保存済み", { exact: true })).toHaveCount(0);
});

test("an existing legacy MP4 label cannot be re-certified by its JPEG Media receipt", async ({
  page,
}) => {
  const f = await boundaries(page);
  await page.goto(origin);
  await page
    .getByLabel("端末から選ぶ", { exact: true })
    .setInputFiles({ name: "correct.jpg", mimeType: "image/jpeg", buffer: png });
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("観察と写真・動画1件を保存しました");
  await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((name) =>
      name.startsWith("satoyama.observation-media.v1:"),
    )!;
    const saved = JSON.parse(sessionStorage.getItem(key)!);
    delete saved.entries[0].original;
    saved.entries[0].name = "1000021179.mp4";
    sessionStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  await page.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await expect(page.getByTestId("save-notice")).toContainText(
    "Mediaの正式receiptは確認済み・選択原本との対応は未確認",
  );
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toHaveCount(0);
  expect(f.receipts().map((r) => r.verified_mime_type)).toEqual(["image/jpeg"]);
  expect(f.uploads()).toBe(1);
  const journal = await page.evaluate(() =>
    Object.values(sessionStorage).find((value) => value.includes("1000021179.mp4")),
  );
  expect(journal).toBeTruthy();
  await page.getByRole("button", { name: "新しい観察を記録", exact: true }).click();
  await expect(page.getByTestId("observation-form").getByTestId("save-observation")).toBeEnabled();
  await page.reload();
  await page.getByText("保留中の保存操作を確認する（1件）").click();
  await page
    .locator("summary")
    .filter({ hasText: /^保留した観察 / })
    .click();
  const held = page.getByTestId("held-observation-form");
  await held.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await expect(held.getByTestId("save-notice")).toContainText(
    "Mediaの正式receiptは確認済み・選択原本との対応は未確認",
  );
  await expect(held.getByRole("button", { name: "次の観察を記録", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("observation-form").getByTestId("save-observation")).toBeEnabled();
  expect(f.uploads()).toBe(1);
});

for (const action of ["Synthetic auth expiry", "Synthetic binding change"]) {
  test(`a camera read completing after ${action} cannot add or send the previous binding's File`, async ({
    page,
  }) => {
    const f = await boundaries(page);
    await page.goto(origin);
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        await new Promise<void>((resolve) => {
          (window as unknown as { releaseRead: () => void }).releaseRead = resolve;
        });
        return read.call(this);
      };
    });
    await page.getByLabel("写真を撮る", { exact: true }).setInputFiles(photo("private-camera.png"));
    await expect(page.getByTestId("save-observation")).toBeDisabled();
    await page.getByRole("button", { name: action, exact: true }).click();
    await page.evaluate(() => (window as unknown as { releaseRead: () => void }).releaseRead());
    await expect(page.getByText("private-camera.png", { exact: true })).toHaveCount(0);
    await expect(page.getByAltText(/保存前プレビュー/)).toHaveCount(0);
    expect(f.observations()).toBe(0);
    expect(f.uploads()).toBe(0);
    expect(f.receipts()).toEqual([]);
  });
}

test("P0 unreadable MP4 is never relabelled as saved by a different JPEG reselect", async ({
  page,
}) => {
  const f = await boundaries(page);
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer;
    let videoReads = 0;
    File.prototype.arrayBuffer = function () {
      if (this.name === "1000021179.mp4" && ++videoReads > 1)
        return Promise.reject(new DOMException("expired URI", "NotReadableError"));
      return read.call(this);
    };
  });
  await page.goto(origin);
  await page.getByLabel("端末から選ぶ", { exact: true }).setInputFiles([
    { name: "correct.jpg", mimeType: "image/jpeg", buffer: png },
    { name: "1000021179.mp4", mimeType: "video/mp4", buffer: Buffer.from("video") },
  ]);
  await page.getByTestId("save-observation").click();
  const status = page.getByTestId("save-notice");
  await expect(status).toContainText("1件は正式確定、残り1件は未確定");
  await page
    .getByLabel("同じ原本を再選択", { exact: true })
    .setInputFiles({ name: "another.jpg", mimeType: "image/jpeg", buffer: png });
  await expect(status).toContainText(/同一性を確認できません/);
  await page.getByRole("button", { name: "同じ保存操作を再確認", exact: true }).click();
  await expect(status).toContainText("残り1件は未確定");
  await expect(status).not.toContainText(/1000021179.mp4.*正式保存済み/);
  await expect(status.locator("p").filter({ hasText: "1000021179.mp4" })).not.toContainText(
    "正式保存済み",
  );
  await expect(status.locator("p").filter({ hasText: "correct.jpg" })).toContainText(
    "正式保存済み",
  );
  expect(f.receipts().map((r) => r.verified_mime_type)).toEqual(["image/jpeg"]);
  expect(f.uploads()).toBe(1);
  await expect(page.getByRole("button", { name: "次の観察を記録", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /別の写真や動画を追加/ })).toBeVisible();
});

test("reads before clearing input, then retains memory bytes; controls are large and legacy notice never overlays them", async ({
  page,
}) => {
  await boundaries(page);
  await page.goto(origin);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const r = indexedDB.open("satoyama-field-queue");
        r.onsuccess = () => {
          r.result.close();
          resolve();
        };
      }),
  );
  await page.reload();
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    (window as unknown as { releaseRead: () => void }).releaseRead = () => {};
    let first = true;
    File.prototype.arrayBuffer = async function () {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => {
          (window as unknown as { releaseRead: () => void }).releaseRead = resolve;
        });
      }
      return read.call(this);
    };
  });
  const input = page.getByLabel("写真を撮る", { exact: true });
  await input.setInputFiles(photo("camera.png"));
  await expect(page.getByTestId("save-observation")).toBeDisabled();
  expect(await input.evaluate((element: HTMLInputElement) => element.files?.length)).toBe(1);
  await page.evaluate(() => (window as unknown as { releaseRead: () => void }).releaseRead());
  await expect(page.getByAltText("camera.png の保存前プレビュー")).toBeVisible();
  expect(await input.inputValue()).toBe("");
  for (const name of ["写真を撮る", "動画を撮る", "端末から選ぶ"]) {
    const button = page.getByRole("button", { name, exact: true });
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByLabel(name, { exact: true })).toBeHidden();
  }
  await expect(page.getByLabel("動画を撮る", { exact: true })).toHaveAttribute(
    "capture",
    "environment",
  );
  const legacy = page.getByRole("status").filter({ hasText: "旧形式データは隔離中" });
  await expect(legacy).toBeVisible();
  expect(await legacy.evaluate((element) => getComputedStyle(element).position)).toBe("static");
  await page.screenshot({
    path: test.info().outputPath("android-input-controls.png"),
    fullPage: true,
  });
});
test("photos first, remove one, fill fields, double tap → one observation and two receipts", async ({
  page,
}) => {
  const f = await boundaries(page);
  await page.goto(origin);
  await page
    .getByLabel("端末から選ぶ")
    .setInputFiles([photo("one.png"), photo("two.png"), photo("remove.png")]);
  await page.getByRole("button", { name: "この選択を除外" }).last().click();
  await expect(page.getByAltText(/保存前プレビュー/)).toHaveCount(2);
  await page.getByLabel("名前（和名など、不明なら空欄可）").fill("テスト観察");
  await page.getByTestId("save-observation").evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await expect(page.getByTestId("save-notice")).toContainText("観察と写真・動画2件を保存しました");
  expect(f.observations()).toBe(1);
  expect(f.uploads()).toBe(2);
  expect(f.calls[0]).toBe("observation");
  await page.getByRole("button", { name: "Inspect synthetic queue" }).click();
  await expect(page.locator("#queue-proof")).not.toHaveText("");
  const rows = JSON.parse(await page.locator("#queue-proof").innerText());
  expect(rows).toHaveLength(1);
  expect(rows[0].kind).toBe("observation");
  await page
    .getByTestId("observation-form")
    .screenshot({ path: test.info().outputPath("saved.png") });
});
test("information first and no-photo save keep count confirmation; next observation remains available", async ({
  page,
}) => {
  const f = await boundaries(page);
  await page.goto(origin);
  await page.getByLabel("名前（和名など、不明なら空欄可）").fill("写真なし");
  await page.getByRole("spinbutton", { name: /^個体数/ }).fill("3");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("count-basis-confirmation")).toBeVisible();
  await page.getByTestId("confirm-count-basis").click();
  await expect(page.getByTestId("save-notice")).toContainText(
    "観察を保存しました（写真・動画なし）",
  );
  expect(f.uploads()).toBe(0);
  await page.getByRole("button", { name: "次の観察を記録" }).click();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
});
test("partial uncertainty survives reload and reconciles original operation without a second observation", async ({
  page,
}) => {
  const f = await boundaries(page, "partial");
  await page.goto(origin);
  await page.getByLabel("端末から選ぶ").setInputFiles([photo("one.png"), photo("two.png")]);
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("1件は正式確定、残り1件は未確定");
  expect(f.calls.filter((c) => c === "reserve")).toHaveLength(2);
  f.recover();
  page.on("dialog", (dialog) => dialog.accept());
  await page.reload();
  await page.getByRole("button", { name: "同じ保存操作を再確認" }).click();
  // Missing bytes after reload stay unresolved. Selecting the exact original is explicit.
  await expect(page.getByTestId("save-notice")).toContainText("残り1件は未確定");
  await page.getByLabel("同じ原本を再選択").setInputFiles(photo("two.png"));
  await page.getByRole("button", { name: "同じ保存操作を再確認" }).click();
  await expect(page.getByTestId("save-notice")).toContainText("観察と写真・動画2件を保存しました");
  expect(f.observations()).toBe(1);
  expect(f.calls.filter((c) => c === "reserve")).toHaveLength(2);
});
test("permission denial never claims photo success and auth loss hides file and receipt data", async ({
  page,
}) => {
  await boundaries(page, "denied");
  await page.goto(origin);
  await page.getByLabel("写真を撮る", { exact: true }).setInputFiles(photo("camera.png"));
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("原本を保管してください");
  await expect(page.getByText("正式保存済み", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Synthetic auth expiry" }).click();
  await expect(page.getByTestId("observation-form")).toHaveCount(0);
  await expect(page.getByText("camera.png", { exact: true })).toHaveCount(0);
});

test("photo time remains a candidate until explicitly adopted; source and count semantics survive save", async ({
  page,
}) => {
  await boundaries(page);
  await page.goto(origin);
  const time = page.locator('input[name="observed_at"]');
  await time.fill("2026-11-07T09:30");
  await page.getByLabel("端末から選ぶ").setInputFiles(photo("IMG20260823100039.png"));
  await expect(time).toHaveValue("2026-11-07T09:30");
  await page.getByRole("button", { name: "この原本の日時候補を確認" }).click();
  await expect(page.getByText(/ファイル名の日時（/)).toBeVisible();
  await expect(time).toHaveValue("2026-11-07T09:30");
  await page.getByRole("button", { name: "この候補を確認して観察日時に採用" }).first().click();
  await expect(time).toHaveValue("2026-08-23T10:00:39");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("観察と写真・動画1件を保存しました");
  await page.getByRole("button", { name: "Inspect synthetic queue" }).click();
  await expect(page.locator("#queue-proof")).not.toHaveText("");
  const [row] = JSON.parse(await page.locator("#queue-proof").innerText());
  expect(row.payload.observed_at_source).toBe("filename");
  expect(row.payload.count_value).toBeNull();
  expect(row.payload.count_basis).toBe("not_counted");
});

test("visible cards use safe counts and small M4 images; offscreen cards do not preload; expiry revokes Blobs", async ({
  page,
}) => {
  const lists: string[] = [];
  const deliveries: string[] = [];
  await page.route("**/synthetic-list?*", (route) => {
    const id = new URL(route.request().url()).searchParams.get("observation")!;
    lists.push(id);
    return route.fulfill({
      json: [
        {
          media_asset_id: "00000000-0000-4000-8000-000000000006",
          observation_id: id,
          media_type: "image",
          media_role: "original",
          display_order: 0,
        },
      ],
    });
  });
  await page.route("**/api/media/*/delivery?*", (route) => {
    deliveries.push(route.request().url());
    return route.fulfill({ contentType: "image/png", body: png });
  });
  await page.goto(`${origin}/gallery`);
  await expect(page.getByAltText("本人の代表写真")).toBeVisible();
  await expect(page.getByAltText("写真の小容量プレビュー")).toBeVisible();
  expect(lists).toEqual(["00000000-0000-4000-8000-000000000005"]);
  expect(deliveries.every((url) => url.includes("class=thumbnail&version=1"))).toBe(true);
  const urls = await page
    .locator("img")
    .evaluateAll((images) => images.map((image) => (image as HTMLImageElement).src));
  await page.getByRole("button", { name: "Synthetic auth expiry" }).click();
  await expect(page.locator("img")).toHaveCount(0);
  expect(
    await page.evaluate(
      async (values) =>
        Promise.all(
          values.map(async (value) => {
            try {
              await fetch(value);
              return true;
            } catch {
              return false;
            }
          }),
        ),
      urls,
    ),
  ).toEqual([false, false]);
});
test("an unrelated finalized thumbnail and scroll retain the authorized list image", async ({
  page,
}) => {
  const firstObservation = "00000000-0000-4000-8000-000000000005";
  const firstMedia = "00000000-0000-4000-8000-000000000006";
  const listCalls: string[] = [];
  const deliveryCalls: string[] = [];
  await page.route("**/synthetic-list?*", (route) => {
    const id = new URL(route.request().url()).searchParams.get("observation")!;
    listCalls.push(id);
    return route.fulfill({
      json: [
        {
          media_asset_id: id === firstObservation ? firstMedia : crypto.randomUUID(),
          observation_id: id,
          media_type: "image",
          media_role: "original",
          display_order: 0,
        },
      ],
    });
  });
  await page.route("**/api/media/*/delivery?*", (route) => {
    deliveryCalls.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: "image/png", body: png });
  });
  await page.goto(`${origin}/gallery?generate`);
  const first = page.getByTestId("native-media-summary").first().getByRole("img");
  await expect(first).toBeVisible();
  const url = (await first.getAttribute("src"))!;
  await page.getByRole("button", { name: "Generate other thumbnail" }).click();
  await expect(page.getByRole("button", { name: "Other thumbnail ready" })).toBeVisible();
  const second = page.getByTestId("native-media-summary").last();
  await second.scrollIntoViewIfNeeded();
  await expect(second.getByRole("img")).toBeVisible();
  await first.scrollIntoViewIfNeeded();
  await expect(first).toHaveAttribute("src", url);
  expect(listCalls.filter((id) => id === firstObservation)).toHaveLength(1);
  expect(deliveryCalls.filter((path) => path.includes(firstMedia))).toHaveLength(1);
});

test("thumbnail failure keeps authorized counts and never fetches an original", async ({
  page,
}) => {
  const deliveries: string[] = [];
  await page.route("**/synthetic-list?*", (route) =>
    route.fulfill({
      json: [
        {
          media_asset_id: "00000000-0000-4000-8000-000000000006",
          observation_id: "00000000-0000-4000-8000-000000000005",
          media_type: "image",
          media_role: "original",
          display_order: 0,
        },
      ],
    }),
  );
  await page.route("**/api/media/*/delivery?*", (route) => {
    deliveries.push(route.request().url());
    return route.fulfill({ status: 404 });
  });
  await page.goto(`${origin}/gallery`);
  await expect(page.getByText("画像表示不可", { exact: true })).toBeVisible();
  await expect(page.getByText("写真1件・動画0件", { exact: true })).toBeVisible();
  expect(deliveries.every((url) => url.includes("class=thumbnail"))).toBe(true);
});
test("backfills a synced representative through M4 and reuses it after reload", async ({
  page,
}) => {
  const events: string[] = [];
  let ready = false;
  await page.route("**/synthetic-list?*", (route) =>
    route.fulfill({
      json: [
        {
          media_asset_id: "00000000-0000-4000-8000-000000000006",
          observation_id: "00000000-0000-4000-8000-000000000005",
          media_type: "image",
          media_role: "original",
          display_order: 0,
        },
      ],
    }),
  );
  await page.route("**/api/media/*/delivery?*", (route) => {
    const kind = new URL(route.request().url()).searchParams.get("class")!;
    events.push(kind);
    return ready
      ? route.fulfill({ contentType: "image/png", body: png })
      : route.fulfill({ status: 503 });
  });
  await page.route("**/api/media/*/thumbnail", (route) => {
    events.push(route.request().method());
    expect(route.request().postData()).toBeNull();
    ready = true;
    return route.fulfill({ status: 204 });
  });
  await page.goto(`${origin}/gallery?generate`);
  await expect(page.getByAltText("本人の代表写真")).toBeVisible();
  expect(events).toEqual(["thumbnail", "POST", "thumbnail"]);
  await page.reload();
  await expect(page.getByAltText("本人の代表写真")).toBeVisible();
  expect(events).toEqual(["thumbnail", "POST", "thumbnail", "thumbnail"]);
  await page.goto(`${origin}/gallery?generate&off`);
  await expect(page.getByText("写真1件・動画0件", { exact: true })).toBeVisible();
  await expect(page.getByAltText("本人の代表写真")).toHaveCount(0);
  expect(events).toEqual(["thumbnail", "POST", "thumbnail", "thumbnail"]);
});

test("refused safe list discloses neither hidden media counts nor a representative image", async ({
  page,
}) => {
  await page.route("**/synthetic-list?*", (route) => route.fulfill({ status: 403 }));
  await page.route("**/api/media/*/delivery?*", (route) => route.fulfill({ status: 403 }));
  await page.goto(`${origin}/gallery`);
  await expect(page.getByText("写真・動画の一覧を取得できません", { exact: true })).toBeVisible();
  await expect(page.getByText("写真0件・動画0件", { exact: true })).toHaveCount(0);
  await expect(page.locator("img")).toHaveCount(0);
});

test("a changed full binding never receives the previous binding's selected original", async ({
  page,
}) => {
  const f = await boundaries(page);
  await page.goto(origin);
  await page.getByLabel("端末から選ぶ").setInputFiles(photo("private-old-binding.png"));
  await expect(page.getByAltText(/保存前プレビュー/)).toHaveCount(1);
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await expect(page.getByText("private-old-binding.png", { exact: true })).toHaveCount(0);
  await expect(page.getByAltText(/保存前プレビュー/)).toHaveCount(0);
  expect(f.calls).toEqual([]);
});
test("same-binding revalidation suspends the form and preserves the selected File until verified", async ({
  page,
}) => {
  const f = await boundaries(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/synthetic-verify", async (route) => {
    await held;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto(origin);
  await page.getByLabel("端末から選ぶ").setInputFiles(photo("retained.png"));
  await page.getByRole("button", { name: "Synthetic same-binding refresh" }).click();
  try {
    await expect(page.getByTestId("observation-form")).toHaveCount(0);
    expect(f.calls).toEqual([]);
  } finally {
    release();
  }
  await expect(page.getByText("retained.png", { exact: true })).toBeVisible();
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("観察と写真・動画1件を保存しました");
});

async function savePhotoAndOpenGallery(page: Page) {
  await page.goto(origin);
  // Use browser-generated bytes so both image decoding and WebP encoding are real.
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 24;
    canvas.getContext("2d")!.fillRect(0, 0, 32, 24);
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((value) => resolve(value!), "image/png"),
    );
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  await page
    .getByLabel("端末から選ぶ")
    .setInputFiles({ name: "cache-source.png", mimeType: "image/png", buffer: Buffer.from(bytes) });
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("観察と写真・動画1件を保存しました");
  await page.getByRole("button", { name: "Open saved gallery" }).click();
  // The styled fixture retains scroll; real route navigation starts at the top.
  // Bring the card into view rather than bypassing its lazy authorization/load boundary.
  await page.getByTestId("native-media-summary").scrollIntoViewIfNeeded();
}
test("finalized-only local thumbnail/preview uses fresh server authorization and server counts, while M4 original stays explicit", async ({
  page,
}) => {
  const f = await boundaries(page, "local-display");
  const originals: string[] = [];
  await page.route("**/api/media/*/delivery?*", (route) => {
    const url = route.request().url();
    if (url.endsWith("class=original")) {
      originals.push(url);
      return route.fulfill({ contentType: "image/png", body: png });
    }
    return route.fulfill({ status: 404 });
  });
  await savePhotoAndOpenGallery(page);
  const image = page.getByAltText("本人の代表写真（この画面で生成した一時画像）");
  await expect(image).toBeVisible();
  await expect(page.getByText("写真2件・動画0件", { exact: true })).toBeVisible();
  expect(f.uploads()).toBe(1);
  expect(originals).toEqual([]);
  await page.getByRole("button", { name: "端末内プレビューを拡大" }).click();
  const preview = page.getByAltText("本人の一時プレビュー（原本ではありません）");
  await expect(preview).toBeVisible();
  const urls = [(await image.getAttribute("src"))!, (await preview.getAttribute("src"))!];
  await page.getByLabel("写真表示", { exact: true }).uncheck();
  await expect(image).toHaveCount(0);
  await expect(preview).toHaveCount(0);
  expect(
    await page.evaluate(
      async (values) =>
        Promise.all(
          values.map(async (value) => {
            try {
              await fetch(value);
              return true;
            } catch {
              return false;
            }
          }),
        ),
      urls,
    ),
  ).toEqual([false, false]);
  await page.getByLabel("写真表示", { exact: true }).check();
  await expect(image).toBeVisible();
  // ActiveNamespaceProvider performs this canonical refresh on pathname changes.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/synthetic-verify", async (route) => {
    await held;
    await route.fulfill({ json: { ok: true } });
  });
  const beforeRefresh = (await image.getAttribute("src"))!;
  await page.getByRole("button", { name: "Synthetic same-binding refresh" }).click();
  try {
    await expect(image).toHaveCount(0);
    expect(
      await page.evaluate(async (value) => {
        try {
          await fetch(value);
          return true;
        } catch {
          return false;
        }
      }, beforeRefresh),
    ).toBe(false);
  } finally {
    release();
  }
  await expect(image).toBeVisible();
  await expect(image).not.toHaveAttribute("src", beforeRefresh);
  await page.getByRole("button", { name: "写真を表示", exact: true }).first().click();
  await expect(page.getByAltText("本人が登録した原本")).toBeVisible();
  expect(originals).toHaveLength(1);
});
test("a cached preview cannot be reopened after creator-safe authorization is refused", async ({
  page,
}) => {
  await boundaries(page, "local-display");
  await page.route("**/api/media/*/delivery?*", (route) => route.fulfill({ status: 404 }));
  await savePhotoAndOpenGallery(page);
  await expect(page.getByAltText("本人の代表写真（この画面で生成した一時画像）")).toBeVisible();
  await page.route("**/synthetic-list?*", (route) => route.fulfill({ status: 403 }));
  await page.getByRole("button", { name: "端末内プレビューを拡大" }).click();
  await expect(page.getByAltText("本人の一時プレビュー（原本ではありません）")).toHaveCount(0);
  await expect(
    page.getByText("原本を表示できません。現在の閲覧資格・配信の利用可否をご確認ください。", {
      exact: true,
    }),
  ).toBeVisible();
  await page.getByLabel("写真表示", { exact: true }).uncheck();
  await page.getByLabel("写真表示", { exact: true }).check();
  await expect(page.getByText("写真・動画の一覧を取得できません", { exact: true })).toBeVisible();
  await expect(page.getByAltText("本人の代表写真（この画面で生成した一時画像）")).toHaveCount(0);
});
test("logout/expiry removes local images and URLs; reloading retains only R3 operation descriptors", async ({
  page,
}) => {
  await boundaries(page, "local-display");
  await page.route("**/api/media/*/delivery?*", (route) => route.fulfill({ status: 404 }));
  await savePhotoAndOpenGallery(page);
  const image = page.getByAltText("本人の代表写真（この画面で生成した一時画像）");
  await expect(image).toBeVisible();
  const url = (await image.getAttribute("src"))!;
  const databases = await page.evaluate(async () =>
    (await indexedDB.databases()).map((db) => db.name),
  );
  expect(databases.every((name) => !name?.includes("thumbnail"))).toBe(true);
  await page.getByRole("button", { name: "Synthetic auth expiry" }).click();
  await expect(image).toHaveCount(0);
  expect(
    await page.evaluate(async (value) => {
      try {
        await fetch(value);
        return true;
      } catch {
        return false;
      }
    }, url),
  ).toBe(false);
  await page.reload();
  await page.getByRole("button", { name: "Open saved gallery" }).click();
  await expect(image).toHaveCount(0);
  await expect(page.getByRole("button", { name: "端末内プレビューを拡大" })).toHaveCount(0);
});
