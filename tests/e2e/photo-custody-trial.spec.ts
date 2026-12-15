import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { expect, test as baseTest } from "@playwright/test";
import { createUser, login, SUPABASE_URL } from "./helpers";
import { DATABASE_URL } from "../rls/config";

// Same OFF-built artifact, separate loopback-only processes: verifies runtime gating.
const test = baseTest.extend<
  { trialEnabled: boolean; localCustodyEnabled: boolean; trialURL: string },
  { photoTrialDatabase: void }
>({
  // Isolate the DB pool lifetime from other E2E files sharing a worker.
  photoTrialDatabase: [
    async ({}, runTests) => {
      try {
        await runTests();
      } finally {
        const { closeDb } = await import("../rls/db");
        await closeDb();
      }
    },
    { scope: "worker", auto: true },
  ],
  trialEnabled: [false, { option: true }],
  localCustodyEnabled: [false, { option: true }],
  trialURL: async ({ trialEnabled, localCustodyEnabled }, runTests) => {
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
          PHOTO_CUSTODY_TRIAL_ENABLED: String(trialEnabled),
          MEDIA_CUSTODY_BACKUP_ENABLED: "false",
          LOCAL_ORIGINAL_CUSTODY_ENABLED: String(localCustodyEnabled),
          LOCAL_ORIGINAL_CUSTODY_ACCOUNT_SHA256: undefined,
          LOCAL_ORIGINAL_CUSTODY_INSTALLATION_SHA256: undefined,
          NEXT_PUBLIC_PHOTO_CUSTODY_TRIAL_ENABLED: "true",
          NATIVE_MEDIA_UPLOAD_ENABLED: "false",
          MEDIA_DELIVERY_ENABLED: "false",
          NATIVE_MEDIA_UPLOAD_DATABASE_URL: "",
          NATIVE_MEDIA_UPLOAD_STORAGE_KEY: "",
          MEDIA_DELIVERY_DATABASE_URL: "",
          MEDIA_DELIVERY_STORAGE_KEY: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output = (output + chunk).slice(-3000);
    });
    child.stderr.on("data", (chunk) => {
      output = (output + chunk).slice(-3000);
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
  baseURL: async ({ trialURL }, runTests) => runTests(trialURL),
});

test("OFF Production HTTP/RSC/children are 404 despite query, cookie and localStorage overrides", async ({
  request,
  page,
}) => {
  for (const route of [
    "/my/photos",
    "/my/photos/nested",
    "/dev/local-photos",
    "/dev/local-photos/nested",
  ]) {
    for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
      const response = await request.get(`${route}?PHOTO_CUSTODY_TRIAL_ENABLED=true&_rsc=trial`, {
        headers,
        maxRedirects: 0,
      });
      expect(response.status()).toBe(404);
      expect(response.headers()["cache-control"]).toContain("no-store");
      expect(await response.text()).not.toContain("写真を保管する");
    }
  }
  await page.goto("/login");
  await page.evaluate(() => {
    localStorage.setItem("PHOTO_CUSTODY_TRIAL_ENABLED", "true");
    document.cookie = "PHOTO_CUSTODY_TRIAL_ENABLED=true; path=/";
  });
  expect((await page.goto("/my/photos?enabled=true"))!.status()).toBe(404);
});

test.describe("ON in isolated Production process", () => {
  test.use({ trialEnabled: true });

  test("unauthenticated HTTP/RSC are refused and development URLs stay 404", async ({
    request,
  }) => {
    for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
      const response = await request.get("/my/photos", { headers, maxRedirects: 0 });
      expect(response.status()).toBe(307);
      expect(new URL(response.headers().location, response.url()).pathname).toBe("/login");
      expect(await response.text()).not.toContain("写真を撮影");
      for (const route of ["/dev/local-photos", "/dev/local-photos/nested"])
        expect((await request.get(route, { headers, maxRedirects: 0 })).status()).toBe(404);
    }
  });

  test("real Auth Account: Home → photo save → reload → export; OFF process hides entry", async ({
    page,
    browser,
    trialURL,
  }) => {
    // Only disposable local Auth is permitted. CI supplies its real stack.
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const user = await createUser("lf-e1-trial");
    try {
      await login(page, user.email);
      await expect(page.getByRole("link", { name: "写真を保管する", exact: true })).toBeVisible();
      await page.getByRole("link", { name: "写真を保管する", exact: true }).click();
      await expect(page).toHaveURL(`${trialURL}/my/photos`);
      await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1sAAAAASUVORK5CYII=",
        "base64",
      );
      await page
        .getByLabel("写真を撮影", { exact: true })
        .setInputFiles({ name: "trial.png", mimeType: "image/png", buffer: bytes });
      await expect(page.getByText("trial.png", { exact: true })).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: "保全状況・中断記録を読み直す" }).click();
      await expect(page.getByText("trial.png", { exact: true })).toBeVisible();
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "この原本を書き出す" }).click();
      const { readFile } = await import("node:fs/promises");
      expect(await readFile((await (await download).path())!)).toEqual(bytes);

      // The normal E2E webServer is the OFF Production process.
      const off = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000",
      });
      try {
        const offPage = await off.newPage();
        await login(offPage, user.email);
        await expect(
          offPage.getByRole("link", { name: "写真を保管する", exact: true }),
        ).toHaveCount(0);
        expect((await offPage.goto("/my/photos"))!.status()).toBe(404);
      } finally {
        await off.close();
      }
    } finally {
      const { deleteTestUsers } = await import("../rls/db");
      await deleteTestUsers([user]);
    }
  });
});

test.describe("non-destructive local original custody", () => {
  test.use({ localCustodyEnabled: true });

  test("the same permanent Account can open L1/L2 in two independent browser installations", async ({
    browser,
    trialURL,
    request,
  }) => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const denied = await request.get("/my/original-custody", { maxRedirects: 0 });
    expect(denied.status()).toBe(307);
    expect(new URL(denied.headers().location, trialURL).pathname).toBe("/login");

    const user = await createUser("l1-l2-custody");
    try {
      for (const baseURL of [
        trialURL,
        trialURL,
        process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000",
      ]) {
        const context = await browser.newContext({ baseURL });
        try {
          const page = await context.newPage();
          await login(page, user.email);
          if (baseURL !== trialURL) {
            expect((await page.goto("/my/original-custody"))!.status()).toBe(404);
            continue;
          }
          await page.getByRole("link", { name: "原本の保全・容量管理" }).click();
          await expect(page.getByTestId("unified-original-custody")).toBeVisible();
          await page.getByRole("button", { name: "保存容量を管理する" }).click();
          await expect(page.getByText("この端末の原本", { exact: true })).toBeVisible();
          await expect(page.locator("dd").filter({ hasText: "0件 ／ 0 B" })).toBeVisible();
          expect((await page.goto("/my/photos"))!.status()).toBe(404);
        } finally {
          await context.close();
        }
      }
    } finally {
      const { deleteTestUsers } = await import("../rls/db");
      await deleteTestUsers([user]);
    }
  });
});
