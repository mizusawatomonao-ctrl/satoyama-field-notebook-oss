import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { OfficialSessionParticipants, MembershipEditor } from "./official-session-participants";
import {
  membershipStorageKey,
  membershipSnapshotSchema,
  membershipPre,
} from "@/lib/field/official-session-membership-contract";
import type { SessionRoster } from "@/lib/field/session-management-contract";
const mocks = vi.hoisted(() => ({
  mounted: true,
  namespace: { namespace: { auth_context_id: "account-a" }, loading: false } as {
    namespace: { auth_context_id: string } | null;
    loading: boolean;
  },
  get: vi.fn(),
  key: vi.fn(),
  refresh: vi.fn(),
  length: 0,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: () => mocks.mounted,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/installation/active-namespace-provider", () => ({
  useActiveNamespace: () => mocks.namespace,
}));
vi.mock("@/lib/field/official-session-membership-actions", () => ({
  verifyOfficialSessionParticipant: vi.fn(),
  prepareOfficialSessionMembership: vi.fn(),
  mutateOfficialSessionMembership: vi.fn(),
  reconcileOfficialSessionMembership: vi.fn(),
  refreshOfficialSessionRoster: vi.fn(),
}));
const survey = "10000000-0000-4000-8000-000000000001",
  code = "20000000-0000-4000-8000-000000000001";
const at = "2026-01-01T00:00:00Z";
const roster: SessionRoster = {
  evaluated_at: at,
  time_zone: "Asia/Tokyo",
  entries: [
    {
      participant_code: code,
      role: "viewer",
      stored_status: "active",
      effective_status: "scheduled",
      valid_from: "2027-01-01T00:00:00Z",
      valid_until: null,
      generation: 3,
    },
  ],
};
const s = membershipSnapshotSchema.parse({
  version: 1,
  survey_id: survey,
  participant_code: code,
  mutation: "grant",
  pre: membershipPre(null),
  intent: {
    role: "viewer",
    start_mode: "server_time",
    validity: { mode: "no_expiry" },
    reason: "PRIVATE-OPERATOR-REASON",
  },
});
const render = (state: "open" | "ended" | "archived" = "open") =>
  renderToStaticMarkup(
    createElement(OfficialSessionParticipants, {
      surveyId: survey,
      timeZone: "Asia/Tokyo",
      state,
      roster,
    }),
  );
beforeEach(() => {
  vi.clearAllMocks();
  mocks.mounted = true;
  mocks.namespace = { namespace: { auth_context_id: "account-a" }, loading: false };
  mocks.length = 0;
  mocks.get.mockReturnValue(null);
  vi.stubGlobal("sessionStorage", {
    get length() {
      return mocks.length;
    },
    getItem: mocks.get,
    key: mocks.key,
  });
});
it("SSR/loading show safe roster only without mutation controls or storage", () => {
  mocks.mounted = false;
  expect(render()).not.toContain("<form");
  expect(mocks.get).not.toHaveBeenCalled();
  mocks.mounted = true;
  mocks.namespace.loading = true;
  expect(render()).not.toContain("<form");
});
it("renders separate stored/effective/generation and Session-zone interval", () => {
  const html = render();
  expect(html).toContain(code);
  expect(html).toContain("保存された状態");
  expect(html).toContain("active");
  expect(html).toContain("開始前 (scheduled)");
  expect(html).toContain("generation");
  expect(html).toContain("09:00:00 (Asia/Tokyo)");
  expect(html).not.toMatch(/Guest|valid_from.*input|同じ操作を再試行/);
});
it.each(["archived"] as const)("%s retains roster without grant/change/revoke form", (state) => {
  expect(render(state)).toContain(code);
  expect(render(state)).toContain("読み取り専用");
  expect(render(state)).not.toMatch(
    /<form|役割・期限を変更|取消の内容を入力|参加者コードを確認|再付与/,
  );
});
it("ended enables exact-code verification, viewer changes and stored-active revoke", () => {
  const html = render("ended");
  expect(html).toContain("参加者コードを確認");
  expect(html).toContain("役割・期限を変更");
  expect(html).toContain("取消の内容を入力");
  expect(html).toContain("viewer の閲覧権限のみ");
  expect(html).not.toContain("読み取り専用です");
});
it.each([false, true])(
  "editor viewerOnly=%s renders exact role choices and explicit validity/reason",
  (viewerOnly) => {
    const html = renderToStaticMarkup(
      createElement(MembershipEditor, {
        code,
        surveyId: survey,
        mutation: "change",
        entry: { ...roster.entries[0], role: "contributor" },
        timeZone: "Asia/Tokyo",
        viewerOnly,
        disabled: false,
        confirm: vi.fn(),
        cancel: vi.fn(),
      }),
    );
    expect(html).toContain('<option value="viewer"');
    expect(html.includes('<option value="contributor"')).toBe(!viewerOnly);
    if (viewerOnly) expect(html).toContain('<option value="viewer" selected=""');
    expect(html).toContain('value="until"');
    expect(html).toContain('value="no_expiry"');
    expect(html).toMatch(/textarea[^>]*name="reason"[^>]*required/);
    expect(html).not.toContain('name="valid_from"');
  },
);
it("reload restores only current Account evidence, blocks mutation and never echoes reason", () => {
  mocks.length = 1;
  mocks.key.mockReturnValue(membershipStorageKey("account-a", survey, code));
  mocks.get.mockReturnValue(JSON.stringify(s));
  const html = render();
  expect(html).toContain("保存した不確定な操作");
  expect(html).toContain("現在の参加状態と変更記録を確認");
  expect(html).not.toContain("PRIVATE-OPERATOR-REASON");
  expect(html).not.toContain("同じ操作を再試行");
  expect(html).toContain("disabled");
  mocks.namespace.namespace = { auth_context_id: "account-b" };
  expect(render()).not.toContain("保存した不確定な操作");
  mocks.namespace.namespace = { auth_context_id: "account-a" };
  expect(render()).toContain("保存した不確定な操作");
});
it.each(["ended", "archived"] as const)(
  "%s retains uncertain reconciliation and never offers replay",
  (state) => {
    mocks.length = 1;
    mocks.key.mockReturnValue(membershipStorageKey("account-a", survey, code));
    mocks.get.mockReturnValue(JSON.stringify(s));
    const html = render(state);
    expect(html).toContain("現在の参加状態と変更記録を確認");
    expect(html).not.toContain("同じ操作を再試行");
    expect(html).not.toContain("PRIVATE-OPERATOR-REASON");
    if (state === "ended") expect(html).toMatch(/button[^>]*disabled/);
  },
);
it.each([
  "bad-json",
  "{}",
  JSON.stringify({ ...s, survey_id: "10000000-0000-4000-8000-000000000002" }),
])("corrupt evidence fails closed and offers deliberate abandonment", (raw) => {
  mocks.length = 1;
  mocks.key.mockReturnValue(membershipStorageKey("account-a", survey, code));
  mocks.get.mockReturnValue(raw);
  const html = render();
  expect(html).toContain("送信は停止しています");
  expect(html).toContain("失敗を証明しません");
  expect(html).not.toContain("現在の参加状態と変更記録を確認");
});
it("unavailable storage and namespace never enable mutation", () => {
  mocks.length = 1;
  mocks.key.mockImplementation(() => {
    throw new Error("Unavailable");
  });
  expect(render()).toContain("変更は送信していません");
  expect(render()).toContain("disabled");
  mocks.namespace.namespace = null;
  expect(render()).not.toContain("<form");
  expect(render()).toContain("Account 区分を確認できません");
});
