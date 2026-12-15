import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../supabase/database.types";
import {
  sessionLifecycleProvenanceSchema,
  surveyCorrectionHistorySchema,
} from "./safe-history-lifecycle-contract";
import {
  getObservationSurveyCorrectionHistorySafe,
  getSessionLifecycleProvenanceSafe,
  getSessionSurveyCorrectionHistorySafe,
} from "./safe-history-lifecycle";

vi.mock("server-only", () => ({}));
const survey = randomUUID(),
  observation = randomUUID();
const at = "2026-09-01T02:00:00Z",
  closed = "2026-09-02T00:00:00Z";
const history = [{ observation_id: observation, kind: "survey_reassigned", changed_at: at }];
const native = {
  survey_id: survey,
  lifecycle_origin: "native_v2",
  recorded_end_at: null,
  actual_field_finish: null,
  authorization_closed_at: null,
};
const imported = {
  survey_id: survey,
  lifecycle_origin: "imported_legacy",
  recorded_end_at: at,
  actual_field_finish: { mode: "unknown", at: null },
  authorization_closed_at: closed,
};
function fixture(data: unknown, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  const from = vi.fn(() => {
    throw new Error("raw fallback forbidden");
  });
  return { client: { rpc, from } as unknown as SupabaseClient<Database>, rpc, from };
}

describe("M2 strict contracts", () => {
  it("accepts only minimal correction entries and rejects any malformed entry in the array", () => {
    expect(surveyCorrectionHistorySchema.parse(history)).toEqual(history);
    expect(surveyCorrectionHistorySchema.parse([])).toEqual([]);
    for (const key of [
      "id",
      "old_survey_id",
      "new_survey_id",
      "site_id",
      "program_id",
      "owner_id",
      "changed_by",
      "reason",
      "request_id",
      "actor",
    ]) {
      expect(
        surveyCorrectionHistorySchema.safeParse([history[0], { ...history[0], [key]: "private" }])
          .success,
      ).toBe(false);
    }
    for (const patch of [{ kind: "other" }, { changed_at: "infinity" }, { observation_id: "bad" }])
      expect(surveyCorrectionHistorySchema.safeParse([{ ...history[0], ...patch }]).success).toBe(
        false,
      );
  });
  it("keeps imported recorded end independent from closure and accepts native archive unknown", () => {
    expect(sessionLifecycleProvenanceSchema.parse(imported)).toEqual(imported);
    expect(sessionLifecycleProvenanceSchema.parse(native)).toEqual(native);
    expect(
      sessionLifecycleProvenanceSchema.safeParse({
        ...native,
        actual_field_finish: { mode: "unknown", at: null },
      }).success,
    ).toBe(true);
  });
  it("rejects impossible lifecycle shapes and private provenance at every depth", () => {
    for (const key of [
      "readiness_id",
      "operation_id",
      "correlation_id",
      "program_id",
      "manifest_digest_sha256",
      "actor_participant_id",
      "recorded_creator_participant_id",
      "creator_membership_generation",
      "owner_id",
    ])
      expect(
        sessionLifecycleProvenanceSchema.safeParse({ ...imported, [key]: "private" }).success,
      ).toBe(false);
    for (const bad of [
      { ...imported, authorization_closed_at: null },
      { ...imported, actual_field_finish: null },
      { ...imported, actual_field_finish: { mode: "unknown", at: at } },
      { ...imported, actual_field_finish: { mode: "known", at: null } },
      { ...imported, actual_field_finish: { mode: "known", at: closed, reason: "private" } },
      { ...imported, authorization_closed_at: "2026-09-01T00:00:00Z" },
      { ...native, recorded_end_at: at },
      { ...native, recorded_end_at: at, authorization_closed_at: at },
      { ...native, actual_field_finish: { mode: "known", at: at } },
      { ...imported, actual_field_finish: { mode: "known", at: "2026-09-03T00:00:00Z" } },
    ])
      expect(sessionLifecycleProvenanceSchema.safeParse(bad).success).toBe(false);
  });
});

describe("M2 server-only adapters", () => {
  it("uses only typed safe RPCs and binds detail/lifecycle IDs", async () => {
    const f = fixture(history);
    expect(await getSessionSurveyCorrectionHistorySafe(f.client, survey)).toEqual(history);
    expect(f.rpc).toHaveBeenLastCalledWith("get_session_survey_correction_history_safe", {
      p_survey_id: survey,
    });
    expect(await getObservationSurveyCorrectionHistorySafe(f.client, observation)).toEqual(history);
    expect(f.rpc).toHaveBeenLastCalledWith("get_observation_survey_correction_history_safe", {
      p_observation_id: observation,
    });
    expect(await getObservationSurveyCorrectionHistorySafe(f.client, randomUUID())).toBeNull();
    const lifecycle = fixture(imported);
    expect(await getSessionLifecycleProvenanceSafe(lifecycle.client, survey)).toEqual(imported);
    expect(lifecycle.rpc).toHaveBeenLastCalledWith("get_session_lifecycle_provenance_safe", {
      p_survey_id: survey,
    });
    expect(await getSessionLifecycleProvenanceSafe(lifecycle.client, randomUUID())).toBeNull();
    expect(f.from).not.toHaveBeenCalled();
    expect(lifecycle.from).not.toHaveBeenCalled();
  });
  it("fails closed on invalid UUIDs, RPC errors, extra keys and partial malformed arrays", async () => {
    for (const adapter of [
      getSessionSurveyCorrectionHistorySafe,
      getObservationSurveyCorrectionHistorySafe,
      getSessionLifecycleProvenanceSafe,
    ]) {
      const f = fixture(null);
      expect(await adapter(f.client, "invalid")).toBeNull();
      expect(f.rpc).not.toHaveBeenCalled();
      for (const data of [
        null,
        {},
        [history[0], { ...history[0], reason: "private" }],
        { ...imported, readiness_id: randomUUID() },
      ]) {
        const bad = fixture(data);
        expect(await adapter(bad.client, survey)).toBeNull();
        expect(bad.from).not.toHaveBeenCalled();
      }
    }
    for (const [adapter, data, id] of [
      [getSessionSurveyCorrectionHistorySafe, history, survey],
      [getObservationSurveyCorrectionHistorySafe, history, observation],
      [getSessionLifecycleProvenanceSafe, imported, survey],
    ] as const)
      expect(await adapter(fixture(data, { message: "denied" }).client, id)).toBeNull();
  });
});
