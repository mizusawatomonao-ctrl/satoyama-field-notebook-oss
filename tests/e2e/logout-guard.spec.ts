import { officialFixture } from "./g0-fixtures";
import { expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import type { ActiveNamespace } from "../../src/lib/queue/db";
import {
  createUser,
  login,
  PASSWORD,
  STACK_AVAILABLE,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
} from "./helpers";

async function activeQueueRows(page: Page) {
  return page.evaluate(async () => {
    const dbName = (await indexedDB.databases())
      .map((entry) => entry.name)
      .find((name) => name?.startsWith("satoyama-field-queue-v2-"));
    if (!dbName) return [];
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<
        { state: string; disposition: string; label: string; next_attempt_at: number }[]
      >((resolve, reject) => {
        const request = db
          .transaction("queue_items", "readonly")
          .objectStore("queue_items")
          .getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

async function delayAutomaticRetry(page: Page) {
  await page.evaluate(async () => {
    const dbName = (await indexedDB.databases())
      .map((entry) => entry.name)
      .find((name) => name?.startsWith("satoyama-field-queue-v2-"));
    if (!dbName) throw new Error("active namespaced queue database is missing");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("queue_items", "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      const store = transaction.objectStore("queue_items");
      const request = store.getAll();
      request.onsuccess = () => {
        for (const row of request.result) {
          if (row.disposition !== "active" || row.state === "synced") continue;
          store.put({ ...row, state: "failed", next_attempt_at: Date.now() + 60 * 60 * 1000 });
        }
      };
    });
    db.close();
  });
}

test("logout guard isolates Account A's unresolved queue before Account B can use the installation", async ({
  page,
  context,
}) => {
  test.skip(!STACK_AVAILABLE, "needs local Supabase");
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const accountA = await createUser("logout-a");
  const accountB = await createUser("logout-b");

  await login(page, accountA.email);
  await page.goto(`/surveys/${await officialFixture(accountA)}`);

  await page.getByLabel("名前（和名など、不明なら空欄可）").fill("隔離対象の未送信観察");
  const saveObservation = page.getByTestId("save-observation");
  await expect(saveObservation).toBeEnabled();
  await context.setOffline(true);
  await saveObservation.click();
  await expect(page.getByTestId("save-notice")).toContainText("端末に保存しました");
  expect((await activeQueueRows(page)).filter((row) => row.disposition === "active")).toHaveLength(
    1,
  );

  const appOrigin = new URL(page.url()).origin;
  await page.route("**/*", async (route) => {
    // Fail Queue server actions while allowing the server-backed namespace
    // revalidation needed on reconnect. Identity uncertainty must fail closed.
    if (route.request().method() === "POST" && new URL(route.request().url()).origin === appOrigin)
      await route.abort("failed");
    else await route.continue();
  });
  await context.setOffline(false);
  await expect.poll(async () => (await activeQueueRows(page))[0]?.state).toBe("failed");
  await delayAutomaticRetry(page);
  await page.unroute("**/*");
  await page.goto("/");

  // Actual provider → React → Dexie useLiveQuery: a same-binding visible
  // refresh hides cached counts while unresolved and restores them afterward.
  const badge = page.getByRole("status").filter({ hasText: "未送信 1 件" });
  await expect(badge).toBeVisible();
  let releaseVerification!: () => void;
  const verificationReleased = new Promise<void>((resolve) => {
    releaseVerification = resolve;
  });
  let verificationRequested!: () => void;
  const requested = new Promise<void>((resolve) => {
    verificationRequested = resolve;
  });
  const namespaceRpc = "**/rest/v1/rpc/ensure_device_installation_context";
  await page.route(namespaceRpc, async (route) => {
    verificationRequested();
    await verificationReleased;
    await route.continue();
  });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await requested;
  await expect(badge).toHaveCount(0);
  releaseVerification();
  await expect(badge).toBeVisible();
  await page.unroute(namespaceRpc);
  expect((await activeQueueRows(page)).filter((row) => row.disposition === "active")).toHaveLength(
    1,
  );

  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  const guard = page.getByRole("dialog", { name: "未送信データの解決" });
  await expect(guard).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect(guard.getByRole("button", { name: "今すぐ送信" })).toBeVisible();
  await expect(guard.getByRole("button", { name: "書き出して隔離" })).toBeVisible();
  await expect(guard.getByRole("button", { name: "端末内データを破棄" })).toBeVisible();

  const download = page.waitForEvent("download");
  await guard.getByRole("button", { name: "書き出して隔離" }).click();
  expect((await download).suggestedFilename()).toMatch(/^satoyama-field-export-/);
  await page.waitForURL(/\/login$/);

  await login(page, accountB.email);
  await expect(page.getByText(/未送信 \d+ 件/)).toHaveCount(0);
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await page.waitForURL(/\/login$/);

  await login(page, accountA.email);
  await expect(page.getByText(/未送信 \d+ 件/)).toHaveCount(0);
  // A fresh, verified same-binding document can create new official v2 work after
  // relogin. The seal must not permanently disable the established Queue.
  await page.goto(`/surveys/${await officialFixture(accountA)}`);
  await page.getByLabel("名前（和名など、不明なら空欄可）").fill("再ログイン後の未送信観察");
  await expect(page.getByTestId("save-observation")).toBeEnabled();
  await context.setOffline(true);
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("端末に保存しました");
  expect((await activeQueueRows(page)).filter((row) => row.disposition === "active")).toHaveLength(
    1,
  );
  const accountAClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  expect(
    (await accountAClient.auth.signInWithPassword({ email: accountA.email, password: PASSWORD }))
      .error,
  ).toBeNull();
  const observations = await accountAClient
    .from("observations")
    .select("id")
    .eq("current_vernacular_name", "隔離対象の未送信観察");
  expect(observations.error).toBeNull();
  expect(observations.data).toEqual([]);
});

test("unlinked Vault original blocks legacy logout and keeps D recovery UI inactive", async ({
  page,
}) => {
  test.skip(!STACK_AVAILABLE, "needs local Supabase");
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const account = await createUser("logout-vault");
  const bindingResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/rest/v1/rpc/ensure_device_installation_context") && response.ok(),
  );
  await login(page, account.email);
  const binding = (await (await bindingResponse).json())[0] as ActiveNamespace;
  await expect(page.getByRole("button", { name: "ログアウト", exact: true })).toBeEnabled();
  await page.evaluate(async (owner) => {
    const name = `satoyama-field-queue-v2-${owner.installation_id}`;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const localId = crypto.randomUUID(),
      id = `${owner.installation_id}:${owner.auth_context_id}:${owner.participant_id}:${localId}`;
    const blob = new Blob(["synthetic preserved bytes"], { type: "image/jpeg" });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["local_originals", "original_blobs"], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const columns = {
        installation_id: owner.installation_id,
        auth_context_id: owner.auth_context_id,
        participant_id: owner.participant_id,
      };
      tx.objectStore("local_originals").add({
        ...columns,
        binding_id: owner.binding_id,
        binding_epoch: owner.binding_epoch,
        auth_kind: owner.auth_kind,
        id,
        local_id: localId,
        received_via: "capture_input",
        received_at: 1,
        mime_type: blob.type,
        original_filename: "private-original.jpg",
        file_last_modified: null,
        size_bytes: blob.size,
        storage_state: "saved",
        checksum_sha256: null,
        verification_state: "pending",
        verification_error: null,
        verified_at: null,
        verification_attempted_at: null,
      });
      tx.objectStore("original_blobs").add({ ...columns, id, local_id: localId, blob });
    });
    db.close();
  }, binding);
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "安全にログアウトできませんでした" }),
  ).toHaveText("安全にログアウトできませんでした。未送信データを確認してください。");
  await expect(page).toHaveURL(/\/$/);
  expect(downloads).toBe(0);
  await expect(page.getByRole("dialog", { name: "未送信データの解決" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "端末内の保管と復旧" })).toHaveCount(0);
  await expect(page.getByText("private-original.jpg")).toHaveCount(0);
});
