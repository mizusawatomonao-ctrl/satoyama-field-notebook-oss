import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import {
  membershipRequestSchema,
  membershipSnapshotSchema,
  membershipPre,
  membershipStorageKey,
  classifyMembershipEvidence,
  readMembershipSnapshot,
  meaningfulMembershipChange,
  type MembershipSnapshot,
} from "./official-session-membership-contract";
import {
  loadMembershipEvidence,
  persistMembershipEvidence,
  clearMembershipEvidence,
} from "./official-session-membership-storage";
import {
  submitMembership,
  prepareMembership,
  verifyMembershipParticipant,
  reconcileMembership,
} from "./official-session-membership";
import type {
  SafeRosterEntry,
  SessionRoster,
  MembershipReconciliationReceipt,
} from "./session-management-contract";
vi.mock("server-only", () => ({}));
const survey = randomUUID(),
  code = randomUUID();
const at = "2026-10-03T00:00:00.123456Z";
const entry: SafeRosterEntry = {
  participant_code: code,
  role: "viewer",
  stored_status: "active",
  effective_status: "active",
  valid_from: at,
  valid_until: null,
  generation: 1,
};
const roster: SessionRoster = {
  evaluated_at: "2026-10-03T01:00:00Z",
  time_zone: "Asia/Tokyo",
  entries: [entry],
};
const context = {
  survey_id: survey,
  session_code: survey,
  program_id: randomUUID(),
  program_name: "Safe Program",
  place: { field_name: "Safe Field", location: null },
  started_at: "2026-01-01T00:00:00Z",
  ended_at: null,
  field_end: null,
  field_end_version: 0,
  time_zone: "Asia/Tokyo",
  state: "open",
};
const request = {
  survey_id: survey,
  participant_code: code,
  mutation: "grant",
  intent: {
    role: "viewer",
    start_mode: "server_time",
    validity: { mode: "no_expiry" },
    reason: "  operator input  ",
  },
};
const snapshot = membershipSnapshotSchema.parse({
  ...request,
  version: 1,
  pre: membershipPre(null),
});
const receipt: MembershipReconciliationReceipt = {
  evaluated_at: roster.evaluated_at,
  projection: entry,
  latest_event: {
    action: "granted",
    generation: 1,
    role_after: "viewer",
    status_after: "active",
    valid_from: at,
    valid_until: null,
    occurred_at: at,
    actor_is_current: true,
    reason_matches: true,
  },
};
function client(overrides: Record<string, unknown> = {}) {
  const defaults: Record<string, unknown> = {
    get_official_session_management_context: context,
    get_official_session_roster_safe: { ...roster, entries: [] },
    verify_participant_code_for_session: true,
    grant_session_membership: 1,
    revoke_session_membership: 2,
    get_official_session_membership_reconciliation_receipt_safe: receipt,
  };
  const rpc = vi.fn(async (name: string) => ({
    data: name in overrides ? overrides[name] : defaults[name],
    error: null,
  }));
  const from = vi.fn(() => {
    throw new Error("Forbidden fallback");
  });
  return { client: { rpc, from } as unknown as SupabaseClient<Database>, rpc, from };
}
function store() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}
describe("strict H2 request/snapshot", () => {
  it("accepts UUID, trims reason, requires explicit no expiry/server-now", () => {
    expect(membershipRequestSchema.parse(request).intent.reason).toBe("operator input");
    expect(snapshot.pre.generation).toBeNull();
    expect(readMembershipSnapshot(JSON.stringify(snapshot), survey, code)).toEqual(snapshot);
  });
  it.each([
    { ...request, participant_code: "bad" },
    { ...request, survey_id: "bad" },
    { ...request, operation_id: randomUUID() },
    { ...request, expected_generation: 1 },
    ...["guest", "leader", "administrator"].map((role) => ({
      ...request,
      intent: { ...request.intent, role },
    })),
    ...["", " \t\n "].map((reason) => ({ ...request, intent: { ...request.intent, reason } })),
    { ...request, intent: { ...request.intent, start_mode: "explicit" } },
    { ...request, intent: { ...request.intent, valid_from: at } },
    { ...request, intent: { ...request.intent, validity: { mode: "until", valid_until: "" } } },
    { ...request, intent: { ...request.intent, validity: { mode: "until" } } },
    {
      ...request,
      intent: { ...request.intent, validity: { mode: "no_expiry", valid_until: null } },
    },
    {
      ...request,
      intent: {
        ...request.intent,
        validity: { mode: "until", valid_until: "2026-10-03T00:00:00.1234567Z" },
      },
    },
  ])("rejects malformed/extra/delayed inputs", (q) =>
    expect(membershipRequestSchema.safeParse(q).success).toBe(false),
  );
  it("explicit until requires a valid instant", () => {
    expect(
      membershipRequestSchema.parse({
        ...request,
        intent: { ...request.intent, validity: { mode: "until", valid_until: at } },
      }).intent.validity,
    ).toEqual({ mode: "until", valid_until: at });
  });
  it("rejects corrupt, incomplete, wrong target and generation", () => {
    for (const raw of [
      "bad-json",
      "{}",
      JSON.stringify({ ...snapshot, extra: "PRIVATE" }),
      JSON.stringify({ ...snapshot, pre: { ...snapshot.pre, generation: 0 } }),
      JSON.stringify({ ...snapshot, pre: { ...snapshot.pre, generation: 1 } }),
    ])
      expect(readMembershipSnapshot(raw, survey, code)).toBeNull();
    expect(readMembershipSnapshot(JSON.stringify(snapshot), randomUUID(), code)).toBeNull();
    expect(readMembershipSnapshot(JSON.stringify(snapshot), survey, randomUUID())).toBeNull();
  });
  it("prevents unchanged active/expired/scheduled edits, supports explicit changes", () => {
    const change = membershipRequestSchema.parse({ ...request, mutation: "change" });
    for (const effective_status of ["active", "expired", "scheduled"] as const)
      expect(meaningfulMembershipChange(change, { ...entry, effective_status })).toBe(false);
    expect(
      meaningfulMembershipChange(
        { ...change, intent: { ...change.intent, role: "contributor" } } as typeof change,
        entry,
      ),
    ).toBe(true);
  });
});
describe("Account-scoped evidence storage", () => {
  it("uses one Account/Session/participant key without mutation kind and isolates recovery", () => {
    const s = store();
    const saved = persistMembershipEvidence(s, "account-a", snapshot);
    expect(saved.key).toBe(`official-session-membership-reconcile:v1:account-a:${survey}:${code}`);
    expect(saved.key).not.toContain("grant");
    expect(loadMembershipEvidence(s, "account-b", survey)).toEqual([]);
    expect(loadMembershipEvidence(s, "account-a", randomUUID())).toEqual([]);
    expect(loadMembershipEvidence(s, "account-a", survey)).toEqual([saved]);
    expect(() => persistMembershipEvidence(s, "account-a", snapshot)).toThrow();
    expect(clearMembershipEvidence(s, saved)).toBe(true);
  });
  it("does not replace corruption or clear a different exact snapshot", () => {
    const s = store();
    const key = membershipStorageKey("a", survey, code);
    s.setItem(key, "PRIVATE corrupt");
    const saved = loadMembershipEvidence(s, "a", survey)[0];
    expect(saved.snapshot).toBeNull();
    expect(() => persistMembershipEvidence(s, "a", snapshot)).toThrow();
    s.setItem(key, "another uncertain state");
    expect(clearMembershipEvidence(s, saved)).toBe(false);
    expect(s.getItem(key)).toBe("another uncertain state");
  });
  it("persistence failure/readback failure throws before any dispatch can follow", () => {
    const s = store();
    expect(() =>
      persistMembershipEvidence(
        {
          ...s,
          setItem: () => {
            throw new Error("Quota");
          },
        },
        "a",
        snapshot,
      ),
    ).toThrow();
    expect(() => persistMembershipEvidence({ ...s, setItem: () => {} }, "a", snapshot)).toThrow();
  });
});
describe("bounded reconciliation A–F", () => {
  it.each([
    ["revoked", "viewer", "revoked", "granted"],
    ["revoked", "contributor", "revoked", "granted"],
    ["active", "viewer", "expired", "granted"],
    ["active", "contributor", "expired", "role_changed"],
  ] as const)(
    "H3 %s %s (%s) reconciles %s without a new action",
    (stored_status, role, effective_status, action) => {
      const pre = {
        ...entry,
        stored_status,
        role,
        effective_status,
        valid_from: "2000-01-01T00:00:00Z",
        valid_until: "2000-01-02T00:00:00Z",
      };
      const next = { ...entry, generation: 2 };
      const intent = membershipSnapshotSchema.parse({
        ...snapshot,
        mutation: stored_status === "revoked" ? "grant" : "change",
        pre: membershipPre(pre),
      });
      expect(
        classifyMembershipEvidence(
          intent,
          { ...roster, entries: [next] },
          {
            ...receipt,
            projection: next,
            latest_event: { ...receipt.latest_event!, generation: 2, action },
          },
        ),
      ).toBe("matching-recorded");
    },
  );
  it("matches new membership N=null → 1 with internally consistent microsecond evidence", () => {
    expect(classifyMembershipEvidence(snapshot, roster, receipt)).toBe("matching-recorded");
    const offset = {
      ...receipt,
      latest_event: { ...receipt.latest_event!, occurred_at: "2026-10-03T09:00:00.123456+09:00" },
    };
    expect(classifyMembershipEvidence(snapshot, roster, offset)).toBe("matching-recorded");
  });
  it("unchanged/absent state stays unattributed", () => {
    expect(
      classifyMembershipEvidence(
        snapshot,
        { ...roster, entries: [] },
        { ...receipt, projection: null, latest_event: null },
      ),
    ).toBe("inconclusive-current-state");
    const s = {
      ...snapshot,
      pre: membershipPre(entry),
      mutation: "change",
      intent: { ...snapshot.intent, role: "contributor" },
    } as MembershipSnapshot;
    expect(classifyMembershipEvidence(s, roster, receipt)).toBe("inconclusive-current-state");
  });
  it.each([
    { generation: 2 },
    { role: "contributor" },
    { stored_status: "revoked", effective_status: "revoked" },
    { valid_until: "2027-01-01T00:00:00Z" },
    { participant_code: randomUUID() },
  ])("projection jump/mismatch is inconclusive", (patch) => {
    const projection = { ...entry, ...patch } as SafeRosterEntry;
    expect(
      classifyMembershipEvidence(
        snapshot,
        { ...roster, entries: [projection] },
        { ...receipt, projection },
      ),
    ).toBe("inconclusive");
  });
  it.each([
    { generation: 2 },
    { role_after: "contributor" },
    { status_after: "revoked" },
    { action: "role_changed" },
    { valid_until: "2027-01-01T00:00:00Z" },
    { valid_from: "2026-10-03T00:00:00.123457Z" },
    { occurred_at: "2026-10-03T00:00:00.123457Z" },
    { actor_is_current: false },
    { reason_matches: false },
  ])("event/actor/reason/one-microsecond mismatch is inconclusive", (patch) => {
    expect(
      classifyMembershipEvidence(snapshot, roster, {
        ...receipt,
        latest_event: {
          ...receipt.latest_event!,
          ...patch,
        } as MembershipReconciliationReceipt["latest_event"],
      }),
    ).toBe("inconclusive");
  });
  it("different roster/receipt projections fail attribution", () => {
    expect(
      classifyMembershipEvidence(
        snapshot,
        { ...roster, entries: [{ ...entry, generation: 2 }] },
        receipt,
      ),
    ).toBe("inconclusive");
  });
  it("matches role change/validity change and revoke pre-interval semantics", () => {
    const next = { ...entry, role: "contributor" as const, generation: 2 };
    const change = membershipSnapshotSchema.parse({
      ...snapshot,
      mutation: "change",
      pre: membershipPre(entry),
      intent: { ...snapshot.intent, role: "contributor" },
    });
    expect(
      classifyMembershipEvidence(
        change,
        { ...roster, entries: [next] },
        {
          ...receipt,
          projection: next,
          latest_event: {
            ...receipt.latest_event!,
            generation: 2,
            action: "role_changed",
            role_after: "contributor",
          },
        },
      ),
    ).toBe("matching-recorded");
    const revoke = membershipSnapshotSchema.parse({
      ...snapshot,
      mutation: "revoke",
      pre: membershipPre(entry),
      intent: { role: null, start_mode: null, validity: null, reason: "revoke" },
    });
    const revoked = {
      ...entry,
      generation: 2,
      stored_status: "revoked" as const,
      effective_status: "revoked" as const,
    };
    const r = {
      ...receipt,
      projection: revoked,
      latest_event: {
        ...receipt.latest_event!,
        generation: 2,
        action: "revoked" as const,
        role_after: null,
        status_after: "revoked" as const,
      },
    };
    expect(classifyMembershipEvidence(revoke, { ...roster, entries: [revoked] }, r)).toBe(
      "matching-recorded",
    );
    expect(
      classifyMembershipEvidence(
        revoke,
        { ...roster, entries: [revoked] },
        { ...r, latest_event: { ...r.latest_event, valid_from: "2026-10-03T00:00:00.123457Z" } },
      ),
    ).toBe("inconclusive");
  });
});
describe("server adapters never replay or use raw tables", () => {
  it.each(["no_expiry", "until"] as const)(
    "ended verifies and grants viewer with %s",
    async (mode) => {
      const c = client({
        get_official_session_management_context: {
          ...context,
          state: "ended",
          ended_at: at,
          field_end: { mode: "unknown", at: null },
          field_end_version: 1,
        },
      });
      const q = membershipSnapshotSchema.parse({
        ...snapshot,
        intent: {
          ...snapshot.intent,
          validity: mode === "until" ? { mode, valid_until: "2099-01-01T00:00:00Z" } : { mode },
        },
      });
      expect(
        await verifyMembershipParticipant(c.client, { survey_id: survey, participant_code: code }),
      ).toBe(true);
      expect(await prepareMembership(c.client, { ...request, intent: q.intent })).toEqual({
        pre: membershipPre(null),
      });
      expect(await submitMembership(c.client, q)).toEqual({ kind: "success" });
      expect(c.rpc).toHaveBeenCalledWith(
        "grant_session_membership",
        expect.objectContaining({
          p_role: "viewer",
          p_valid_until: mode === "until" ? "2099-01-01T00:00:00Z" : null,
        }),
      );
      expect(c.from).not.toHaveBeenCalled();
    },
  );
  it("ended denies contributor intent but permits viewer downgrade and stored-active revoke", async () => {
    const current = { ...entry, role: "contributor" };
    const c = client({
      get_official_session_management_context: {
        ...context,
        state: "ended",
        ended_at: at,
        field_end: { mode: "unknown", at: null },
        field_end_version: 1,
      },
      get_official_session_roster_safe: { ...roster, entries: [current] },
    });
    expect(
      await prepareMembership(c.client, {
        ...request,
        mutation: "change",
        intent: {
          ...request.intent,
          role: "contributor",
          validity: { mode: "until", valid_until: "2099-01-01T00:00:00Z" },
        },
      }),
    ).toEqual({ kind: "denied" });
    expect(
      await submitMembership(c.client, {
        ...snapshot,
        mutation: "change",
        pre: membershipPre(current as SafeRosterEntry),
      }),
    ).toEqual({ kind: "success" });
    expect(
      await submitMembership(c.client, {
        ...snapshot,
        mutation: "revoke",
        pre: membershipPre(current as SafeRosterEntry),
        intent: { role: null, start_mode: null, validity: null, reason: "revoke" },
      }),
    ).toEqual({ kind: "success" });
  });
  it("stale open viewer may submit after end, but archive denies it before dispatch", async () => {
    for (const state of ["ended", "archived"]) {
      const c = client();
      const prior = c.rpc.getMockImplementation()!;
      let reads = 0;
      c.rpc.mockImplementation(async (name) =>
        name === "get_official_session_management_context" && ++reads > 1
          ? {
              error: null,
              data: {
                ...context,
                state,
                ended_at: at,
                field_end: { mode: "unknown", at: null },
                field_end_version: 1,
              },
            }
          : prior(name),
      );
      expect(await submitMembership(c.client, snapshot)).toEqual({
        kind: state === "ended" ? "success" : "denied",
      });
      expect(c.rpc.mock.calls.filter(([name]) => name === "grant_session_membership")).toHaveLength(
        state === "ended" ? 1 : 0,
      );
    }
  });
  it("prepares fresh safe pre only, returns sanitized normal success, server time start", async () => {
    const c = client();
    expect(await prepareMembership(c.client, request)).toEqual({ pre: membershipPre(null) });
    expect(await submitMembership(c.client, snapshot)).toEqual({ kind: "success" });
    expect(c.rpc).toHaveBeenCalledWith("grant_session_membership", {
      p_survey_id: survey,
      p_participant_id: code,
      p_role: "viewer",
      p_valid_from: null,
      p_valid_until: null,
      p_reason: "operator input",
    });
    expect(c.rpc.mock.calls.filter(([name]) => name === "grant_session_membership")).toHaveLength(
      1,
    );
    expect(c.from).not.toHaveBeenCalled();
  });
  it.each(["archived"])("forged %s grant and revoke never reach mutation RPC", async (state) => {
    const c = client({
      get_official_session_management_context: {
        ...context,
        state,
        ended_at: at,
        field_end: { mode: "unknown", at: null },
        field_end_version: 1,
      },
    });
    for (const s of [
      snapshot,
      membershipSnapshotSchema.parse({
        ...snapshot,
        mutation: "revoke",
        pre: membershipPre(entry),
        intent: { role: null, start_mode: null, validity: null, reason: "revoke" },
      }),
    ])
      expect(await submitMembership(c.client, s)).toEqual({ kind: "denied" });
    expect(
      c.rpc.mock.calls.every(
        ([name]) => !["grant_session_membership", "revoke_session_membership"].includes(name),
      ),
    ).toBe(true);
  });
  it("rechecks management context immediately before dispatch, rejects concurrent end", async () => {
    const c = client();
    let contexts = 0;
    c.rpc.mockImplementation(async (name) => ({
      error: null,
      data:
        name === "get_official_session_management_context"
          ? ++contexts === 1
            ? context
            : { ...context, state: "ended", ended_at: at, field_end: { mode: "unknown", at: null } }
          : name === "get_official_session_roster_safe"
            ? { ...roster, entries: [] }
            : true,
    }));
    const contributor = { ...snapshot, intent: { ...snapshot.intent, role: "contributor" } };
    expect(await submitMembership(c.client, contributor)).toEqual({ kind: "denied" });
    expect(c.rpc.mock.calls.some(([name]) => name === "grant_session_membership")).toBe(false);
  });
  it.each([false, null, { private: "SECRET" }])(
    "verification negative/unavailable is the same public false",
    async (data) => {
      const c = client({ verify_participant_code_for_session: data });
      expect(
        await verifyMembershipParticipant(c.client, { survey_id: survey, participant_code: code }),
      ).toBe(false);
    },
  );
  it.each([null, {}, "1", 0, -1, Number.MAX_SAFE_INTEGER + 1])(
    "malformed mutation response retains uncertainty without second call",
    async (data) => {
      const c = client({ grant_session_membership: data });
      expect(await submitMembership(c.client, snapshot)).toEqual({ kind: "uncertain" });
      expect(c.rpc.mock.calls.filter(([name]) => name === "grant_session_membership")).toHaveLength(
        1,
      );
      expect(c.from).not.toHaveBeenCalled();
    },
  );
  it("unknown internal error maps to sanitized uncertainty, no reason logs", async () => {
    const c = client();
    const prior = c.rpc.getMockImplementation()!;
    c.rpc.mockImplementation(async (name) =>
      name === "grant_session_membership"
        ? ({ data: null, error: { code: "PRIVATE", message: "SECRET" } } as never)
        : prior(name),
    );
    expect(await submitMembership(c.client, snapshot)).toEqual({ kind: "uncertain" });
  });
  it("stale pre and unchanged role/expiry fail before dispatch", async () => {
    const c = client({ get_official_session_roster_safe: roster });
    expect((await submitMembership(c.client, snapshot)).kind).toBe("invalid");
    expect((await prepareMembership(c.client, { ...request, mutation: "change" })).kind).toBe(
      "invalid",
    );
    expect(c.rpc.mock.calls.some(([name]) => name === "grant_session_membership")).toBe(false);
  });
  it("reconciliation after end/archive reads safe information without mutation or raw receipt disclosure", async () => {
    for (const state of ["ended", "archived"]) {
      const c = client({
        get_official_session_management_context: {
          ...context,
          state,
          ended_at: at,
          field_end: { mode: "unknown", at: null },
        },
        get_official_session_roster_safe: roster,
      });
      expect(await reconcileMembership(c.client, snapshot)).toEqual({
        kind: "matching-recorded",
        roster,
      });
      expect(
        c.rpc.mock.calls.some(
          ([name]) => name.includes("grant_session") || name.includes("revoke_session"),
        ),
      ).toBe(false);
      expect(c.from).not.toHaveBeenCalled();
    }
  });
  it.each([
    "get_official_session_roster_safe",
    "get_official_session_membership_reconciliation_receipt_safe",
    "get_official_session_management_context",
  ])("malformed/access loss at %s → unavailable, no fallback", async (name) => {
    const c = client({
      [name]: { PRIVATE: "SECRET" },
      get_official_session_roster_safe: name === "get_official_session_roster_safe" ? {} : roster,
    });
    expect(await reconcileMembership(c.client, snapshot)).toEqual({
      kind: "access-unavailable",
      roster: null,
    });
    expect(c.from).not.toHaveBeenCalled();
  });
});
