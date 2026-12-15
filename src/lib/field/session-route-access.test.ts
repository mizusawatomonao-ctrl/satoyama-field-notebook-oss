import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/lib/supabase/database.types";
import type { ObservationViewer, SessionViewer } from "./session-viewer-contract";
import { getObservationViewerSafe, getSessionViewerSafe } from "./session-viewer";
import { getSessionPlaceSummary } from "./session-place";
import {
  getObservationRoute,
  getSessionRoute,
  listHomeSessions,
  listSessionRouteMemberships,
} from "./session-route-access";

vi.mock("server-only", () => ({}));
vi.mock("./session-viewer", () => ({
  getSessionViewerSafe: vi.fn(),
  getObservationViewerSafe: vi.fn(),
}));
vi.mock("./session-place", () => ({ getSessionPlaceSummary: vi.fn() }));

const surveyId = randomUUID(),
  otherId = randomUUID(),
  observationId = randomUUID();
const at = "2026-09-29T01:00:00Z";
const session: SessionViewer = {
  session: {
    survey_id: surveyId,
    started_at: at,
    ended_at: null,
    field_end: null,
    time_zone: "Asia/Tokyo",
    state: "open",
    weather: null,
    air_temperature_c: null,
    place: { field_name: "Safe Field", location: null },
  },
  observations: [],
  place_history: [],
  time_history: [],
};
const detail: ObservationViewer = {
  session: session.session,
  observation: {
    observation_id: observationId,
    survey_id: surveyId,
    observed_at: at,
    observed_at_source: "manual",
    current_scientific_name: null,
    current_vernacular_name: null,
    taxonomic_group: null,
    presence: "present",
    count_value: null,
    count_basis: "not_counted",
    abundance_text: null,
    participant_entered_identification_status: "confirmed",
    place: session.session.place,
  },
  place_history: [],
  time_history: [],
};
const member = (role: "viewer" | "contributor" = "viewer") => ({
  survey_id: surveyId,
  role,
  status: "active",
});
type Query = { table: string; selection?: string; filters: [string, string, unknown][] };
type Result = { data: unknown; error: unknown };
function clientWith(
  rows: unknown,
  resolve: (query: Query) => unknown = () => null,
  membershipError: unknown = null,
) {
  const queries: Query[] = [];
  const from = vi.fn((table: string) => {
    const query: Query = { table, filters: [] };
    queries.push(query);
    const finish = (): Result => ({
      data: table === "session_memberships" ? rows : resolve(query),
      error: table === "session_memberships" ? membershipError : null,
    });
    const chain = {
      select: (selection: string) => {
        query.selection = selection;
        return chain;
      },
      eq: (key: string, value: unknown) => {
        query.filters.push(["eq", key, value]);
        return chain;
      },
      in: (key: string, value: unknown) => {
        query.filters.push(["in", key, value]);
        return chain;
      },
      is: (key: string, value: unknown) => {
        query.filters.push(["is", key, value]);
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => finish(),
      then: (callback: (result: Result) => unknown) => Promise.resolve(finish()).then(callback),
    };
    return chain;
  });
  return { client: { from } as unknown as SupabaseClient<Database>, queries };
}
beforeEach(() => {
  vi.mocked(getSessionViewerSafe).mockReset().mockResolvedValue(null);
  vi.mocked(getObservationViewerSafe).mockReset().mockResolvedValue(null);
  vi.mocked(getSessionPlaceSummary).mockReset().mockResolvedValue(null);
});

describe("minimal self-membership routing hints", () => {
  it("selects only the three reviewed fields", async () => {
    const { client, queries } = clientWith([member()]);
    expect(await listSessionRouteMemberships(client)).toEqual([member()]);
    expect(queries).toEqual([
      { table: "session_memberships", selection: "survey_id, role, status", filters: [] },
    ]);
  });
  it.each(
    [
      null,
      {},
      [{ ...member(), participant_id: randomUUID() }],
      [{ ...member(), role: "manager" }],
      [{ ...member(), status: "unknown" }],
      [{ ...member(), survey_id: "bad" }],
      [member(), member("contributor")],
      [{ survey_id: surveyId, role: "contributor" }],
    ].map((rows) => ({ rows })),
  )("rejects the entire malformed projection: %j", async ({ rows }) => {
    expect(await listSessionRouteMemberships(clientWith(rows).client)).toEqual([]);
  });
  it("rejects query errors even with a usable projection without logging", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(
        await listSessionRouteMemberships(
          clientWith([member("contributor")], undefined, { message: "private" }).client,
        ),
      ).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Session route separation", () => {
  it("renders a viewer exclusively from the safe payload", async () => {
    vi.mocked(getSessionViewerSafe).mockResolvedValue(session);
    const { client, queries } = clientWith([member()]);
    expect(await getSessionRoute(client, surveyId)).toEqual({ kind: "viewer", payload: session });
    expect(queries.map((q) => q.table)).toEqual(["session_memberships"]);
  });
  it.each([
    { rows: [member()] },
    { rows: [{ ...member("contributor"), status: "revoked" }] },
    { rows: [member(), member("contributor")] },
    { rows: [] },
  ])("safe failure cannot issue a raw v2 lookup with routing %j", async ({ rows }) => {
    const { client, queries } = clientWith(rows);
    expect(await getSessionRoute(client, surveyId)).toBeNull();
    const raw = queries.filter((q) => q.table === "surveys");
    expect(raw).toHaveLength(1);
    expect(raw[0].filters).toContainEqual(["eq", "authz_version", 1]);
  });
  it("preserves a RLS-readable exact contributor Session", async () => {
    const survey = { id: surveyId, authz_version: 2 };
    const { client, queries } = clientWith([member("contributor")], () => survey);
    expect(await getSessionRoute(client, surveyId)).toEqual({ kind: "direct", survey });
    expect(queries[1].filters).toEqual([
      ["eq", "authz_version", 2],
      ["eq", "id", surveyId],
    ]);
  });
  it("keeps a usable safe result read-only when the direct contributor row becomes unavailable", async () => {
    vi.mocked(getSessionViewerSafe).mockResolvedValue(session);
    expect(await getSessionRoute(clientWith([member("contributor")]).client, surveyId)).toEqual({
      kind: "viewer",
      payload: session,
    });
  });
});

describe("Observation route separation", () => {
  it("uses only the RPC and membership discovery for an authorized viewer", async () => {
    vi.mocked(getObservationViewerSafe).mockResolvedValue(detail);
    const { client, queries } = clientWith([member()]);
    expect(await getObservationRoute(client, observationId)).toEqual({
      kind: "viewer",
      payload: detail,
    });
    expect(queries.map((q) => q.table)).toEqual(["session_memberships"]);
  });
  it("keeps ambiguous/malformed routing safe and read-only", async () => {
    vi.mocked(getObservationViewerSafe).mockResolvedValue(detail);
    const { client, queries } = clientWith([member(), member("contributor")]);
    expect((await getObservationRoute(client, observationId))?.kind).toBe("viewer");
    expect(queries).toHaveLength(1);
  });
  it("failed RPC can only try an explicitly v1-constrained minimal FK proof", async () => {
    const { client, queries } = clientWith([member()]);
    expect(await getObservationRoute(client, observationId)).toBeNull();
    expect(queries[1]).toEqual({
      table: "observations",
      selection: "id, survey_id, surveys!inner(authz_version)",
      filters: [
        ["eq", "id", observationId],
        ["eq", "surveys.authz_version", 1],
      ],
    });
    expect(queries.some((q) => q.selection === "*")).toBe(false);
  });
  it("rejects a non-v1 or mismatched legacy proof before reading raw rows", async () => {
    for (const proof of [
      { id: observationId, survey_id: surveyId, surveys: { authz_version: 2 } },
      { id: otherId, survey_id: surveyId, surveys: { authz_version: 1 } },
    ]) {
      const { client, queries } = clientWith([], () => proof);
      expect(await getObservationRoute(client, observationId)).toBeNull();
      expect(queries.some((q) => q.selection === "*")).toBe(false);
    }
  });
  it.each([1, 2] as const)(
    "preserves version %s direct behavior after a valid proof",
    async (version) => {
      const survey = { id: surveyId, authz_version: version };
      const observation = { id: observationId, survey_id: surveyId };
      const { client, queries } = clientWith(
        version === 2 ? [member("contributor")] : [],
        (query) => {
          if (query.table === "surveys") return survey;
          if (query.selection === "*") return observation;
          return { ...observation, ...(version === 1 ? { surveys: { authz_version: 1 } } : {}) };
        },
      );
      expect(await getObservationRoute(client, observationId)).toEqual({
        kind: "direct",
        survey,
        observation,
      });
      const surveyQuery = queries.find((q) => q.table === "surveys")!;
      expect(surveyQuery.filters).toContainEqual(["eq", "authz_version", version]);
      const raw = queries.find((q) => q.selection === "*")!;
      expect(raw.filters).toContainEqual(["eq", "survey_id", surveyId]);
      if (version === 2) expect(queries[1].filters).toContainEqual(["in", "survey_id", [surveyId]]);
    },
  );
  it("another contributor Session cannot become an Observation fallback", async () => {
    const { client, queries } = clientWith([member("contributor")], () => ({
      id: observationId,
      survey_id: otherId,
    }));
    expect(await getObservationRoute(client, observationId)).toBeNull();
    expect(queries.some((q) => q.selection === "*")).toBe(false);
  });
  it("invalid route IDs never issue queries", async () => {
    const { client, queries } = clientWith([]);
    expect(await getObservationRoute(client, "bad")).toBeNull();
    expect(await getSessionRoute(client, "bad")).toBeNull();
    expect(queries).toHaveLength(0);
  });
});

describe("Home discovery", () => {
  it.each(["ended", "archived"] as const)(
    "keeps an authorized %s viewer Session visible without raw v2 reads",
    async (state) => {
      vi.mocked(getSessionViewerSafe).mockResolvedValue({
        ...session,
        session: {
          ...session.session,
          state,
          ended_at: at,
          field_end: { mode: "unknown", at: null },
        },
      });
      const { client, queries } = clientWith([member()], () => []);
      expect(await listHomeSessions(client, new Map())).toEqual([
        {
          survey_id: surveyId,
          field_name: "Safe Field",
          started_at: at,
          time_zone: "Asia/Tokyo",
          state,
        },
      ]);
      expect(queries.filter((q) => q.table === "surveys")).toHaveLength(1);
      expect(queries[1].filters).toContainEqual(["eq", "authz_version", 1]);
      expect(getSessionPlaceSummary).not.toHaveBeenCalled();
    },
  );
  it("does not display failed viewer lookups or revoked hints", async () => {
    const { client } = clientWith(
      [member(), { survey_id: otherId, role: "viewer", status: "revoked" }],
      () => [],
    );
    expect(await listHomeSessions(client, new Map())).toEqual([]);
    expect(getSessionViewerSafe).toHaveBeenCalledExactlyOnceWith(client, surveyId);
  });
  it("constrains contributor discovery by version and exact self-membership IDs", async () => {
    const { client, queries } = clientWith([member("contributor")], () => []);
    await listHomeSessions(client, new Map());
    expect(queries[2].filters).toContainEqual(["eq", "authz_version", 2]);
    expect(queries[2].filters).toContainEqual(["in", "id", [surveyId]]);
  });
});
