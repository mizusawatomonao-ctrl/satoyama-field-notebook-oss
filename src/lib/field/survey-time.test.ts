import { describe, expect, it, vi } from "vitest";
import {
  canonicalSurveyTimeReason,
  surveyTimeInputSchema,
  surveyTimeProposal,
  surveyTimeError,
  sameSurveyTimeInput,
  SURVEY_TIME_REASONS,
  SURVEY_TIME_UNAVAILABLE,
  SURVEY_TIME_UNCERTAIN,
  type SurveyTimeInput,
  type SurveyTimeReview,
} from "./survey-time-contract";
import {
  surveyTimeReducer,
  pendingSurveyTimeKey,
  hasOtherPendingSurveyTime,
  parsePendingSurveyTime,
  type SurveyTimeState,
} from "./survey-time-state";
import { eligibleSurveyTimeOwner, hasSurveyTimeEvent } from "./survey-time";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import type { CurrentParticipant } from "@/lib/supabase/database.types";
vi.mock("server-only", () => ({}));

describe("detail success verification under current target RLS", () => {
  const surveyId = "11111111-1111-4111-8111-111111111111";
  const eventId = "22222222-2222-4222-8222-222222222222";
  const query = () => {
    const q = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn() };
    q.select.mockReturnValue(q);
    q.eq.mockReturnValue(q);
    const from = vi.fn().mockReturnValue(q);
    return { q, from, client: { from } as unknown as SupabaseClient<Database> };
  };
  it("binds both Survey and event and accepts only the returned matching event", async () => {
    const { q, from, client } = query();
    q.maybeSingle.mockResolvedValue({ data: { id: eventId }, error: null });
    expect(await hasSurveyTimeEvent(client, surveyId, eventId)).toBe(true);
    expect(from).toHaveBeenCalledWith("survey_time_change_events");
    expect(q.eq.mock.calls).toEqual([
      ["survey_id", surveyId],
      ["id", eventId],
    ]);
    for (const result of [
      { data: null, error: null },
      { data: { id: surveyId }, error: null },
      { data: { id: eventId }, error: { message: "unavailable" } },
    ]) {
      q.maybeSingle.mockResolvedValue(result);
      expect(await hasSurveyTimeEvent(client, surveyId, eventId)).toBe(false);
    }
    q.maybeSingle.mockRejectedValue(new Error("transport"));
    expect(await hasSurveyTimeEvent(client, surveyId, eventId)).toBe(false);
  });
  it.each([undefined, "1", "invalid", [eventId], [eventId, "1"]])(
    "rejects malformed or repeated parameters without reading history: %s",
    async (value) => {
      const { from, client } = query();
      expect(await hasSurveyTimeEvent(client, surveyId, value)).toBe(false);
      expect(from).not.toHaveBeenCalled();
    },
  );
});

const input: SurveyTimeInput = {
  surveyId: "11111111-1111-4111-8111-111111111111",
  requestId: "22222222-2222-4222-8222-222222222222",
  startedWall: "2026-10-08T23:00:12",
  endedWall: "2026-10-09T01:00:45",
  timeZone: "Asia/Tokyo",
  reason: "開始日時の記録間違い",
};
const current = {
  started_at: "2026-10-08T14:30:12.123456+00:00",
  ended_at: "2026-10-08T16:00:45.654321+00:00",
  time_zone: "Asia/Tokyo",
};
const review: SurveyTimeReview = {
  input,
  oldStartedAt: current.started_at,
  oldEndedAt: current.ended_at,
  startedAt: "2026-10-08T14:00:12.000Z",
  endedAt: current.ended_at,
  outsideCount: 1,
  confirmationRequired: true,
  token: "opaque",
};
const editing: SurveyTimeState = {
  status: "editing",
  requestId: input.requestId,
  confirmed: false,
};
const reviewed = () =>
  surveyTimeReducer(surveyTimeReducer(editing, { type: "review" }), { type: "reviewed", review });

describe("validation and precision", () => {
  it.each(SURVEY_TIME_REASONS.slice(0, -1))("stores readable preset %s", (choice) =>
    expect(canonicalSurveyTimeReason(choice, "ignored")).toEqual({ reason: choice }),
  );
  it("canonicalizes other and counts Unicode characters like PostgreSQL", () => {
    expect(canonicalSurveyTimeReason("その他", " \n 原記録 \t")).toEqual({
      reason: "その他: 原記録",
    });
    expect(canonicalSurveyTimeReason("その他", "😀".repeat(1995))).toHaveProperty("reason");
    expect(canonicalSurveyTimeReason("その他", "😀".repeat(1996))).toHaveProperty("error");
    expect(canonicalSurveyTimeReason("その他", "  \n")).toHaveProperty("error");
    expect(canonicalSurveyTimeReason("forged", "reason")).toHaveProperty("error");
  });
  it.each(["surveyId", "requestId", "timeZone", "startedWall", "endedWall", "reason"])(
    "rejects invalid %s",
    (key) => expect(surveyTimeInputSchema.safeParse({ ...input, [key]: "" }).success).toBe(false),
  );
  it("canonicalizes free reason on the server boundary", () =>
    expect(surveyTimeInputSchema.parse({ ...input, reason: " 原記録 \n" }).reason).toBe("原記録"));
  it("converts in the Survey timezone, permits midnight crossing, preserves untouched fractional end", () => {
    expect(surveyTimeProposal(input, current)).toEqual({
      startedAt: review.startedAt,
      endedAt: current.ended_at,
    });
    expect(
      surveyTimeProposal(
        { ...input, startedWall: "2026-10-08T23:30:12", endedWall: "2026-10-09T02:00:34" },
        current,
      ),
    ).toEqual({ startedAt: current.started_at, endedAt: "2026-10-08T17:00:34.000Z" });
  });
  it("rejects no-op, reversed interval, invalid seconds/date and timezone change", () => {
    for (const proposal of [
      { ...input, startedWall: "2026-10-08T23:30:12" },
      { ...input, startedWall: "2026-10-09T02:00:00" },
      { ...input, startedWall: "2026-10-08T23:30:60" },
      { ...input, endedWall: "2026-02-30T01:00:00" },
      { ...input, timeZone: "UTC" },
    ])
      expect(surveyTimeProposal(proposal, current)).toHaveProperty("error");
  });
  it("preserves :00 original fractions with browser minute serialization", () => {
    expect(
      surveyTimeProposal(
        { ...input, endedWall: "2026-10-09T01:00" },
        { ...current, ended_at: "2026-10-08T16:00:00.123456Z" },
      ),
    ).toHaveProperty("endedAt", "2026-10-08T16:00:00.123456Z");
  });
  it("rejects nonexistent DST wall time", () => {
    const dst = {
      started_at: "2026-03-08T06:00:00Z",
      ended_at: "2026-03-08T09:00:00Z",
      time_zone: "America/New_York",
    };
    expect(
      surveyTimeProposal(
        {
          ...input,
          timeZone: dst.time_zone,
          startedWall: "2026-03-08T02:30:00",
          endedWall: "2026-03-08T05:00:00",
        },
        dst,
      ),
    ).toHaveProperty("error");
  });
  it.each(["2026-11-01T05:30:12.123456Z", "2026-11-01T06:30:12.654321Z"])(
    "preserves untouched New York fold instant and fractions: %s",
    (started_at) => {
      const fold = { started_at, ended_at: "2026-11-01T08:00:00Z", time_zone: "America/New_York" };
      expect(
        surveyTimeProposal(
          {
            ...input,
            timeZone: fold.time_zone,
            startedWall: "2026-11-01T01:30:12",
            endedWall: "2026-11-01T04:00:00",
          },
          fold,
        ),
      ).toHaveProperty("startedAt", fold.started_at);
    },
  );
  it.each(["start", "end"])("rejects an edited New York fold %s before review", (field) => {
    const fold = {
      started_at: "2026-11-01T04:30:00Z",
      ended_at: "2026-11-01T08:00:00Z",
      time_zone: "America/New_York",
    };
    expect(
      surveyTimeProposal(
        {
          ...input,
          timeZone: fold.time_zone,
          startedWall: field === "start" ? "2026-11-01T01:30" : "2026-11-01T00:30",
          endedWall: field === "end" ? "2026-11-01T01:30:00" : "2026-11-01T03:00:00",
        },
        fold,
      ),
    ).toHaveProperty("error", expect.stringContaining("複数の日時"));
  });
  it("rejects an edit within the original fold minute instead of preserving its offset", () => {
    expect(
      surveyTimeProposal(
        {
          ...input,
          timeZone: "America/New_York",
          startedWall: "2026-11-01T01:30:13",
          endedWall: "2026-11-01T03:00:00",
        },
        {
          started_at: "2026-11-01T06:30:12.123456Z",
          ended_at: "2026-11-01T08:00:00Z",
          time_zone: "America/New_York",
        },
      ),
    ).toHaveProperty("error", expect.stringContaining("複数の日時"));
  });
  it("rejects the Lord Howe half-hour fold and gap", () => {
    for (const [wall, started_at, ended_at] of [
      ["2026-04-05T01:45:00", "2026-04-04T13:30:00Z", "2026-04-04T17:30:00Z"],
      ["2026-10-04T02:15:00", "2026-10-03T14:30:00Z", "2026-10-03T17:00:00Z"],
    ]) {
      const result = surveyTimeProposal(
        {
          ...input,
          timeZone: "Australia/Lord_Howe",
          startedWall: wall,
          endedWall: wall.slice(0, 10) + "T04:00:00",
        },
        { started_at, ended_at, time_zone: "Australia/Lord_Howe" },
      );
      expect(result).toHaveProperty("error");
      if (wall.includes("04-05"))
        expect(result).toHaveProperty("error", expect.stringContaining("複数の日時"));
    }
  });
  it.each(["2026-04-04T14:45:00.123456Z", "2026-04-04T15:15:00.654321Z"])(
    "preserves either untouched Lord Howe fold offset: %s",
    (started_at) => {
      expect(
        surveyTimeProposal(
          {
            ...input,
            timeZone: "Australia/Lord_Howe",
            startedWall: "2026-04-05T01:45",
            endedWall: "2026-04-05T05:00",
          },
          { started_at, ended_at: "2026-04-04T17:30:00Z", time_zone: "Australia/Lord_Howe" },
        ),
      ).toHaveProperty("startedAt", started_at);
    },
  );
});

describe("review, UUID and recovery lifecycle", () => {
  it("never submits before review or before required confirmation", () => {
    expect(surveyTimeReducer(editing, { type: "submit", input })).toEqual(editing);
    expect(surveyTimeReducer(reviewed(), { type: "submit", input }).status).toBe("reviewed");
    const confirmed = surveyTimeReducer(reviewed(), { type: "confirm", confirmed: true });
    const submitting = surveyTimeReducer(confirmed, { type: "submit", input });
    expect(submitting.status).toBe("submitting");
    expect(surveyTimeReducer(submitting, { type: "submit", input })).toEqual(submitting);
    expect(surveyTimeReducer(submitting, { type: "edit", requestId: "new" })).toEqual(submitting);
  });
  it("zero count requires no checkbox", () => {
    const zero = surveyTimeReducer(
      { ...editing, status: "reviewing" },
      { type: "reviewed", review: { ...review, outsideCount: 0, confirmationRequired: false } },
    );
    expect(surveyTimeReducer(zero, { type: "submit", input }).status).toBe("submitting");
  });
  it("edits and back discard receipt/confirmation and rotate UUID, including change-back", () => {
    const changed = surveyTimeReducer(
      { ...reviewed(), confirmed: true },
      { type: "edit", requestId: "new" },
    );
    expect(changed).toEqual({ status: "editing", requestId: "new", confirmed: false });
    expect(surveyTimeReducer(changed, { type: "edit", requestId: "change-back" }).requestId).toBe(
      "change-back",
    );
  });
  it.each(["surveyId", "requestId", "reason", "startedWall", "endedWall", "timeZone"] as const)(
    "rejects mismatched final %s",
    (key) => {
      const confirmed = { ...reviewed(), confirmed: true };
      expect(sameSurveyTimeInput(input, { ...input, [key]: "changed" })).toBe(false);
      expect(
        surveyTimeReducer(confirmed, { type: "submit", input: { ...input, [key]: "changed" } })
          .status,
      ).toBe("reviewed");
    },
  );
  it("uncertainty and reload retain exact proposal, UUID, reason, token and checkbox; forbid new UUID", () => {
    const restored = surveyTimeReducer(editing, { type: "restore", review, confirmed: true });
    expect(restored.status).toBe("uncertain");
    expect(surveyTimeReducer(restored, { type: "edit", requestId: "new" })).toEqual(restored);
    expect(surveyTimeReducer(restored, { type: "submit", input })).toMatchObject({
      status: "submitting",
      requestId: input.requestId,
      review,
      confirmed: true,
    });
    expect(
      parsePendingSurveyTime(JSON.stringify({ review, confirmed: true }), input.surveyId),
    ).toEqual({ review, confirmed: true });
    expect(
      parsePendingSurveyTime(JSON.stringify({ review, confirmed: false }), input.surveyId),
    ).toBeNull();
    expect(parsePendingSurveyTime("broken", input.surveyId)).toBeNull();
    expect(parsePendingSurveyTime(JSON.stringify({ review, confirmed: true }), "other")).toBeNull();
    expect(pendingSurveyTimeKey(input.surveyId, "session-a")).not.toBe(
      pendingSurveyTimeKey(input.surveyId, "session-b"),
    );
    const oldKey = pendingSurveyTimeKey(input.surveyId, "old-session");
    const newKey = pendingSurveyTimeKey(input.surveyId, "new-session");
    expect(hasOtherPendingSurveyTime([oldKey], input.surveyId, newKey)).toBe(true);
    expect(hasOtherPendingSurveyTime([oldKey], input.surveyId, oldKey)).toBe(false);
    expect(hasOtherPendingSurveyTime([oldKey], "another-survey", newKey)).toBe(false);
  });
  it("stale review requires another review with same logical request; success clears receipt", () => {
    const stale = surveyTimeReducer(reviewed(), {
      type: "failure",
      failure: { status: "editing", error: "review again" },
    });
    expect(stale).toMatchObject({
      requestId: input.requestId,
      confirmed: false,
      review: undefined,
    });
    expect(surveyTimeReducer(stale, { type: "submit", input }).status).toBe("editing");
    expect(surveyTimeReducer(reviewed(), { type: "success" })).toMatchObject({
      status: "succeeded",
      review: undefined,
    });
  });
});

describe("bounded error mapping and authority", () => {
  it.each([
    ["survey_time_invalid_interval", "22023", "editing"],
    ["survey_time_reason_required", "22023", "editing"],
    ["survey_time_invalid_request", "22023", "unavailable"],
    ["survey_time_re_review_required", "23514", "editing"],
    ["survey_time_confirmation_required", "23514", "reviewed"],
    ["survey_time_request_conflict", "23505", "unavailable"],
    ["survey_time_ended_active_required", "23514", "unavailable"],
    ["survey_time_v1_required", "42501", "unavailable"],
    ["survey_time_unavailable", "42501", "unavailable"],
    ["survey_time_read_committed_required", "25001", "unavailable"],
    ["survey_time_fields_immutable", "42501", "unavailable"],
    ["survey_time_correction_rpc_required", "42501", "unavailable"],
    ["survey_time_reopen_forbidden", "42501", "unavailable"],
  ])("maps %s only with its SQLSTATE", (message, code, status) => {
    expect(surveyTimeError({ message, code }, true).status).toBe(status);
    expect(surveyTimeError({ message, code: "private" }, true)).toEqual({
      status: "uncertain",
      error: SURVEY_TIME_UNCERTAIN,
    });
  });
  it("does not leak unknown details or classify permission errors as transport", () => {
    expect(surveyTimeError({ code: "42501", message: "private receipt" }, true).error).toBe(
      SURVEY_TIME_UNAVAILABLE,
    );
    expect(surveyTimeError({ code: "XX000", message: "private row receipt" }, true).error).toBe(
      SURVEY_TIME_UNCERTAIN,
    );
    expect(surveyTimeError(null, false).status).toBe("editing");
  });
  it("requires current permanent account owner and v1", () => {
    const actor = { auth_kind: "permanent", current_kind: "account" } as CurrentParticipant;
    expect(eligibleSurveyTimeOwner("owner", actor, { owner_id: "owner", authz_version: 1 })).toBe(
      true,
    );
    expect(eligibleSurveyTimeOwner("other", actor, { owner_id: "owner", authz_version: 1 })).toBe(
      false,
    );
    expect(eligibleSurveyTimeOwner("owner", actor, { owner_id: "owner", authz_version: 2 })).toBe(
      false,
    );
    expect(
      eligibleSurveyTimeOwner(
        "owner",
        { ...actor, auth_kind: "anonymous" },
        { owner_id: "owner", authz_version: 1 },
      ),
    ).toBe(false);
    expect(eligibleSurveyTimeOwner("owner", null, { owner_id: "owner", authz_version: 1 })).toBe(
      false,
    );
  });
});
