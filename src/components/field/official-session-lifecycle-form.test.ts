import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { OfficialSessionLifecycleForm } from "./official-session-lifecycle-form";
import {
  lifecycleStorageKey,
  type LifecycleContext,
  type LifecycleRequest,
} from "@/lib/field/official-session-lifecycle-contract";
const mocks = vi.hoisted(() => ({
  mounted: true,
  namespace: { namespace: { auth_context_id: "account-a" } } as {
    namespace: { auth_context_id: string } | null;
    loading?: boolean;
  },
  get: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: () => mocks.mounted,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/installation/active-namespace-provider", () => ({
  useActiveNamespace: () => mocks.namespace,
}));
vi.mock("@/lib/field/official-session-lifecycle-actions", () => ({
  endOfficialSession: vi.fn(),
  correctOfficialSessionFieldEnd: vi.fn(),
}));
const id = "10000000-0000-4000-8000-000000000001";
const context: LifecycleContext = {
  survey_id: id,
  started_at: "2026-01-01T00:00:00Z",
  ended_at: null,
  field_end: null,
  field_end_version: 0,
  state: "open",
  time_zone: "Asia/Tokyo",
};
const request: LifecycleRequest = {
  kind: "end",
  survey_id: id,
  operation_id: "20000000-0000-4000-8000-000000000001",
  field_end_mode: "known",
  field_ended_at: "2026-01-01T01:00:00Z",
  field_end_unknown_reason: null,
  reason: "受付終了",
};
const receipt = { ...request, ended_at: "2026-01-01T03:00:00Z" };
const safeReceipt = {
  kind: receipt.kind,
  survey_id: id,
  operation_id: receipt.operation_id,
  field_end_mode: receipt.field_end_mode,
  field_ended_at: receipt.field_ended_at,
  ended_at: receipt.ended_at,
};
const render = (c = context) =>
  renderToStaticMarkup(
    createElement(
      OfficialSessionLifecycleForm,
      { kind: "end", context: c },
      createElement("p", {}, "安全識別情報"),
    ),
  );
beforeEach(() => {
  vi.clearAllMocks();
  mocks.mounted = true;
  mocks.namespace = { namespace: { auth_context_id: "account-a" }, loading: false };
  mocks.get.mockReturnValue(null);
  vi.stubGlobal("sessionStorage", { getItem: mocks.get });
});
it("initial SSR/hydration and loading never render a success assertion or submit", () => {
  for (const state of ["SSR", "loading"]) {
    mocks.mounted = state !== "SSR";
    mocks.namespace.loading = state === "loading";
    const html = render();
    expect(html).toContain("安全識別情報");
    expect(html).not.toMatch(/<form|終了しました/);
  }
  expect(mocks.get).not.toHaveBeenCalled();
});
it("only reads the current Account/action/exact Session key", () => {
  render();
  expect(mocks.get).toHaveBeenCalledWith(lifecycleStorageKey("account-a", "end", id));
});
it("without storage/namespace gives mounted-only retry warning and no false success", () => {
  mocks.namespace.namespace = null;
  expect(render()).toContain("Account 区分を確認できません");
  expect(mocks.get).not.toHaveBeenCalled();
  mocks.namespace.namespace = { auth_context_id: "account-a" };
  mocks.get.mockImplementation(() => {
    throw new Error("unavailable");
  });
  expect(render()).toContain("再読み込み後の復元はできません");
});
it.each([
  "bad-json",
  "{}",
  JSON.stringify({ request: { ...request, survey_id: "10000000-0000-4000-8000-000000000002" } }),
  JSON.stringify({ request, extra: "PRIVATE" }),
])("malformed/wrong-target storage blocks dispatch without disclosing it: %s", (raw) => {
  mocks.get.mockReturnValue(raw);
  const html = render();
  expect(html).toContain("送信は停止しています");
  expect(html).not.toMatch(/PRIVATE|終了しました/);
});
it("pending retry is frozen, still available after a lost end response/reload", () => {
  mocks.get.mockReturnValue(JSON.stringify({ request }));
  const html = render({
    ...context,
    ended_at: receipt.ended_at,
    field_end: { mode: "known", at: receipt.field_ended_at! },
    field_end_version: 1,
    state: "ended",
  });
  expect(html).toContain("同じ操作を再試行");
  expect(html).toContain("<fieldset disabled");
  expect(html).not.toContain("終了しました");
});
it("completed receipt waits for exact fresh state, never a query hint", () => {
  mocks.get.mockReturnValue(JSON.stringify({ request, receipt: safeReceipt }));
  expect(render()).not.toContain("終了しました");
  expect(
    render({
      ...context,
      ended_at: receipt.ended_at,
      field_end: { mode: "known", at: receipt.field_ended_at! },
      field_end_version: 1,
      state: "ended",
    }),
  ).toContain("公式セッションの記録受付を終了しました。");
});
it("already-ended Session without its operation offers no new end form", () => {
  const html = render({
    ...context,
    ended_at: receipt.ended_at,
    field_end: { mode: "unknown", at: null },
    field_end_version: 1,
    state: "ended",
  });
  expect(html).not.toContain("<form");
  expect(html).not.toContain("終了しました");
});
