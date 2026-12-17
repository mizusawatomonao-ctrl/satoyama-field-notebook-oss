import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Two projects:
 *  - unit: pure TypeScript tests, no external services.
 *  - rls:  two-user Row Level Security tests against a PostgreSQL database
 *          (local Supabase by default; see tests/rls/README.md).
 *  - stack: HTTP-level tests (Auth + Storage API, TUS) against a running local
 *          Supabase stack; skipped unless SUPABASE_URL/SUPABASE_ANON_KEY are set.
 */
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    projects: [
      {
        test: {
          name: "test-delete",
          env: { RLS_PREVIEW_SCHEMA: "true" },
          include: [
            "tests/test-delete/*.test.ts",
            "tests/field-foundation/*.test.ts",
            "tests/rls/r3-u*.test.ts",
            "tests/rls/m4-*.test.ts",
            "tests/rls/m3-creator-self-safe-media.test.ts",
            "tests/resume/r3-resume.test.ts",
            "tests/stack/r3-u*.test.ts",
            "tests/stack/m4-*.test.ts",
          ],
          globalSetup: ["tests/test-delete/global-setup.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 180000,
          hookTimeout: 120000,
        },
      },
      {
        test: {
          name: "resume",
          include: ["tests/resume/*.test.ts"],
          environment: "node",
          globalSetup: ["tests/resume/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "recovery",
          include: ["tests/recovery/*.test.ts"],
          environment: "node",
          globalSetup: ["tests/recovery/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "m6-local-sql",
          include: [
            "tests/rls/first-survey-preflight.test.ts",
            "tests/rls/m6-atomic-writer.test.ts",
          ],
          environment: "node",
          // The SQL runner provisions its new target and records role creation
          // in the migration transaction. Never reset it again in globalSetup.
          fileParallelism: false,
          testTimeout: 60000,
          hookTimeout: 120000,
        },
      },
      {
        test: {
          name: "m6m7",
          include: ["tests/m6m7/cutover.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 60000,
          hookTimeout: 120000,
        },
      },
      {
        test: {
          name: "media-disposal",
          include: ["tests/m6m7/media-disposal.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "m6d",
          include: [
            "tests/resume/*.test.ts",
            "tests/recovery/*.test.ts",
            "tests/m6d/**/*.test.ts",
            "tests/g0/**/*.test.ts",
            "tests/rls/r3-u*.test.ts",
            "tests/rls/m3-creator-self-safe-media.test.ts",
            "tests/rls/m4-*.test.ts",
            "tests/stack/r3-u*.test.ts",
            "tests/stack/m4-*.test.ts",
          ],
          environment: "node",
          globalSetup: ["tests/m6d/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "mr1",
          include: [
            "tests/mr1/**/*.test.ts",
            "tests/g0/**/*.test.ts",
            "tests/rls/r3-u*.test.ts",
            "tests/rls/m3-creator-self-safe-media.test.ts",
            "tests/rls/m4-*.test.ts",
            "tests/stack/r3-u*.test.ts",
            "tests/stack/m4-*.test.ts",
          ],
          environment: "node",
          globalSetup: ["tests/mr1/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "g1",
          include: [
            "tests/g1/**/*.test.ts",
            "tests/g0/**/*.test.ts",
            "tests/rls/r3-u*.test.ts",
            "tests/rls/m3-creator-self-safe-media.test.ts",
            "tests/rls/m4-*.test.ts",
            "tests/stack/r3-u*.test.ts",
            "tests/stack/m4-*.test.ts",
          ],
          environment: "node",
          globalSetup: ["tests/g1/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "g0",
          include: [
            "tests/g0/**/*.test.ts",
            "tests/rls/r3-u*.test.ts",
            "tests/rls/m3-creator-self-safe-media.test.ts",
            "tests/rls/m4-*.test.ts",
            "tests/stack/r3-u2-finalization.test.ts",
          ],
          environment: "node",
          globalSetup: ["tests/g0/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "tools/original-retirement/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "stack",
          include: ["tests/stack/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "rls",
          include: ["tests/rls/**/*.test.ts"],
          // These require latest migrations and an isolated _test DB. The CI
          // runner executes all 23 in m6-local-sql, never in historical 0042.
          exclude: [
            "tests/rls/first-survey-preflight.test.ts",
            "tests/rls/m6-atomic-writer.test.ts",
          ],
          environment: "node",
          globalSetup: ["tests/rls/global-setup.ts"],
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
