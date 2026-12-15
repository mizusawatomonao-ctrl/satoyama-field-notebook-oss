import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";

let harness: Server;
let origin: string;
test.beforeAll(async () => {
  const result = await build({
    entryPoints: ["tests/fixtures/lf-e0.tsx"],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    minify: true,
    alias: {
      "@/components/installation/active-namespace-provider": path.resolve(
        "tests/fixtures/lf-e0-namespace.ts",
      ),
      "@/lib/installation/namespace": path.resolve("tests/fixtures/lf-e0-namespace.ts"),
      "@/app/login/actions": path.resolve("tests/fixtures/lf-e1-b-actions.ts"),
      "@/lib/field/sync-actions": path.resolve("tests/fixtures/lf-e1-b-actions.ts"),
    },
    // Exercise the reused photo/D/logout components as shipped in Production.
    // Only identity and external sign-out remain isolated synthetic boundaries.
    define: { "process.env.NODE_ENV": '"production"' },
  });
  harness = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(result.outputFiles[0].contents);
    } else if (req.url === "/login") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<!doctype html><p>Signed out fixture</p>");
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        '<!doctype html><html lang="ja"><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>',
      );
    }
  });
  await new Promise<void>((resolve) => harness.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(harness.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    harness.close((error) => (error ? reject(error) : resolve())),
  );
});

test("LF-E0 camera File → commit → reload → photo-only → preview → individual export, with no external writes", async ({
  page,
}) => {
  const external: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      external.push(route.request().method());
      await route.abort();
    } else await route.continue();
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  const input = page.getByLabel("写真を撮影", { exact: true });
  await expect(input).toBeEnabled();
  // Valid tiny PNG. The exact received bytes must survive download unchanged.
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1sAAAAASUVORK5CYII=",
    "base64",
  );
  await input.setInputFiles({ name: "synthetic.png", mimeType: "image/png", buffer: bytes });
  await expect(page.getByText("アプリ内保存済み ·", { exact: false })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  await expect(page.getByText("synthetic.png", { exact: true })).toBeVisible();
  await expect(page.getByText("未整理・未関連付け", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "写真だけ残す", exact: true }).click();
  // A click dispatch is not a metadata commit; only reload after persisted intent renders.
  await expect(page.getByText("写真のみ保管 ·", { exact: false })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  await expect(page.getByText("写真のみ保管 ·", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "写真を拡大", exact: true }).click();
  const photo = page.getByAltText("選択したアプリ内原本");
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(1);
  await page.getByRole("button", { name: "拡大を閉じる" }).click();
  await expect(photo).toHaveCount(0);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "この原本を書き出す" }).click();
  const download = await downloaded;
  expect(await readFile((await download.path())!)).toEqual(bytes);
  await expect(page.getByText("書出し要求済み・保存先は未確認", { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  await expect(page.getByText("書出し要求済み・保存先は未確認", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "保存先でこの写真を開き、内容を確認しました" }).click();
  await expect(
    page.getByText("保存先は本人確認済み（OSによる保存証明ではありません）", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Synthetic auth expiry" }).click();
  await expect(page.getByText("synthetic.png", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/本人の保管状況を安全に確認できるまで/)).toBeVisible();
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test("LF-E0 development route is a Production HTTP 404, including RSC requests", async ({
  request,
}) => {
  for (const path of ["/dev/local-photos", "/dev/local-photos/nested"]) {
    for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
      const response = await request.get(path, { headers, maxRedirects: 0 });
      expect(response.status()).toBe(404);
      expect(await response.text()).not.toContain("写真のローカル保全");
    }
  }
  // Next canonicalizes a trailing slash before proxy; its destination is also 404.
  expect((await request.get("/dev/local-photos/")).status()).toBe(404);
});

async function custodyRecords(page: import("@playwright/test").Page) {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).find((db) =>
      db.name?.startsWith("satoyama-field-queue-v2-"),
    )!.name!;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const rows = await Promise.all(
        Array.from(db.objectStoreNames).map(
          (name) =>
            new Promise<{ name: string; rows: Record<string, unknown>[] }>((resolve, reject) => {
              const request = db.transaction(name).objectStore(name).getAll();
              request.onsuccess = () => resolve({ name, rows: request.result });
              request.onerror = () => reject(request.error);
            }),
        ),
      );
      for (const table of rows)
        for (const row of table.rows)
          if (row.blob instanceof Blob)
            row.blob = [...new Uint8Array(await row.blob.arrayBuffer())];
      return rows;
    } finally {
      db.close();
    }
  });
}

test("LF-E1-B real LogoutGuard refuses unresolved photos, offers preservation/cancel, and never runs legacy export", async ({
  page,
}) => {
  await page.goto(origin);
  await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  await page.getByLabel("写真を撮影", { exact: true }).setInputFiles({
    name: "guard.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from([255, 216, 0, 255, 217]),
  });
  await expect(page.getByText("guard.jpg", { exact: true })).toBeVisible();
  const before = await custodyRecords(page);
  const guard = page.getByRole("region", { name: "写真保全と安全なログアウト" });
  await guard.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect(guard.getByRole("dialog")).toContainText("未解決の写真");
  await expect(guard).toContainText("この写真保全画面には同期経路がありません");
  await expect(guard.getByRole("button", { name: /今すぐ送信|書き出して隔離|破棄/ })).toHaveCount(
    0,
  );
  await guard.getByRole("button", { name: "ログアウトを中止する" }).click();
  expect(await custodyRecords(page)).toEqual(before);
  await guard.getByRole("button", { name: "ログアウト", exact: true }).click();
  await guard.getByRole("button", { name: "保管状況を再確認してログアウト" }).click();
  await expect(guard.getByRole("alert")).toContainText("完了は確認できません");
  expect(await custodyRecords(page)).toEqual(before);
  await expect(page.getByLabel("Synthetic signout seal")).toBeEmpty();
  await guard.getByRole("button", { name: "ログアウト", exact: true }).click();
  await guard.getByRole("button", { name: "安全な退避・保全状況の確認へ進む" }).click();
  await expect(page.getByRole("button", { name: "保全状況・中断記録を読み直す" })).toBeInViewport();
  expect(await custodyRecords(page)).toEqual(before);
});

test("LF-E1-B complete file confirmation is separate from explicit logout; unknown signout remains sealed until explicit retry", async ({
  page,
}) => {
  await page.goto(origin);
  const refresh = page.getByRole("button", { name: "保全状況・中断記録を読み直す" });
  await refresh.click();
  const bytes = Buffer.from([255, 216, 69, 120, 105, 102, 0, 255, 217]);
  await page
    .getByLabel("写真を撮影", { exact: true })
    .setInputFiles({ name: "logout.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect(page.getByText("logout.jpg", { exact: true })).toBeVisible();
  await refresh.click();
  await page.getByRole("button", { name: "manifestと必要ファイルの退避を準備" }).click();
  const custody = page.getByRole("region", { name: "保全セットの退避と読取復旧" });
  for (const name of [/satoyama-custody-.* を書き出す/, /original-.* を書き出す/]) {
    const download = page.waitForEvent("download");
    await custody.getByRole("button", { name }).click();
    await download;
  }
  await expect(custody.getByText("書出し要求済み・保存先は未確認", { exact: true })).toHaveCount(2);
  await expect(custody.getByRole("checkbox")).toHaveCount(2);
  for (const checkbox of await custody.getByRole("checkbox").all()) await checkbox.check();
  await custody
    .getByRole("button", { name: "全必要ファイルの保存先確認を確定し、隔離する" })
    .click();
  await expect(custody.getByText(/本人確認済み・隔離済み/)).toBeVisible();
  await expect(page.getByLabel("Synthetic signout seal")).toBeEmpty();
  const isolated = (await custodyRecords(page)).filter(
    (table) => table.name !== "custody_switch_seals",
  );
  let calls = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/synthetic-signout", async (route) => {
    calls++;
    if (calls === 1) await pending;
    await route.fulfill({ status: calls === 1 ? 503 : 200 });
  });
  const guard = page.getByRole("region", { name: "写真保全と安全なログアウト" });
  await guard.getByRole("button", { name: "ログアウト", exact: true }).click();
  const finish = guard.getByRole("button", { name: "保管状況を再確認してログアウト" });
  // Same-event duplicate cannot enter D or call Auth twice.
  await finish.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(page.getByLabel("Synthetic signout seal")).toHaveText('["completion_unknown"]');
  expect(calls).toBe(1);
  await expect(page.getByLabel("写真を撮影", { exact: true })).toHaveCount(0);
  release();
  await expect(guard.getByRole("alert")).toContainText("完了は確認できません");
  const unknown = await custodyRecords(page);
  expect(unknown.filter((table) => table.name !== "custody_switch_seals")).toEqual(isolated);
  expect(unknown.find((table) => table.name === "custody_switch_seals")!.rows[0].state).toBe(
    "completion_unknown",
  );
  await guard.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect(guard).toContainText("前回のログアウト結果は不明");
  expect(calls).toBe(1);
  await guard.getByRole("button", { name: "保管状況を再確認してログアウト" }).click();
  await expect(page).toHaveURL(`${origin}/login`);
  expect(calls).toBe(2);
  const completed = await custodyRecords(page);
  expect(completed.find((table) => table.name === "custody_switch_seals")!.rows[0].state).toBe(
    "completed",
  );
  expect(completed.filter((table) => table.name !== "custody_switch_seals")).toEqual(isolated);
});

test("LF-E1-B auth expiry during signout never infers success and retains the durable unknown seal", async ({
  page,
}) => {
  await page.goto(origin);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  await page.route("**/synthetic-signout", async (route) => {
    calls++;
    await pending;
    await route.fulfill({ status: 200 });
  });
  const guard = page.getByRole("region", { name: "写真保全と安全なログアウト" });
  await guard.getByRole("button", { name: "ログアウト", exact: true }).click();
  await guard.getByRole("button", { name: "保管状況を再確認してログアウト" }).click();
  await expect(page.getByLabel("Synthetic signout seal")).toHaveText('["completion_unknown"]');
  await page.getByRole("button", { name: "Synthetic auth expiry", exact: true }).click();
  await expect(guard.getByRole("dialog")).toHaveCount(0);
  release();
  await expect(guard.getByRole("alert")).toContainText("完了は確認できません");
  await expect(page).toHaveURL(origin + "/");
  expect(calls).toBe(1);
  const records = await custodyRecords(page);
  expect(records.find((table) => table.name === "custody_switch_seals")!.rows[0].state).toBe(
    "completion_unknown",
  );
});

test("LF-E0 retains a failed File through same-binding refresh, retries once, and hides old photos on binding change", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const add = IDBObjectStore.prototype.add;
    let fail = true;
    IDBObjectStore.prototype.add = function (...args: Parameters<typeof add>) {
      if (this.name === "original_blobs" && fail) {
        fail = false;
        throw new DOMException("synthetic", "QuotaExceededError");
      }
      return add.apply(this, args);
    };
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  const input = page.getByLabel("写真を撮影", { exact: true });
  await expect(input).toBeEnabled();
  await input.setInputFiles({
    name: "retained.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from([255, 216, 0, 255, 217]),
  });
  await expect(page.getByText("原本未保存：この画面を閉じると", { exact: false })).toBeVisible();
  await expect(page.getByText("容量不足です。", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "保全状況・中断記録を読み直す" })).toBeDisabled();
  await page.getByRole("button", { name: "Synthetic same-binding refresh" }).click();
  await expect(page.getByText("原本未保存：この画面を閉じると", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "同じ写真の保存を再試行" }).click();
  await expect(page.getByText("retained.jpg", { exact: true })).toBeVisible();
  await expect(page.getByText("未関連付け写真：1 件", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Synthetic binding change" }).click();
  await expect(page.getByText("retained.jpg", { exact: true })).toHaveCount(0);
  await expect(page.getByText("未関連付け写真：1 件", { exact: true })).toHaveCount(0);
});

test("LF-E1-A partial export, interrupted handoff, read-only recovery, explicit isolation and external byte verification", async ({
  page,
}) => {
  const external: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin === origin) await route.continue();
    else {
      external.push(route.request().method());
      await route.abort();
    }
  });
  await page.goto(origin);
  const refresh = page.getByRole("button", { name: "保全状況・中断記録を読み直す" });
  await refresh.click();
  const bytes = Buffer.from([255, 216, 69, 120, 105, 102, 71, 80, 83, 255, 217]);
  await page
    .getByLabel("写真を撮影", { exact: true })
    .setInputFiles({ name: "custody.jpg", mimeType: "image/jpeg", buffer: bytes });
  await expect(page.getByText("custody.jpg", { exact: true })).toBeVisible();
  await refresh.click();
  await page.getByRole("button", { name: "manifestと必要ファイルの退避を準備" }).click();
  const custody = page.getByRole("region", { name: "保全セットの退避と読取復旧" });
  await expect(custody.getByRole("checkbox")).toHaveCount(2);
  await expect(page.getByLabel("写真を撮影", { exact: true })).toBeDisabled();
  const confirm = custody.getByRole("button", {
    name: "全必要ファイルの保存先確認を確定し、隔離する",
  });
  await expect(confirm).toBeDisabled();
  const manifestDownload = page.waitForEvent("download");
  await custody.getByRole("button", { name: /satoyama-custody-.* を書き出す/ }).click();
  const manifestArtifact = await manifestDownload;
  const manifestBytes = await readFile((await manifestArtifact.path())!);
  await expect(custody.getByText("書出し要求済み・保存先は未確認", { exact: true })).toHaveCount(1);
  await page.getByRole("button", { name: "Synthetic interrupted handoff", exact: true }).click();
  await expect(refresh).toBeEnabled();
  await page.reload();
  let automaticDownloads = 0;
  page.on("download", () => automaticDownloads++);
  await refresh.click();
  await expect(custody.getByText("書出し結果不明・保存先は未確認", { exact: true })).toBeVisible();
  expect(automaticDownloads).toBe(0);
  await expect(custody.getByRole("checkbox").nth(1)).toBeDisabled();
  await custody.getByRole("checkbox").first().check();
  await expect(confirm).toBeDisabled();
  const originalDownload = page.waitForEvent("download");
  await custody.getByRole("button", { name: /original-.* を明示的に再書出し/ }).click();
  const originalArtifact = await originalDownload;
  expect(await readFile((await originalArtifact.path())!)).toEqual(bytes);
  await expect(custody.getByRole("checkbox").first()).not.toBeChecked();
  for (const checkbox of await custody.getByRole("checkbox").all()) await checkbox.check();
  await confirm.click();
  await expect(
    custody.getByText("保存先は本人確認済み・隔離済み（アプリ内原本は保持）", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("custody.jpg", { exact: true })).toBeVisible();
  await expect(page.getByLabel("写真を撮影", { exact: true })).toBeDisabled();
  const manifestInput = custody.getByLabel("外部manifest", { exact: true });
  await manifestInput.setInputFiles({
    name: manifestArtifact.suggestedFilename(),
    mimeType: "application/json",
    buffer: manifestBytes,
  });
  await custody.getByRole("button", { name: "選択した外部ファイルを照合" }).click();
  await expect(custody.getByText(/処理結果を確認できません/)).toBeVisible();
  await refresh.click();
  await manifestInput.setInputFiles({
    name: manifestArtifact.suggestedFilename(),
    mimeType: "application/json",
    buffer: manifestBytes,
  });
  await custody.getByLabel("外部の個別原本ファイル", { exact: true }).setInputFiles({
    name: originalArtifact.suggestedFilename(),
    mimeType: "image/jpeg",
    buffer: bytes,
  });
  await custody.getByRole("button", { name: "選択した外部ファイルを照合" }).click();
  await expect(
    custody.getByText(/外部バックアップの 2 ファイルの形式・対象・サイズ・SHA-256が一致/),
  ).toBeVisible();
  await page.reload();
  await refresh.click();
  await expect(
    custody.getByText("保存先は本人確認済み・隔離済み（アプリ内原本は保持）", { exact: true }),
  ).toBeVisible();
  await expect(custody.getByRole("button", { name: /破棄|ログアウト|削除/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Synthetic auth expiry", exact: true }).click();
  await expect(page.getByText(/^保全操作 ID:/)).toHaveCount(0);
  await expect(page.getByText("custody.jpg", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/外部バックアップの 2 ファイル/)).toHaveCount(0);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test("LF-E1-A refuses changed frozen inventory and cancels without deleting the original", async ({
  page,
}) => {
  await page.goto(origin);
  const refresh = page.getByRole("button", { name: "保全状況・中断記録を読み直す" });
  await refresh.click();
  await page.getByLabel("写真を撮影", { exact: true }).setInputFiles({
    name: "retained-custody.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from([255, 216, 0, 255, 217]),
  });
  await expect(page.getByText("retained-custody.jpg", { exact: true })).toBeVisible();
  await refresh.click();
  await page.getByRole("button", { name: "manifestと必要ファイルの退避を準備" }).click();
  await expect(page.getByText("退避準備済み・保存先は未確認", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "Synthetic frozen inventory change", exact: true })
    .click();
  await refresh.click();
  await expect(page.getByText(/凍結した保管状況が変わっています/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "全必要ファイルの保存先確認を確定し、隔離する" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "退避操作を取り消す・原本を保持" }).click();
  await expect(page.getByText("退避操作は取消済み・原本を保持", { exact: true })).toBeVisible();
  await expect(page.getByText("retained-custody.jpg", { exact: true })).toBeVisible();
});

test("LF-E1-A keeps the same preparation ID after quota failure and retains the original", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const add = IDBObjectStore.prototype.add;
    const ids: string[] = [];
    Object.assign(window, { custodyPreparationIds: ids });
    IDBObjectStore.prototype.add = function (...args: Parameters<typeof add>) {
      if (this.name === "custody_journals") {
        ids.push(args[0].operation_id);
        if (ids.length === 1) throw new DOMException("synthetic", "QuotaExceededError");
      }
      return add.apply(this, args);
    };
  });
  await page.goto(origin);
  const refresh = page.getByRole("button", { name: "保全状況・中断記録を読み直す" });
  await refresh.click();
  await page.getByLabel("写真を撮影", { exact: true }).setInputFiles({
    name: "quota-custody.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from([255, 216, 0, 255, 217]),
  });
  await expect(page.getByText("quota-custody.jpg", { exact: true })).toBeVisible();
  await refresh.click();
  const prepare = page.getByRole("button", { name: "manifestと必要ファイルの退避を準備" });
  await prepare.click();
  await expect(page.getByText(/処理結果を確認できません/)).toBeVisible();
  await refresh.click();
  await prepare.click();
  await expect(page.getByText("退避準備済み・保存先は未確認", { exact: true })).toBeVisible();
  const ids = await page.evaluate(
    () => (window as Window & { custodyPreparationIds?: string[] }).custodyPreparationIds ?? [],
  );
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  await expect(page.getByText("quota-custody.jpg", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "全必要ファイルの保存先確認を確定し、隔離する" }),
  ).toBeDisabled();
});

test("LF-E1-A another tab invalidates cached custody decisions and recovers the same journal", async ({
  page,
  context,
}) => {
  await page.goto(origin);
  const refresh = page.getByRole("button", { name: "保全状況・中断記録を読み直す" });
  await refresh.click();
  await page.getByLabel("写真を撮影", { exact: true }).setInputFiles({
    name: "tabs.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from([255, 216, 0, 255, 217]),
  });
  await expect(page.getByText("tabs.jpg", { exact: true })).toBeVisible();
  await refresh.click();
  await page.getByRole("button", { name: "manifestと必要ファイルの退避を準備" }).click();
  const idText = await page.getByText(/^保全操作 ID:/).innerText();
  const second = await context.newPage();
  await second.goto(origin);
  await second.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
  await expect(second.getByText(idText, { exact: true })).toBeVisible();
  await expect(
    second.getByRole("button", { name: "manifestと必要ファイルの退避を準備" }),
  ).toBeDisabled();
  await expect(page.getByText(idText, { exact: true })).toHaveCount(0);
  await refresh.click();
  await expect(page.getByText(idText, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "全必要ファイルの保存先確認を確定し、隔離する" }),
  ).toBeDisabled();
  await expect(page.getByLabel("写真を撮影", { exact: true })).toBeDisabled();
  await second.close();
});
