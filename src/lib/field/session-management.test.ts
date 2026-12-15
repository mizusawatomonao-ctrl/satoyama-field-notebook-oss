import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../supabase/database.types";
import {
  leaderProgramSchema,
  managementProgramSchema,
  managedSessionSummarySchema,
  membershipReconciliationReceiptSchema,
  sessionManagementContextSchema,
  sessionRosterSchema,
} from "./session-management-contract";
import {
  getOfficialSessionManagementContext,
  getOfficialSessionMembershipReconciliationReceiptSafe,
  getOfficialSessionRosterSafe,
  listActiveLeaderProgramsSafe,
  listLeaderProgramsForSessionManagementSafe,
  listOfficialSessionsForManagementSafe,
  verifyParticipantCodeForSession,
} from "./session-management";

vi.mock("server-only", () => ({}));

const surveyId = randomUUID();
const programId = randomUUID();
const code = randomUUID();
const at = "2026-10-01T10:00:00+09:00";
const program = { program_id: programId, name: "Program" };
const place = {
  field_name: "Field",
  location: { name: "Area", code: "A", location_type: "area", archived: false },
};
const session = {
  survey_id: surveyId,
  session_code: surveyId,
  program_id: programId,
  program_name: "Program",
  place,
  started_at: at,
  ended_at: null,
  field_end: null,
  time_zone: "Asia/Tokyo",
  state: "open",
};
const context = { ...session, field_end_version: 0 };
const entry = {
  participant_code: code,
  role: "viewer",
  stored_status: "active",
  effective_status: "active",
  valid_from: at,
  valid_until: null,
  generation: 1,
};
const roster = { evaluated_at: at, time_zone: "Asia/Tokyo", entries: [entry] };
const event = {
  action: "granted",
  generation: 1,
  role_after: "viewer",
  status_after: "active",
  valid_from: at,
  valid_until: null,
  occurred_at: at,
  actor_is_current: true,
  reason_matches: true,
};
const receipt = { evaluated_at: at, projection: entry, latest_event: event };

function clientWith(data: unknown, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  const from = vi.fn(() => {
    throw new Error("raw table fallback forbidden");
  });
  return { client: { rpc, from } as unknown as SupabaseClient<Database>, rpc, from };
}

describe("strict management contracts", () => {
  it("accepts only bounded Program, Session, context, roster and receipt shapes", () => {
    expect(leaderProgramSchema.parse(program)).toEqual(program);
    expect(managementProgramSchema.parse({ ...program, state: "archived" }).state).toBe("archived");
    expect(managedSessionSummarySchema.parse(session)).toEqual(session);
    expect(sessionManagementContextSchema.parse(context)).toEqual(context);
    expect(sessionRosterSchema.parse(roster)).toEqual(roster);
    expect(membershipReconciliationReceiptSchema.parse(receipt)).toEqual(receipt);
  });
  it("distinguishes open, known, unknown, pre-E and archived summaries", () => {
    const ended = { ...session, state: "ended", ended_at: at };
    for (const fieldEnd of [
      { mode: "known", at },
      { mode: "unknown", at: null },
    ]) {
      expect(managedSessionSummarySchema.safeParse({ ...ended, field_end: fieldEnd }).success).toBe(
        true,
      );
      expect(
        managedSessionSummarySchema.safeParse({ ...ended, state: "archived", field_end: fieldEnd })
          .success,
      ).toBe(true);
    }
    for (const bad of [
      { ...session, field_end: { mode: "unknown", at: null } },
      { ...ended, field_end: null },
      { ...ended, field_end: { mode: "unknown", at } },
      { ...ended, field_end: { mode: "known", at: "2000-01-01T00:00:00Z" } },
      { ...session, session_code: surveyId.slice(0, 8) },
      { ...session, session_code: randomUUID() },
      { ...session, time_zone: "invalid/zone" },
    ])
      expect(managedSessionSummarySchema.safeParse(bad).success).toBe(false);
  });
  it.each([
    "site_id",
    "location_id",
    "notes",
    "weather",
    "air_temperature_c",
    "creator_participant_id",
    "actor_participant_id",
    "auth_uid",
    "binding_id",
    "reason",
    "audit",
    "observations",
    "observation_count",
    "media_count",
    "has_media",
    "media_state",
    "can_edit",
    "can_end",
    "can_manage",
  ])("rejects excluded Session/context field %s", (key) => {
    expect(managedSessionSummarySchema.safeParse({ ...session, [key]: "secret" }).success).toBe(
      false,
    );
    expect(sessionManagementContextSchema.safeParse({ ...context, [key]: "secret" }).success).toBe(
      false,
    );
  });
  it("rejects nested place, identity and receipt disclosures", () => {
    for (const key of [
      "id",
      "site_id",
      "parent_location_id",
      "siblings",
      "geometry",
      "description",
      "latitude",
      "protected_label",
      "created_at",
    ]) {
      const badPlace = { ...place, location: { ...place.location, [key]: "secret" } };
      expect(managedSessionSummarySchema.safeParse({ ...session, place: badPlace }).success).toBe(
        false,
      );
    }
    for (const key of [
      "auth_uid",
      "binding_id",
      "email",
      "display_name",
      "actor_id",
      "reason",
      "history",
    ]) {
      expect(
        sessionRosterSchema.safeParse({ ...roster, entries: [{ ...entry, [key]: "secret" }] })
          .success,
      ).toBe(false);
      expect(
        membershipReconciliationReceiptSchema.safeParse({
          ...receipt,
          latest_event: { ...event, [key]: "secret" },
        }).success,
      ).toBe(false);
    }
    expect(
      membershipReconciliationReceiptSchema.safeParse({ ...receipt, http_committed: true }).success,
    ).toBe(false);
  });
  it("rejects missing fields at every nesting level", () => {
    for (const [schema, value] of [
      [leaderProgramSchema, program],
      [managedSessionSummarySchema, session],
      [sessionManagementContextSchema, context],
      [sessionRosterSchema, roster],
      [membershipReconciliationReceiptSchema, receipt],
    ] as const) {
      for (const key of Object.keys(value)) {
        const copy: Record<string, unknown> = { ...value };
        delete copy[key];
        expect(schema.safeParse(copy).success, key).toBe(false);
      }
    }
    for (const value of [entry, event, place, place.location]) {
      for (const key of Object.keys(value)) {
        const copy: Record<string, unknown> = { ...value };
        delete copy[key];
        const bad =
          value === entry
            ? { ...receipt, projection: copy }
            : value === event
              ? { ...receipt, latest_event: copy }
              : { ...session, place: value === place ? copy : { ...place, location: copy } };
        const schema =
          value === entry || value === event
            ? membershipReconciliationReceiptSchema
            : managedSessionSummarySchema;
        expect(schema.safeParse(bad).success, key).toBe(false);
      }
    }
  });
  it("keeps ambiguous reconciliation evidence without attributing an HTTP commit", () => {
    for (const variant of [
      receipt,
      { ...receipt, latest_event: { ...event, generation: 9 } },
      { ...receipt, latest_event: { ...event, actor_is_current: false } },
      { ...receipt, latest_event: { ...event, reason_matches: false } },
      { evaluated_at: at, projection: null, latest_event: null },
    ])
      expect(membershipReconciliationReceiptSchema.parse(variant)).toEqual(variant);
    expect(sessionRosterSchema.safeParse({ ...roster, entries: [entry, entry] }).success).toBe(
      false,
    );
    expect(
      sessionRosterSchema.safeParse({
        ...roster,
        entries: [{ ...entry, generation: Number.MAX_SAFE_INTEGER + 1 }],
      }).success,
    ).toBe(false);
  });
});

describe("server-only management adapters", () => {
  const calls = [
    {
      invoke: (c: SupabaseClient<Database>) => listActiveLeaderProgramsSafe(c),
      data: [program],
      name: "list_active_leader_programs_safe",
      args: undefined,
    },
    {
      invoke: (c: SupabaseClient<Database>) => listLeaderProgramsForSessionManagementSafe(c),
      data: [{ ...program, state: "active" }],
      name: "list_leader_programs_for_session_management_safe",
      args: undefined,
    },
    {
      invoke: (c: SupabaseClient<Database>) => listOfficialSessionsForManagementSafe(c, programId),
      data: [session],
      name: "list_official_sessions_for_management_safe",
      args: { p_program_id: programId },
    },
    {
      invoke: (c: SupabaseClient<Database>) => getOfficialSessionManagementContext(c, surveyId),
      data: context,
      name: "get_official_session_management_context",
      args: { p_survey_id: surveyId },
    },
    {
      invoke: (c: SupabaseClient<Database>) => getOfficialSessionRosterSafe(c, surveyId),
      data: roster,
      name: "get_official_session_roster_safe",
      args: { p_survey_id: surveyId },
    },
    {
      invoke: (c: SupabaseClient<Database>) => verifyParticipantCodeForSession(c, surveyId, code),
      data: false,
      name: "verify_participant_code_for_session",
      args: { p_survey_id: surveyId, p_participant_code: code },
    },
    {
      invoke: (c: SupabaseClient<Database>) =>
        getOfficialSessionMembershipReconciliationReceiptSafe(c, surveyId, code, " reason "),
      data: receipt,
      name: "get_official_session_membership_reconciliation_receipt_safe",
      args: { p_survey_id: surveyId, p_participant_code: code, p_expected_reason: " reason " },
    },
  ];
  it.each(calls)(
    "uses only $name and fails closed without logs or raw fallbacks",
    async ({ invoke, data, name, args }) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const ok = clientWith(data);
        expect(await invoke(ok.client)).toEqual(data);
        if (args === undefined) expect(ok.rpc).toHaveBeenCalledWith(name);
        else expect(ok.rpc).toHaveBeenCalledWith(name, args);
        for (const bad of [
          clientWith(null),
          clientWith({ secret: "excluded" }),
          clientWith(data, { message: "secret" }),
        ]) {
          expect(await invoke(bad.client)).toBeNull();
          expect(bad.from).not.toHaveBeenCalled();
        }
        const thrown = clientWith(null);
        thrown.rpc.mockRejectedValue(new Error("sensitive transport failure"));
        expect(await invoke(thrown.client)).toBeNull();
        expect(ok.from).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    },
  );
  it("validates UUID inputs before calling and rejects mismatched output targets", async () => {
    const a = clientWith(context);
    expect(await listOfficialSessionsForManagementSafe(a.client, "bad")).toBeNull();
    expect(await getOfficialSessionManagementContext(a.client, "bad")).toBeNull();
    expect(await getOfficialSessionRosterSafe(a.client, "bad")).toBeNull();
    expect(await verifyParticipantCodeForSession(a.client, surveyId, "bad")).toBeNull();
    expect(
      await getOfficialSessionMembershipReconciliationReceiptSafe(a.client, "bad", code, "reason"),
    ).toBeNull();
    expect(a.rpc).not.toHaveBeenCalled();
    expect(
      await getOfficialSessionManagementContext(clientWith(context).client, randomUUID()),
    ).toBeNull();
    expect(
      await listOfficialSessionsForManagementSafe(clientWith([session]).client, randomUUID()),
    ).toBeNull();
    expect(
      await getOfficialSessionMembershipReconciliationReceiptSafe(
        clientWith(receipt).client,
        surveyId,
        randomUUID(),
        "reason",
      ),
    ).toBeNull();
    expect(await listActiveLeaderProgramsSafe(clientWith([program, program]).client)).toBeNull();
    expect(
      await listOfficialSessionsForManagementSafe(clientWith([session, session]).client, programId),
    ).toBeNull();
  });
});
