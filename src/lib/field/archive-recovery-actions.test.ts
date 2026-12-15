import { V1_READ_ONLY_MESSAGE } from "./v1-read-only";
import { beforeEach, expect, it, vi } from "vitest";
import {
  archiveObservation,
  archiveSurvey,
  restoreObservation,
  restoreSurvey,
  correctObservationPlace,
  correctObservationTime,
  correctSurveyPlace,
  createObservation,
  endSurvey,
  updateObservation,
} from "./actions";
import { verifySession } from "@/lib/auth/dal";
import { revalidatePath } from "next/cache";
import { ARCHIVE_UNAVAILABLE_MESSAGE } from "./archive-recovery";
import {
  observationWriteError,
  surveyPlaceWriteError,
  surveyWriteError,
} from "./archive-write-guard";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";

vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  unstable_rethrow: vi.fn(),
}));
const id = "11111111-1111-4111-8111-111111111111";
const request = "22222222-2222-4222-8222-222222222222";
const rpc = vi.fn();
const write = vi.fn();
const from = vi.fn();
const client = { from, rpc } as unknown as SupabaseClient<Database>;
const form = (values: Record<string, string>) => {
  const result = new FormData();
  for (const [key, value] of Object.entries(values)) result.set(key, value);
  return result;
};
function readable(data: unknown, error: unknown = null) {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({ data, error }),
    insert: write,
    update: write,
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  from.mockReturnValue(query);
  return query;
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifySession).mockResolvedValue({ supabase: client } as Awaited<
    ReturnType<typeof verifySession>
  >);
});

it.each([archiveObservation, restoreObservation, archiveSurvey, restoreSurvey])(
  "G0 rejects %s before RPC/receipt replay and never acknowledges success",
  async (action) => {
    const row = action.name.includes("Observation")
      ? { archived_at: null, surveys: { authz_version: 1, archived_at: null } }
      : { authz_version: 1, archived_at: null };
    readable(row);
    expect(
      await action(
        {},
        form({
          target_id: id,
          request_id: request,
          confirmed: "on",
          reason_choice: "その他",
          reason_other: "retained reason",
        }),
      ),
    ).toEqual({ error: V1_READ_ONLY_MESSAGE });
    expect(rpc).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  },
);

it.each([null, "2026-10-06T00:00:00Z"])(
  "G0 rejects active and archived v1 without removing read authority: %s",
  async (archived_at) => {
    readable({ authz_version: 1, archived_at });
    expect(await surveyWriteError(client, id)).toBe(V1_READ_ONLY_MESSAGE);
    readable({ archived_at, surveys: { authz_version: 1, archived_at } });
    expect(await observationWriteError(client, id)).toBe(V1_READ_ONLY_MESSAGE);
  },
);
it("keeps v2 and management-only authority checks separate", async () => {
  readable({ authz_version: 2, archived_at: null });
  expect(await surveyWriteError(client, id)).toBeNull();
  readable(null);
  expect(await surveyPlaceWriteError(client, id)).toBeNull();
  readable(null, { message: "private" });
  expect(await surveyWriteError(client, id)).toBe(ARCHIVE_UNAVAILABLE_MESSAGE);
});
const content = {
  presence: "present",
  count_value: "",
  count_basis: "not_counted",
  identification_status: "unidentified",
  location_visibility: "exact",
  current_vernacular_name: "",
  current_scientific_name: "",
  taxonomic_group: "",
  abundance_text: "",
  notes: "",
};

it.each([
  [
    createObservation,
    {
      ...content,
      survey_id: id,
      location_id: "",
      observed_at: "2026-10-06T10:00",
      observed_at_source: "manual",
    },
    "survey",
  ],
  [endSurvey, { survey_id: id, ended_at: "2026-10-06T11:00" }, "survey"],
  [updateObservation, { ...content, observation_id: id }, "observation"],
  [correctObservationPlace, { observation_id: id, location_id: "", reason: "理由" }, "observation"],
  [
    correctObservationTime,
    {
      observation_id: id,
      observed_at: "2026-10-06T11:00",
      observed_at_source: "manual",
      reason: "理由",
    },
    "observation",
  ],
  [correctSurveyPlace, { survey_id: id, site_id: id, location_id: "", reason: "理由" }, "place"],
] as const)("stale %s rejects archived parents before writes", async (action, input, kind) => {
  readable(
    kind === "observation"
      ? { archived_at: null, surveys: { authz_version: 1, archived_at: "now" } }
      : { authz_version: 1, archived_at: "now" },
  );
  expect(await action({}, form(input))).toEqual({ error: V1_READ_ONLY_MESSAGE });
  expect(write).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});
