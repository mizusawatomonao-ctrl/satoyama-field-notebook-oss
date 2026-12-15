import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import NewPage from "./page";
import HomePage from "@/app/page";
import IndexPage from "../page";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({
  verifySession: async () => ({ user: {}, supabase: mocks }),
  getCurrentProfile: async () => null,
}));
vi.mock("@/lib/field/site-access", () => ({ listSites: async () => [] }));
vi.mock("@/lib/field/session-route-access", () => ({ listHomeSessions: async () => [] }));
vi.mock("@/components/auth/logout-guard", () => ({ LogoutGuard: () => null }));
vi.mock("@/components/field/official-session-create-form", () => ({
  OfficialSessionCreateForm: (props: unknown) => createElement("pre", {}, JSON.stringify(props)),
}));
const program = { program_id: randomUUID(), name: "有効 Program" };
const site = {
  id: randomUUID(),
  name: "安全サイト",
  description: "PRIVATE description",
  habitat_types: ["PRIVATE habitat"],
  archived_at: null,
  created_at: "now",
  updated_at: "now",
};
const location = {
  id: randomUUID(),
  site_id: site.id,
  parent_location_id: randomUUID(),
  name: "安全地点",
  code: "A",
  location_type: "area",
  archived_at: null,
  created_at: "now",
  updated_at: "now",
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.from.mockImplementation(() => {
    throw new Error("raw forbidden");
  });
  mocks.rpc.mockImplementation(async (name: string) => ({
    data:
      name === "list_active_leader_programs_safe"
        ? [program]
        : name === "list_accessible_sites_safe"
          ? [site]
          : name === "get_site_safe_catalog"
            ? { site, locations: [location] }
            : [],
    error: null,
  }));
});
const render = async (siteId?: string) =>
  renderToStaticMarkup(await NewPage({ searchParams: Promise.resolve({ site: siteId }) }));

it("allows the first official Session through Home and management even with zero G1 contexts", async () => {
  expect(renderToStaticMarkup(await HomePage())).toContain('href="/management/sessions"');
  const index = renderToStaticMarkup(await IndexPage());
  expect(index).toContain('href="/management/sessions/new"');
  expect(index).toContain("管理できる公式セッションはありません");
  expect(mocks.from).not.toHaveBeenCalled();
});
it("never derives creation authority from successful G1 management discovery", async () => {
  mocks.rpc.mockImplementation(async (name: string) => ({
    data:
      name === "list_leader_programs_for_session_management_safe"
        ? [{ ...program, state: "archived" }]
        : [{ ...program, state: "archived" }],
    error: null,
  }));
  expect(renderToStaticMarkup(await HomePage())).toContain('href="/management/sessions"');
  expect(renderToStaticMarkup(await IndexPage())).not.toContain('href="/management/sessions/new"');
  expect(await render()).toContain("作成できる有効な Program はありません");
});
it("keeps successful creation discovery separate when G1 discovery fails", async () => {
  mocks.rpc.mockImplementation(async (name: string) => ({
    data: name === "list_active_leader_programs_safe" ? [program] : null,
    error: name === "list_active_leader_programs_safe" ? null : { message: "PRIVATE transport" },
  }));
  expect(renderToStaticMarkup(await HomePage())).toContain('href="/management/sessions"');
  const html = renderToStaticMarkup(await IndexPage());
  expect(html).toContain('href="/management/sessions/new"');
  expect(html).toContain("管理情報を利用できません");
  expect(html).not.toContain("PRIVATE");
  expect(mocks.from).not.toHaveBeenCalled();
});
it.each([[], null, [{ ...program, state: "archived" }], [{ ...program, actor_id: "PRIVATE" }]])(
  "fails closed for Site-only/member/admin/expired/revoked or malformed Program candidates: %j",
  async (data) => {
    mocks.rpc.mockResolvedValue({ data, error: null });
    const html = await render();
    expect(html).not.toContain(site.name);
    expect(html).not.toContain(program.name);
    expect(mocks.rpc.mock.calls).toEqual([["list_active_leader_programs_safe"]]);
    expect(mocks.from).not.toHaveBeenCalled();
  },
);
it("shows no unauthorized Sites to a leader without independent Site authority", async () => {
  mocks.rpc.mockImplementation(async (name: string) => ({
    data: name === "list_active_leader_programs_safe" ? [program] : [],
    error: null,
  }));
  expect(await render()).toContain("作成に利用できるサイトがありません");
  expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
    "list_active_leader_programs_safe",
    "list_accessible_sites_safe",
  ]);
});
it("only requests the selected independently accessible catalog and serializes ID/name/label", async () => {
  let html = await render();
  expect(html).not.toContain(location.id);
  expect(mocks.rpc).not.toHaveBeenCalledWith("get_site_safe_catalog", expect.anything());
  mocks.rpc.mockClear();
  html = await render(site.id);
  expect(html).toContain(location.id);
  expect(html).toContain("安全地点 ・ A ・ エリア");
  expect(html).not.toMatch(
    /PRIVATE|parent_location_id|habitat_types|description|created_at|auth_uid|geometry/,
  );
  expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
    "list_active_leader_programs_safe",
    "list_accessible_sites_safe",
    "get_site_safe_catalog",
  ]);
  mocks.rpc.mockClear();
  await render(randomUUID());
  expect(mocks.rpc).not.toHaveBeenCalledWith("get_site_safe_catalog", expect.anything());
  expect(mocks.from).not.toHaveBeenCalled();
});
it("hides a malformed/failed selected catalog with no raw fallback", async () => {
  mocks.rpc.mockImplementation(async (name: string) => ({
    data:
      name === "list_active_leader_programs_safe"
        ? [program]
        : name === "list_accessible_sites_safe"
          ? [site]
          : { site, locations: [{ ...location, site_id: randomUUID() }] },
    error: null,
  }));
  const html = await render(site.id);
  expect(html).toContain("このサイトの地点情報を利用できません");
  expect(html).not.toContain(location.name);
  expect(mocks.from).not.toHaveBeenCalled();
});
