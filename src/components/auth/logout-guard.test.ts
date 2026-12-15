import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { LogoutGuard } from "./logout-guard";

vi.mock("@/app/login/actions", () => ({ completeGuardedSignOut: vi.fn() }));
vi.mock("@/lib/field/sync-actions", () => ({}));
vi.mock("@/components/installation/active-namespace-provider", () => ({
  useActiveNamespace: () => ({ namespace: TEST_NAMESPACE, loading: false, error: false }),
}));
afterEach(() => vi.unstubAllEnvs());

it("ordinary production screens retain the established guard without the photo adapter", () => {
  activateTestNamespace();
  vi.stubEnv("NODE_ENV", "production");
  const html = renderToStaticMarkup(createElement(LogoutGuard));
  expect(html).toContain("ログアウト");
  expect(html).not.toContain("写真保全と安全なログアウト");
  expect(html).not.toContain("保管状況を再確認してログアウト");
  expect(html).not.toContain("/dev/local-photos");
});

it("the protected photo screen can use the existing D guard in production", () => {
  activateTestNamespace();
  vi.stubEnv("NODE_ENV", "production");
  const adapter = { blocked: false, onActivity: vi.fn(), onResolve: vi.fn() };
  const html = renderToStaticMarkup(createElement(LogoutGuard, { localPhotoCustody: adapter }));
  expect(html).toContain("写真保全と安全なログアウト");
  expect(adapter.onActivity).not.toHaveBeenCalled();
  expect(adapter.onResolve).not.toHaveBeenCalled();
});
