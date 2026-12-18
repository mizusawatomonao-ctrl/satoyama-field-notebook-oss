import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "@/app/page";
import IndexPage from "./page";
import ContextPage from "./[id]/page";
import NotFoundPage from "./[id]/not-found";
import { ManagementSessionIdentity } from "@/components/field/management-session-identity";
import type { ManagedSessionSummary } from "@/lib/field/session-management-contract";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({
  verifySession: async () => ({ user: { email: "self@example.test" }, supabase: mocks }),
  getCurrentProfile: async () => ({ display_name: "Self", role: "admin" }),
}));
vi.mock("@/lib/field/site-access", () => ({ listSites: async () => [] }));
vi.mock("@/lib/field/session-route-access", () => ({ listHomeSessions: async () => [] }));
vi.mock("@/components/auth/logout-guard", () => ({ LogoutGuard: () => null }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("GENERIC_NOT_FOUND");
  },
}));

const program = { program_id: randomUUID(), name: "安全 Program", state: "active" };
const id = randomUUID();
const session: ManagedSessionSummary = {
  survey_id: id,
  session_code: id,
  program_id: program.program_id,
  program_name: program.name,
  place: {
    field_name: "安全フィールド",
    location: { name: "安全地点", code: "A", location_type: "area", archived: true },
  },
  started_at: "2026-01-01T00:00:00Z",
  ended_at: null,
  field_end: null,
  time_zone: "Asia/Tokyo",
  state: "open",
};
const context = { ...session, field_end_version: 0 };
const renderContext = (target: string = id) =>
  ContextPage({ params: Promise.resolve({ id: target }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.from.mockImplementation(() => {
    throw new Error("raw access forbidden");
  });
  mocks.rpc.mockImplementation(async (name: string) => ({
    data:
      name === "list_leader_programs_for_session_management_safe"
        ? [program]
        : name === "list_official_sessions_for_management_safe"
          ? [session]
          : name === "get_official_session_roster_safe"
            ? { evaluated_at: session.started_at, time_zone: session.time_zone, entries: [] }
            : context,
    error: null,
  }));
});

describe("G1 server pages through the real strict F adapters", () => {
  it("shows Home entry only after safe management discovery", async () => {
    expect(renderToStaticMarkup(await HomePage())).toContain('href="/management/sessions"');
    expect(mocks.rpc).toHaveBeenCalledWith("list_leader_programs_for_session_management_safe");
    for (const data of [[], null, [{ ...program, auth_uid: "PRIVATE" }]]) {
      mocks.rpc.mockResolvedValue({ data, error: null });
      expect(renderToStaticMarkup(await HomePage())).not.toContain('href="/management/sessions"');
    }
    mocks.rpc.mockRejectedValue(new Error("PRIVATE transport"));
    expect(renderToStaticMarkup(await HomePage())).not.toContain('href="/management/sessions"');
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("lists active and archived Programs and preserves full exact Session identities", async () => {
    const secondId = randomUUID();
    mocks.rpc.mockImplementation(async (name: string) => ({
      data:
        name === "list_leader_programs_for_session_management_safe"
          ? [{ ...program, state: "archived" }]
          : [session, { ...session, survey_id: secondId, session_code: secondId }],
      error: null,
    }));
    const html = renderToStaticMarkup(await IndexPage());
    expect(html).toContain("アーカイブ済み Program");
    expect(html).toContain(`/management/sessions/${id}`);
    expect(html).toContain(`/management/sessions/${secondId}`);
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
      "list_leader_programs_for_session_management_safe",
      "list_active_leader_programs_safe",
      "list_program_names_for_administration",
      "list_official_sessions_for_management_safe",
    ]);
    expect(mocks.rpc).toHaveBeenLastCalledWith("list_official_sessions_for_management_safe", {
      p_program_id: program.program_id,
    });
    expect(html).not.toMatch(/<form|<input|作成|終了する|参加者|写真なし|evidence/);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("renders safe identity and H2 roster without exposing unauthorized edit fields", async () => {
    const html = renderToStaticMarkup(await renderContext());
    for (const value of [
      id,
      program.program_id,
      program.name,
      "安全フィールド",
      "安全地点",
      "2026-01-01 09:00 (Asia/Tokyo)",
    ])
      expect(html).toContain(value);
    // H2 adds the participant section; SSR still exposes no mutation form.
    expect(html).toContain("参加者管理");
    expect(html).not.toMatch(/<form|<input|観察|訂正|現地終了時刻|記録受付終了/);
    expect(mocks.rpc.mock.calls).toEqual([
      ["get_official_session_management_context", { p_survey_id: id }],
      ["get_official_session_roster_safe", { p_survey_id: id }],
      ["get_official_survey_edit_fields", { p_survey_id: id }],
    ]);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("keeps actual field finish separate from write-close, including unknown archived finish", () => {
    const ended: ManagedSessionSummary = {
      ...session,
      state: "ended",
      ended_at: "2026-01-01T03:00:00Z",
      field_end: { mode: "known", at: "2026-01-01T02:00:00Z" },
    };
    const html = renderToStaticMarkup(createElement(ManagementSessionIdentity, { session: ended }));
    expect(html).toContain("2026-01-01 11:00 (Asia/Tokyo)");
    expect(html).toContain("2026-01-01 12:00 (Asia/Tokyo)");
    const unknown = renderToStaticMarkup(
      createElement(ManagementSessionIdentity, {
        session: { ...ended, state: "archived", field_end: { mode: "unknown", at: null } },
      }),
    );
    expect(unknown).toContain("現地終了時刻</dt><dd>不明");
    expect(unknown).not.toMatch(/所要|時間差|duration/);
  });

  it("makes missing, unauthorized, malformed, mismatched and failed context uniformly unavailable", async () => {
    for (const result of [
      { data: null, error: null },
      { data: context, error: { message: "PRIVATE 42501" } },
      { data: { ...context, site_id: "PRIVATE" }, error: null },
      { data: { ...context, survey_id: randomUUID(), session_code: randomUUID() }, error: null },
    ]) {
      mocks.rpc.mockResolvedValue(result);
      await expect(renderContext()).rejects.toThrow("GENERIC_NOT_FOUND");
    }
    mocks.rpc.mockRejectedValue(new Error("PRIVATE"));
    await expect(renderContext()).rejects.toThrow("GENERIC_NOT_FOUND");
    mocks.rpc.mockClear();
    await expect(renderContext("bad-uuid")).rejects.toThrow("GENERIC_NOT_FOUND");
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(createElement(NotFoundPage))).not.toContain(id);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("fails closed on subsequent calls after revocation, without exposing previously safe labels", async () => {
    expect(renderToStaticMarkup(await renderContext())).toContain("安全フィールド");
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "PRIVATE revoked" } });
    await expect(renderContext()).rejects.toThrow("GENERIC_NOT_FOUND");
    const html = renderToStaticMarkup(await IndexPage());
    expect(html).toContain("管理情報を利用できません");
    expect(html).not.toContain("安全フィールド");
    expect(html).not.toContain(program.name);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("rejects cross-Program list results and drops discovery labels if a fresh Session list fails", async () => {
    mocks.rpc.mockImplementation(async (name: string) => ({
      data:
        name === "list_leader_programs_for_session_management_safe"
          ? [program]
          : [{ ...session, program_id: randomUUID(), program_name: "PRIVATE foreign" }],
      error: null,
    }));
    const html = renderToStaticMarkup(await IndexPage());
    expect(html).toContain("管理情報を利用できません");
    expect(html).not.toContain(program.name);
    expect(html).not.toContain(id);
  });

  it.each([
    "site_id",
    "field_id",
    "location_id",
    "siblings",
    "protected_label",
    "coordinates",
    "geometry",
    "description",
    "actor_id",
    "auth_uid",
    "binding_id",
    "email",
    "reason",
    "observations",
    "notes",
    "media_state",
  ])("never renders contaminated context field %s", async (key) => {
    mocks.rpc.mockResolvedValue({
      data: { ...context, [key]: "G1-PRIVATE-SENTINEL" },
      error: null,
    });
    await expect(renderContext()).rejects.toThrow("GENERIC_NOT_FOUND");
    expect(renderToStaticMarkup(createElement(NotFoundPage))).not.toContain("G1-PRIVATE-SENTINEL");
  });
});
