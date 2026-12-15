import { defineConfig, devices } from "@playwright/test";

/**
 * E2E quality gate (CI, against a running local Supabase stack + `next start`).
 * Every user-facing feature must be reachable and operable from Home:
 *   Home → target screen → feature → action/save → redisplay/result.
 * Android Chrome emulation (Pixel 5, Asia/Tokyo, ja-JP).
 */
const baseURL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    ...devices["Pixel 5"],
    baseURL,
    timezoneId: "Asia/Tokyo",
    locale: "ja-JP",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "android-chrome", use: { ...devices["Pixel 5"] } }],
  webServer: {
    command: "pnpm start",
    url: `${baseURL}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
