import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OfficialSessionCreated } from "./official-session-created";
import { officialCreateStorageKey } from "@/lib/field/official-session-create-contract";

const mocks = vi.hoisted(() => ({
  mounted: true,
  loading: false,
  namespace: { auth_context_id: "current-account-context" } as { auth_context_id: string } | null,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: () => mocks.mounted,
}));
vi.mock("@/components/installation/active-namespace-provider", () => ({
  useActiveNamespace: () => mocks,
}));
const surveyId = randomUUID();
const operationId = randomUUID();
const saved = {
  id: operationId,
  surveyId,
  values: {
    program_id: randomUUID(),
    site_id: randomUUID(),
    location_id: "",
    start_mode: "server_time",
    started_at: "",
    time_zone: "Asia/Tokyo",
    weather: "",
    air_temperature_c: "",
    notes: "PRIVATE saved input",
    client_sync_id: operationId,
  },
};
const storage = { getItem: vi.fn(), removeItem: vi.fn() };
const render = () => renderToStaticMarkup(createElement(OfficialSessionCreated, { surveyId }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mounted = true;
  mocks.loading = false;
  mocks.namespace = { auth_context_id: "current-account-context" };
  storage.getItem.mockReturnValue(JSON.stringify(saved));
  vi.stubGlobal("sessionStorage", storage);
});
afterEach(() => vi.unstubAllGlobals());

it("renders no success on the server or initial hydration, even with a matching operation", () => {
  mocks.mounted = false;
  expect(render()).toBe("");
  expect(storage.getItem).not.toHaveBeenCalled();
});
it("waits for the namespace to finish loading", () => {
  mocks.loading = true;
  expect(render()).toBe("");
  expect(storage.getItem).not.toHaveBeenCalled();
});
it("fails closed when no Account namespace is available", () => {
  mocks.namespace = null;
  expect(render()).toBe("");
  expect(storage.getItem).not.toHaveBeenCalled();
});
it("fails closed when sessionStorage is unavailable", () => {
  storage.getItem.mockImplementationOnce(() => {
    throw new Error("storage unavailable");
  });
  expect(render()).toBe("");
  expect(storage.removeItem).not.toHaveBeenCalled();
});
it.each([
  null,
  "malformed JSON",
  JSON.stringify({ ...saved, surveyId: "invalid" }),
  JSON.stringify({ ...saved, values: {} }),
  JSON.stringify({ ...saved, unexpected: true }),
])("does not acknowledge an absent or malformed operation: %s", (raw) => {
  storage.getItem.mockReturnValue(raw);
  expect(render()).toBe("");
  expect(storage.removeItem).not.toHaveBeenCalled();
});
it("does not acknowledge or clear an uncertain operation without a successful surveyId", () => {
  storage.getItem.mockReturnValue(JSON.stringify({ id: saved.id, values: saved.values }));
  expect(render()).toBe("");
  expect(storage.removeItem).not.toHaveBeenCalled();
});
it("does not acknowledge or disclose a different Session's successful operation", () => {
  storage.getItem.mockReturnValue(JSON.stringify({ ...saved, surveyId: randomUUID() }));
  expect(render()).toBe("");
  expect(storage.removeItem).not.toHaveBeenCalled();
});
it("reads only the current Account namespace, ignoring another Account's matching success", () => {
  storage.getItem.mockImplementation((key) =>
    key === `${officialCreateStorageKey}:other-account-context` ? JSON.stringify(saved) : null,
  );
  expect(render()).toBe("");
  expect(storage.getItem).toHaveBeenCalledExactlyOnceWith(
    `${officialCreateStorageKey}:current-account-context`,
  );
  expect(storage.removeItem).not.toHaveBeenCalled();
});
it("shows canonical success text and code/link controls only after a matching successful result is read", () => {
  const html = render();
  expect(html).toContain("公式セッションを作成し、開始しました。");
  expect(html).toContain("セッションコードをコピー");
  expect(html).toContain("管理リンクをコピー");
  expect(html).toContain(`href="/management/sessions/${surveyId}"`);
  expect(html).not.toContain("PRIVATE saved input");
  // Rendering itself never mutates storage; the mounted effect performs clearing.
  expect(storage.removeItem).not.toHaveBeenCalled();
});
