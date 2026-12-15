import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import EndPage from "./end/page";
import CorrectionPage from "./field-end/page";
import ContextPage from "./page";
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: async () => ({ supabase: mocks }) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("GENERIC_UNAVAILABLE");
  },
}));
vi.mock("@/components/field/official-session-lifecycle-form", () => ({
  OfficialSessionLifecycleRecovery: () => null,
  OfficialSessionLifecycleForm: ({ children, ...props }: { children: import("react").ReactNode }) =>
    createElement("section", {}, children, createElement("pre", {}, JSON.stringify(props))),
}));
const id = randomUUID();
const context = {
  survey_id: id,
  session_code: id,
  program_id: randomUUID(),
  program_name: "安全 Program",
  place: {
    field_name: "安全フィールド",
    location: { name: "安全地点", code: "A", location_type: "area", archived: false },
  },
  started_at: "2026-01-01T00:00:00Z",
  ended_at: null,
  field_end: null,
  field_end_version: 0,
  state: "open",
  time_zone: "Asia/Tokyo",
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.rpc.mockResolvedValue({ data: context, error: null });
  mocks.from.mockImplementation(() => {
    throw new Error("PRIVATE raw fallback");
  });
});
for (const [name, page] of [
  ["end", EndPage],
  ["correct", CorrectionPage],
] as const) {
  it(`${name}: repeats exact safe identity and serializes only minimal lifecycle projection`, async () => {
    const html = renderToStaticMarkup(await page({ params: Promise.resolve({ id }) }));
    for (const value of [
      id,
      "安全 Program",
      "安全フィールド",
      "安全地点",
      "2026-01-01 09:00 (Asia/Tokyo)",
    ])
      expect(html).toContain(value);
    const projection = html.slice(html.indexOf("<pre>"));
    expect(projection).not.toMatch(
      /program_id|program_name|place|location|participant|auth_uid|binding|notes/,
    );
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("get_official_session_management_context", {
      p_survey_id: id,
    });
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it.each([
    null,
    { ...context, site_id: randomUUID() },
    { ...context, lifecycle_events: "PRIVATE" },
    { ...context, survey_id: randomUUID() },
  ])(
    `${name}: rejects unavailable/contaminated/wrong-target context without fallback: %j`,
    async (data) => {
      mocks.rpc.mockResolvedValue({ data, error: null });
      await expect(page({ params: Promise.resolve({ id }) })).rejects.toThrow(
        "GENERIC_UNAVAILABLE",
      );
      expect(mocks.from).not.toHaveBeenCalled();
    },
  );
  it(`${name}: transport and malformed route failure never enumerate`, async () => {
    mocks.rpc.mockRejectedValue(new Error("PRIVATE Postgres"));
    await expect(page({ params: Promise.resolve({ id }) })).rejects.toThrow("GENERIC_UNAVAILABLE");
    mocks.rpc.mockClear();
    await expect(page({ params: Promise.resolve({ id: "bad" }) })).rejects.toThrow(
      "GENERIC_UNAVAILABLE",
    );
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
}
it("offers new end only for open Sessions; correction for ended/retained archived Sessions", async () => {
  const render = () => ContextPage({ params: Promise.resolve({ id }) }).then(renderToStaticMarkup);
  expect(await render()).toContain(`href="/management/sessions/${id}/end"`);
  for (const state of ["ended", "archived"]) {
    mocks.rpc.mockResolvedValue({
      data: {
        ...context,
        state,
        ended_at: "2026-01-01T03:00:00Z",
        field_end: { mode: "unknown", at: null },
        field_end_version: 1,
      },
      error: null,
    });
    const html = await render();
    expect(html).toContain(`href="/management/sessions/${id}/field-end"`);
    expect(html).not.toContain(`href="/management/sessions/${id}/end"`);
  }
});
