import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  prepare: vi.fn(),
  submit: vi.fn(),
  reconcile: vi.fn(),
  roster: vi.fn(),
  revalidate: vi.fn(),
  auth: vi.fn(),
}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: mocks.auth }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("./official-session-membership", () => ({
  verifyMembershipParticipant: mocks.verify,
  prepareMembership: mocks.prepare,
  submitMembership: mocks.submit,
  reconcileMembership: mocks.reconcile,
  readMembershipRoster: mocks.roster,
}));
import {
  mutateOfficialSessionMembership,
  prepareOfficialSessionMembership,
  reconcileOfficialSessionMembership,
  verifyOfficialSessionParticipant,
  refreshOfficialSessionRoster,
} from "./official-session-membership-actions";
import { membershipPre } from "./official-session-membership-contract";
const survey = "10000000-0000-4000-8000-000000000001";
const s = {
  version: 1,
  survey_id: survey,
  participant_code: "20000000-0000-4000-8000-000000000001",
  mutation: "grant",
  pre: membershipPre(null),
  intent: {
    role: "viewer",
    start_mode: "server_time",
    validity: { mode: "no_expiry" },
    reason: "OPERATOR-REASON",
  },
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ supabase: "authenticated-client" });
});
it("authenticates every action and delegates only to server-only services", async () => {
  mocks.verify.mockResolvedValue(false);
  expect(await verifyOfficialSessionParticipant(s)).toBe(false);
  mocks.prepare.mockResolvedValue({ pre: s.pre });
  expect(await prepareOfficialSessionMembership(s)).toEqual({ pre: s.pre });
  mocks.reconcile.mockResolvedValue({ kind: "inconclusive", roster: null });
  expect(await reconcileOfficialSessionMembership(s)).toEqual({
    kind: "inconclusive",
    roster: null,
  });
  mocks.roster.mockResolvedValue(null);
  expect(await refreshOfficialSessionRoster({ survey_id: survey })).toBeNull();
  expect(mocks.auth).toHaveBeenCalledTimes(4);
  expect(mocks.reconcile).toHaveBeenCalledWith("authenticated-client", s);
  expect(mocks.submit).not.toHaveBeenCalled();
});
it("normal success revalidates management/Home/Session paths without echoing request or reason", async () => {
  mocks.submit.mockResolvedValue({ kind: "success" });
  expect(await mutateOfficialSessionMembership(s)).toEqual({ kind: "success" });
  expect(mocks.revalidate.mock.calls).toEqual([
    ["/"],
    ["/management/sessions"],
    [`/management/sessions/${survey}`, "layout"],
    [`/surveys/${survey}`, "layout"],
  ]);
});
it("uncertainty never calls mutation twice or receipt reconciliation implicitly", async () => {
  mocks.submit.mockResolvedValue({ kind: "uncertain" });
  expect(await mutateOfficialSessionMembership(s)).toEqual({ kind: "uncertain" });
  expect(mocks.submit).toHaveBeenCalledTimes(1);
  expect(mocks.revalidate).not.toHaveBeenCalled();
  expect(mocks.reconcile).not.toHaveBeenCalled();
});
it("strict roster action rejects extra input fields", async () => {
  expect(await refreshOfficialSessionRoster({ survey_id: survey, actor: "FORGED" })).toBeNull();
  expect(mocks.roster).not.toHaveBeenCalled();
});
