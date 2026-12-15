import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../supabase/database.types";
import {
  observationViewerSchema,
  sessionViewerSchema,
  viewerSessionSchema,
} from "./session-viewer-contract";
import { getObservationViewerSafe, getSessionViewerSafe } from "./session-viewer";

vi.mock("server-only", () => ({}));

const surveyId = randomUUID();
const observationId = randomUUID();
const at = "2026-09-28T10:00:00+09:00";
const place = {
  field_name: "Reviewed Field",
  location: { name: "Area", code: "A", location_type: "area", archived: false },
};
const session = {
  survey_id: surveyId,
  started_at: at,
  ended_at: null,
  field_end: null,
  time_zone: "Asia/Tokyo",
  weather: null,
  air_temperature_c: null,
  state: "open",
  place,
};
const observation = {
  observation_id: observationId,
  survey_id: surveyId,
  observed_at: at,
  observed_at_source: "manual",
  current_scientific_name: "Species sp.",
  current_vernacular_name: null,
  taxonomic_group: "plant",
  presence: "present",
  count_value: null,
  count_basis: "not_counted",
  abundance_text: null,
  participant_entered_identification_status: "confirmed",
  place,
};
const placeEvent = {
  target_kind: "observation",
  observation_id: observationId,
  changed_at: at,
  old_place: { field_name: "位置非公開", location: null },
  new_place: place,
};
const timeEvent = {
  observation_id: observationId,
  old_observed_at: at,
  new_observed_at: at,
  old_source: "unknown",
  new_source: "manual",
  changed_at: at,
};
const payload = {
  session,
  observations: [observation],
  place_history: [placeEvent],
  time_history: [timeEvent],
};
const detail = { session, observation, place_history: [placeEvent], time_history: [timeEvent] };
function clientWith(data: unknown, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  const from = vi.fn(() => {
    throw new Error("raw table fallback forbidden");
  });
  return { client: { rpc, from } as unknown as SupabaseClient<Database>, rpc, from };
}

describe("viewer-safe fixed allowlist", () => {
  it("accepts the same Observation serializer in list and detail, with participant provenance", () => {
    expect(sessionViewerSchema.parse(payload).observations[0]).toEqual(
      observationViewerSchema.parse(detail).observation,
    );
    expect(
      sessionViewerSchema.parse(payload).observations[0].participant_entered_identification_status,
    ).toBe("confirmed");
  });
  it.each([
    "owner_id",
    "observer_id",
    "site_id",
    "location_id",
    "program_id",
    "creator_participant_id",
    "client_sync_id",
    "notes",
    "created_at",
    "updated_at",
    "media_count",
    "media_available",
  ])("rejects excluded Session field %s", (key) => {
    expect(
      sessionViewerSchema.safeParse({ ...payload, session: { ...session, [key]: "excluded" } })
        .success,
    ).toBe(false);
  });
  it.each([
    "owner_id",
    "observer_id",
    "location_id",
    "creator_participant_id",
    "client_sync_id",
    "notes",
    "observation_visibility",
    "location_visibility",
    "archived_at",
    "created_at",
    "updated_at",
    "identification_status",
    "media",
    "has_media",
    "media_count",
    "pending_media",
    "private_evidence",
  ])("rejects excluded Observation field %s", (key) => {
    const bad = { ...observation, [key]: "excluded" };
    expect(sessionViewerSchema.safeParse({ ...payload, observations: [bad] }).success).toBe(false);
    expect(observationViewerSchema.safeParse({ ...detail, observation: bad }).success).toBe(false);
  });
  it("rejects nested IDs, geometry, history actors/reasons, and top-level extras", () => {
    for (const key of [
      "id",
      "site_id",
      "parent_location_id",
      "selectable",
      "reference_latitude",
      "geometry_note",
    ]) {
      expect(
        sessionViewerSchema.safeParse({
          ...payload,
          session: {
            ...session,
            place: { ...place, location: { ...place.location, [key]: "excluded" } },
          },
        }).success,
      ).toBe(false);
    }
    for (const key of [
      "id",
      "survey_id",
      "old_site_id",
      "new_location_id",
      "owner_id",
      "changed_by",
      "reason",
    ]) {
      expect(
        sessionViewerSchema.safeParse({
          ...payload,
          place_history: [{ ...placeEvent, [key]: "excluded" }],
        }).success,
      ).toBe(false);
      expect(
        observationViewerSchema.safeParse({
          ...detail,
          time_history: [{ ...timeEvent, [key]: "excluded" }],
        }).success,
      ).toBe(false);
    }
    expect(sessionViewerSchema.safeParse({ ...payload, media_count: 0 }).success).toBe(false);
    expect(
      viewerSessionSchema.safeParse({ ...session, place: { ...place, field_id: randomUUID() } })
        .success,
    ).toBe(false);
  });
  it("rejects every missing field rather than supplying a default", () => {
    for (const object of [session, observation, place, place.location, placeEvent, timeEvent]) {
      for (const key of Object.keys(object)) {
        const copy: Record<string, unknown> = { ...object };
        delete copy[key];
        const bad =
          object === session
            ? { ...payload, session: copy }
            : object === observation
              ? { ...payload, observations: [copy] }
              : object === place
                ? { ...payload, session: { ...session, place: copy } }
                : object === place.location
                  ? { ...payload, session: { ...session, place: { ...place, location: copy } } }
                  : object === placeEvent
                    ? { ...payload, place_history: [copy] }
                    : { ...payload, time_history: [copy] };
        expect(sessionViewerSchema.safeParse(bad).success, key).toBe(false);
      }
    }
  });
  it("rejects malformed types, timestamps, enums, counts and cross-Session/history references", () => {
    for (const bad of [
      null,
      {},
      { ...payload, observations: null },
      { ...payload, session: { ...session, survey_id: "bad" } },
      { ...payload, session: { ...session, started_at: "2026-09-28" } },
      { ...payload, session: { ...session, time_zone: "not/a/zone" } },
      { ...payload, session: { ...session, air_temperature_c: "20" } },
      { ...payload, observations: [{ ...observation, count_value: -1 }] },
      { ...payload, observations: [{ ...observation, count_basis: "exact" }] },
      { ...payload, observations: [{ ...observation, presence: "accepted" }] },
      { ...payload, observations: [{ ...observation, survey_id: randomUUID() }] },
      { ...payload, observations: [observation, observation] },
      { ...payload, time_history: [{ ...timeEvent, observation_id: randomUUID() }] },
      { ...payload, place_history: [{ ...placeEvent, target_kind: "survey" }] },
    ]) {
      expect(sessionViewerSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      observationViewerSchema.safeParse({
        ...detail,
        place_history: [{ ...placeEvent, observation_id: randomUUID() }],
      }).success,
    ).toBe(false);
  });
  it("distinguishes open, unknown ended, known field finish and retained archive without inventing time", () => {
    expect(viewerSessionSchema.safeParse(session).success).toBe(true);
    const ended = {
      ...session,
      state: "ended",
      ended_at: at,
      field_end: { mode: "unknown", at: null },
    };
    expect(viewerSessionSchema.safeParse(ended).success).toBe(true);
    expect(viewerSessionSchema.safeParse({ ...ended, state: "archived" }).success).toBe(true);
    expect(viewerSessionSchema.safeParse({ ...ended, field_end: null }).success).toBe(false);
    expect(
      viewerSessionSchema.safeParse({ ...session, field_end: { mode: "unknown", at: null } })
        .success,
    ).toBe(false);
    expect(
      viewerSessionSchema.safeParse({ ...ended, field_end: { mode: "known", at } }).success,
    ).toBe(true);
    expect(
      viewerSessionSchema.safeParse({ ...ended, field_end: { mode: "unknown", at } }).success,
    ).toBe(false);
    expect(
      viewerSessionSchema.safeParse({
        ...ended,
        field_end: { mode: "known", at: "2020-01-01T00:00:00Z" },
      }).success,
    ).toBe(false);
  });
});

describe("server-only viewer-safe adapters", () => {
  it("calls only the exact authenticated RPC and parses its entire fixed shape", async () => {
    const a = clientWith(payload);
    expect(await getSessionViewerSafe(a.client, surveyId)).toEqual(payload);
    expect(a.rpc).toHaveBeenCalledWith("get_session_viewer_safe", { p_survey_id: surveyId });
    expect(a.from).not.toHaveBeenCalled();
    const b = clientWith(detail);
    expect(await getObservationViewerSafe(b.client, observationId)).toEqual(detail);
    expect(b.rpc).toHaveBeenCalledWith("get_observation_viewer_safe", {
      p_observation_id: observationId,
    });
    expect(b.from).not.toHaveBeenCalled();
  });
  it("fails closed for errors, malformed payloads and mismatched target IDs without logging", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const [data, error] of [
        [payload, { message: "PRIVATE-SENTINEL" }],
        [{ ...payload, notes: "secret" }, null],
        [{ ...payload, session: { ...session, survey_id: randomUUID() }, observations: [] }, null],
        [null, null],
      ] as const) {
        const a = clientWith(data, error);
        expect(await getSessionViewerSafe(a.client, surveyId)).toBeNull();
        expect(a.from).not.toHaveBeenCalled();
      }
      const b = clientWith({
        ...detail,
        observation: { ...observation, observation_id: randomUUID() },
        place_history: [],
        time_history: [],
      });
      expect(await getObservationViewerSafe(b.client, observationId)).toBeNull();
      expect(
        await getObservationViewerSafe(
          clientWith(detail, { message: "private" }).client,
          observationId,
        ),
      ).toBeNull();
      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });
  it("rejects malformed lookup IDs before making a request", async () => {
    const a = clientWith(payload);
    expect(await getSessionViewerSafe(a.client, "bad")).toBeNull();
    expect(await getObservationViewerSafe(a.client, "bad")).toBeNull();
    expect(a.rpc).not.toHaveBeenCalled();
  });
});
