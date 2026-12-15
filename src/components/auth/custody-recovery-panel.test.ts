import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { installationRuntime } from "@/lib/installation/runtime";
import { CustodyRecoveryPanel, LOCAL_CUSTODY_UI_ENABLED } from "./custody-recovery-panel";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

it("D's recovery panel is OFF and unreachable from all production routes/components", () => {
  expect(LOCAL_CUSTODY_UI_ENABLED).toBe(false);
  const root = path.resolve("src");
  const sources = readdirSync(root, { recursive: true }).filter(
    (file) =>
      typeof file === "string" &&
      /\.tsx?$/.test(file) &&
      !file.includes(".test.") &&
      !file.endsWith("custody-recovery-panel.tsx"),
  );
  for (const file of sources)
    expect(readFileSync(path.join(root, file as string), "utf8")).not.toMatch(
      /from\s+["'][^"']*custody-recovery-panel["']/,
    );
});

it("frozen/foreign runtime renders no reviewed original counts or controls and never completes an action", () => {
  activateTestNamespace();
  const props = {
    namespace: TEST_NAMESPACE,
    reviewedDiscardIds: [crypto.randomUUID()],
    verifyBinding: vi.fn(async () => TEST_NAMESPACE),
    finishSignOut: vi.fn(async () => undefined),
  };
  const active = renderToStaticMarkup(createElement(CustodyRecoveryPanel, props));
  expect(active).toContain("唯一のコピー");
  expect(active).toContain("件のアプリ内原本が対象");
  installationRuntime.activate({
    ...TEST_NAMESPACE,
    participant_id: crypto.randomUUID(),
    auth_context_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  });
  const foreign = renderToStaticMarkup(createElement(CustodyRecoveryPanel, props));
  expect(foreign).not.toContain("件のアプリ内原本が対象");
  expect(foreign).not.toContain("完全削除");
  expect(foreign).not.toContain("checkbox");
  expect(props.verifyBinding).not.toHaveBeenCalled();
  expect(props.finishSignOut).not.toHaveBeenCalled();
});
