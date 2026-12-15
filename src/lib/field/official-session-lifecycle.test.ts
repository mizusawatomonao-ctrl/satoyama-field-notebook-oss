import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { submitOfficialLifecycle } from "./official-session-lifecycle";
import {
  endOfficialSession,
  correctOfficialSessionFieldEnd,
} from "./official-session-lifecycle-actions";
import {
  lifecycleMatchesContext,
  receiptMatchesRequest,
  readSavedLifecycleOperation,
  lifecycleStorageKey,
  sameLifecycleInstant,
  type LifecycleReceipt,
  type LifecycleRequest,
} from "./official-session-lifecycle-contract";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  auth: vi.fn(),
  revalidate: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({
  verifySession: async () => {
    mocks.auth();
    return { supabase: mocks };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
const client = mocks as unknown as SupabaseClient<Database>;
const id = randomUUID();
const end: LifecycleRequest = {
  kind: "end",
  survey_id: id,
  operation_id: randomUUID(),
  field_end_mode: "known",
  field_ended_at: "2026-01-01T01:00:00.000Z",
  field_end_unknown_reason: null,
  reason: "受付終了",
};
const correction: LifecycleRequest = {
  kind: "correct",
  survey_id: id,
  operation_id: randomUUID(),
  expected_field_end_version: 1,
  field_ended_at: "2026-01-01T02:00:00.000Z",
  source: "調査責任者の記録",
  reason: "時刻を確認",
};
const context = {
  survey_id: id,
  session_code: id,
  program_id: randomUUID(),
  program_name: "安全 Program",
  place: { field_name: "安全フィールド", location: null },
  started_at: "2026-01-01T00:00:00Z",
  ended_at: null as string | null,
  field_end: null as { mode: "known"; at: string } | null,
  field_end_version: 0,
  state: "open" as "open" | "ended",
  time_zone: "Asia/Tokyo",
};
const ended = {
  ...context,
  ended_at: "2026-01-01T03:00:00.123456+00:00",
  field_end: { mode: "known" as const, at: end.field_ended_at! },
  field_end_version: 1,
  state: "ended" as const,
};
const endRpc = {
  survey_id: id,
  operation_id: end.operation_id,
  lifecycle_event_id: randomUUID(),
  field_end_mode: "known",
  field_ended_at: end.field_ended_at,
  ended_at: ended.ended_at,
};
const correctionRpc = {
  survey_id: id,
  operation_id: correction.operation_id,
  lifecycle_event_id: randomUUID(),
  field_ended_at: correction.field_ended_at,
  field_end_version: 2,
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.from.mockImplementation(() => {
    throw new Error("PRIVATE raw forbidden");
  });
  mocks.rpc.mockImplementation(async (name: string) => ({
    data: name === "get_official_session_management_context" ? context : endRpc,
    error: null,
  }));
});
function reply(value: unknown, error: unknown = null, c: unknown = context) {
  mocks.rpc.mockImplementation(async (name: string) => ({
    data: name === "get_official_session_management_context" ? c : value,
    error: name === "get_official_session_management_context" ? null : error,
  }));
}
describe("G3 narrow lifecycle adapters/actions", () => {
  it("authenticates and sends only known actual finish, separate reason and fixed ID; never client write-close", async () => {
    const result = await endOfficialSession({ ...end, reason: " 受付終了 " });
    expect(mocks.auth).toHaveBeenCalledOnce();
    expect(mocks.rpc.mock.calls[0]).toEqual([
      "get_official_session_management_context",
      { p_survey_id: id },
    ]);
    expect(mocks.rpc.mock.calls[1]).toEqual([
      "end_official_survey",
      {
        p_survey_id: id,
        p_field_end_mode: "known",
        p_field_ended_at: end.field_ended_at,
        p_field_end_unknown_reason: null,
        p_reason: end.reason,
        p_operation_id: end.operation_id,
      },
    ]);
    expect(result).toMatchObject({
      receipt: { kind: "end", survey_id: id, ended_at: ended.ended_at },
    });
    expect(JSON.stringify(result)).not.toMatch(/lifecycle_event_id|安全|program_id/);
    expect(mocks.revalidate).toHaveBeenCalledWith(`/management/sessions/${id}`, "layout");
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("unknown mode requires its own reason and never invents an actual finish", async () => {
    reply({ ...endRpc, field_end_mode: "unknown", field_ended_at: null });
    expect(
      await endOfficialSession({
        ...end,
        field_end_mode: "unknown",
        field_ended_at: null,
        field_end_unknown_reason: " 責任者に照会中 ",
      }),
    ).toHaveProperty("receipt");
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({
      p_field_ended_at: null,
      p_field_end_unknown_reason: "責任者に照会中",
      p_reason: "受付終了",
    });
  });
  it("correction preserves expected version/source/reason and strips event ID", async () => {
    reply(correctionRpc, null, ended);
    const result = await correctOfficialSessionFieldEnd(correction);
    expect(result).toMatchObject({
      receipt: { kind: "correct", field_end_version: 2, ended_at: ended.ended_at },
    });
    expect(mocks.rpc.mock.calls[1]).toEqual([
      "correct_official_survey_field_end",
      {
        p_survey_id: id,
        p_expected_field_end_version: 1,
        p_field_ended_at: correction.field_ended_at,
        p_source: correction.source,
        p_reason: correction.reason,
        p_operation_id: correction.operation_id,
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/lifecycle_event_id|source|reason/);
  });
  it("end and correction replay keep their exact frozen payloads even after context has advanced", async () => {
    reply(endRpc, null, ended);
    expect(await endOfficialSession(end)).toEqual(await endOfficialSession(end));
    expect(mocks.rpc.mock.calls[1]).toEqual(mocks.rpc.mock.calls[3]);
    reply(correctionRpc, null, { ...ended, field_end_version: 7 });
    expect(await correctOfficialSessionFieldEnd(correction)).toHaveProperty("receipt");
    expect(mocks.rpc.mock.lastCall?.[1].p_expected_field_end_version).toBe(1);
  });
  it.each([
    { operation_id: "bad" },
    { survey_id: "bad" },
    { reason: " " },
    { ended_at: "2026-01-01T00:00:00Z" },
    { field_end_mode: "unknown" },
    { field_end_unknown_reason: "not allowed" },
    { field_ended_at: null },
    { field_ended_at: "not a timestamp" },
    { kind: "correct" },
  ])("rejects invalid end shape before RPC: %j", async (change) => {
    expect(await submitOfficialLifecycle(client, "end", { ...end, ...change })).toMatchObject({
      kind: "invalid",
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([
    { expected_field_end_version: -1 },
    { expected_field_end_version: "1" },
    { source: " " },
    { field_ended_at: null },
    { source: "x".repeat(4001) },
  ])("rejects correction shape before RPC: %j", async (change) => {
    expect(
      await submitOfficialLifecycle(client, "correct", { ...correction, ...change }),
    ).toMatchObject({ kind: "invalid" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([null, { ...context, site_id: "PRIVATE" }, { ...context, survey_id: randomUUID() }])(
    "fails terminally on unauthorized/malformed management context: %j",
    async (c) => {
      reply(endRpc, null, c);
      expect(await endOfficialSession(end)).toMatchObject({ kind: "denied" });
      expect(mocks.rpc).toHaveBeenCalledOnce();
      expect(mocks.from).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["42501", "PRIVATE denied", "denied"],
    ["22023", "operation_id_reuse_conflict", "conflict"],
    ["23514", "session_already_ended", "changed"],
    ["23514", "session_not_endable", "changed"],
    ["23514", "field_end_version_conflict", "changed"],
    ["23514", "field_end_unchanged", "changed"],
    ["22023", "field_end_before_start", "invalid"],
    ["22023", "field_end_after_close", "invalid"],
    ["22023", "PRIVATE unexpected", "uncertain"],
    ["500", "PRIVATE transport", "uncertain"],
  ])("maps exact %s/%s safely to %s", async (code, message, kind) => {
    reply(null, { code, message, details: "PRIVATE internal rows" });
    const result = await endOfficialSession(end);
    expect(result).toMatchObject({ kind });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });
  it.each([
    null,
    { ...endRpc, extra: "PRIVATE" },
    { ...endRpc, survey_id: randomUUID() },
    { ...endRpc, operation_id: randomUUID() },
    { ...endRpc, lifecycle_event_id: "bad" },
    { ...endRpc, field_end_mode: "unknown" },
    { ...endRpc, field_ended_at: "2026-01-01T02:00:00Z" },
    { ...endRpc, ended_at: "2025-01-01T00:00:00Z" },
  ])("rejects malformed/mismatched end success: %j", async (data) => {
    reply(data);
    expect(await endOfficialSession(end)).toMatchObject({ kind: "uncertain" });
  });
  it.each([
    { ...correctionRpc, field_end_version: 1 },
    { ...correctionRpc, field_end_version: 3 },
    { ...correctionRpc, field_ended_at: "2026-01-01T04:00:00Z" },
    { ...correctionRpc, source: "PRIVATE" },
  ])("rejects malformed/mismatched correction success: %j", async (data) => {
    reply(data, null, ended);
    expect(await correctOfficialSessionFieldEnd(correction)).toMatchObject({ kind: "uncertain" });
  });
  it("does not disclose thrown transport errors", async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "get_official_session_management_context") return { data: context, error: null };
      throw new Error("PRIVATE");
    });
    expect(await endOfficialSession(end)).toMatchObject({ kind: "uncertain" });
  });
});
describe("G3 retry and fresh-context reconciliation", () => {
  const receipt: LifecycleReceipt = {
    kind: "end",
    survey_id: id,
    operation_id: end.operation_id,
    field_end_mode: "known",
    field_ended_at: end.field_ended_at,
    ended_at: ended.ended_at,
  };
  it("requires exact matching successful operation AND fresh authoritative state", () => {
    expect(lifecycleMatchesContext(receipt, ended)).toBe(true);
    for (const change of [
      { survey_id: randomUUID() },
      { state: "open" as const },
      { field_end_version: 2 },
      { ended_at: "2026-01-01T03:00:00.123457Z" },
      { field_end: { mode: "unknown" as const, at: null } },
    ])
      expect(lifecycleMatchesContext(receipt, { ...ended, ...change })).toBe(false);
    expect(sameLifecycleInstant("2026-01-01T12:00:00.123456+09:00", ended.ended_at)).toBe(true);
    expect(sameLifecycleInstant("2026-01-01T03:00:00.123457Z", ended.ended_at)).toBe(false);
  });
  it("correction requires exact version, actual finish and unchanged write-close", () => {
    const r: LifecycleReceipt = { kind: "correct", ...correctionRpc, ended_at: ended.ended_at };
    expect(receiptMatchesRequest(r, correction)).toBe(true);
    const c = {
      ...ended,
      field_end_version: 2,
      field_end: { mode: "known" as const, at: correction.field_ended_at },
    };
    expect(lifecycleMatchesContext(r, c)).toBe(true);
    expect(lifecycleMatchesContext(r, { ...c, field_end_version: 3 })).toBe(false);
  });
  it("restores only strict target/operation success and exact pending retry state", () => {
    const op = { request: end, receipt };
    expect(readSavedLifecycleOperation(JSON.stringify(op))).toEqual(op);
    expect(readSavedLifecycleOperation(JSON.stringify({ request: correction }))).toEqual({
      request: correction,
    });
    for (const raw of [
      "bad",
      "null",
      JSON.stringify({ ...op, actor: "PRIVATE" }),
      JSON.stringify({ ...op, receipt: { ...receipt, operation_id: randomUUID() } }),
    ])
      expect(readSavedLifecycleOperation(raw)).toBeNull();
    expect(lifecycleStorageKey("A", "end", id)).not.toEqual(lifecycleStorageKey("B", "end", id));
    expect(lifecycleStorageKey("A", "end", id)).not.toEqual(
      lifecycleStorageKey("A", "correct", id),
    );
  });
});
