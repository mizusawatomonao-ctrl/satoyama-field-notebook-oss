import { beforeEach, expect, it, vi } from "vitest";
import { verifySession } from "@/lib/auth/dal";
import {
  syncObservation,
  prepareMediaUpload,
  confirmMediaUpload,
  prepareImageDerivativeUpload,
  confirmImageDerivativeUpload,
} from "./sync-actions";
import { V1_READ_ONLY_MESSAGE } from "./v1-read-only";
import { ARCHIVE_UNAVAILABLE_MESSAGE } from "./archive-recovery";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "@/lib/media/derivatives";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn() }));
const observationId = "11111111-1111-4111-8111-111111111111";
const surveyId = "22222222-2222-4222-8222-222222222222";
const mediaId = "33333333-3333-4333-8333-333333333333";
const input = {
  client_sync_id: observationId,
  survey_id: surveyId,
  location_id: null,
  observed_at: "2026-10-06T10:00",
  observed_at_source: "manual",
  current_vernacular_name: "Synthetic",
  current_scientific_name: null,
  taxonomic_group: null,
  presence: "present",
  count_value: null,
  count_basis: "not_counted",
  abundance_text: null,
  identification_status: "unidentified",
  location_visibility: "exact",
  notes: null,
};
const mediaInput = {
  client_sync_id: mediaId,
  observation_id: observationId,
  mime_type: "image/jpeg",
  size_bytes: 100,
  original_filename: null,
  device_file_time: null,
  display_order: 0,
};
const derivative = {
  media_id: mediaId,
  observation_id: observationId,
  kind: "preview",
  profile_version: IMAGE_DERIVATIVE_PROFILE_VERSION,
  mime_type: "image/webp",
  width: 10,
  height: 10,
  byte_size: 100,
};
let surveyArchived: string | null;
let observationArchived: string | null;
let version: 1 | 2;
let existing: boolean;
let unreadable: boolean;
let receiptPatch: Record<string, unknown>;
let uniqueRace: boolean;
const writes = vi.fn();
const storage = vi.fn();
function from(table: string) {
  let selection = "";
  let inserted = false;
  const query = {
    select: (value: string) => {
      selection = value;
      return query;
    },
    eq: () => query,
    insert: (row: unknown) => {
      writes(table, row);
      inserted = true;
      return query;
    },
    update: (row: unknown) => {
      writes(table, row);
      return query;
    },
    maybeSingle: async () => {
      if (unreadable) return { data: null, error: { message: "private details" } };
      if (table === "surveys")
        return {
          data: {
            id: surveyId,
            authz_version: version,
            archived_at: surveyArchived,
            time_zone: "Asia/Tokyo",
          },
          error: null,
        };
      if (table === "observations")
        return {
          data: selection.includes("surveys!")
            ? {
                archived_at: observationArchived,
                surveys: { authz_version: version, archived_at: surveyArchived },
              }
            : existing
              ? {
                  ...input,
                  id: observationId,
                  observed_at: "2026-10-06T01:00:00+00:00",
                  ...receiptPatch,
                }
              : null,
          error: null,
        };
      return {
        data: {
          id: mediaId,
          observation_id: observationId,
          storage_bucket: "media",
          storage_path: "synthetic",
          upload_status: "uploaded",
          media_type: "image",
        },
        error: null,
      };
    },
    single: async () => {
      if (inserted) existing = true;
      return uniqueRace
        ? { data: null, error: { code: "23505" } }
        : { data: { id: observationId }, error: null };
    },
  };
  return query;
}
beforeEach(() => {
  vi.resetAllMocks();
  surveyArchived = observationArchived = null;
  version = 1;
  existing = unreadable = false;
  receiptPatch = {};
  uniqueRace = false;
  vi.mocked(verifySession).mockResolvedValue({
    supabase: { from, storage: { from: storage } },
    user: { id: observationId },
  } as unknown as Awaited<ReturnType<typeof verifySession>>);
});

it("queued Observation is not inserted into archived v1 Survey; same client_sync_id retries after restore", async () => {
  surveyArchived = "now";
  expect(await syncObservation(input)).toEqual({
    ok: false,
    category: "VALIDATION",
    message: V1_READ_ONLY_MESSAGE,
  });
  expect(writes).not.toHaveBeenCalled();
  surveyArchived = null;
  expect(await syncObservation(input)).toMatchObject({ ok: false, message: V1_READ_ONLY_MESSAGE });
  expect(writes).not.toHaveBeenCalled();
});

it.each(["observation", "survey"])(
  "all media stages reject archived %s before state/Storage work, including already registered media",
  async (parent) => {
    if (parent === "observation") observationArchived = "now";
    else surveyArchived = "now";
    for (const [action, raw] of [
      [prepareMediaUpload, mediaInput],
      [confirmMediaUpload, { media_id: mediaId }],
      [prepareImageDerivativeUpload, derivative],
      [confirmImageDerivativeUpload, derivative],
    ] as const) {
      expect(await action(raw)).toEqual({
        ok: false,
        category: "VALIDATION",
        message: V1_READ_ONLY_MESSAGE,
      });
    }
    expect(writes).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    surveyArchived = observationArchived = null;
    expect(await prepareMediaUpload(mediaInput)).toMatchObject({
      ok: false,
      message: V1_READ_ONLY_MESSAGE,
    });
    expect(await confirmMediaUpload({ media_id: mediaId })).toMatchObject({
      ok: false,
      message: V1_READ_ONLY_MESSAGE,
    });
  },
);

it("already ingested Observation under an archived current parent is retained until restore", async () => {
  existing = true;
  surveyArchived = "now";
  expect(await syncObservation(input)).toMatchObject({
    ok: false,
    message: V1_READ_ONLY_MESSAGE,
  });
  surveyArchived = null;
  expect(await syncObservation(input)).toMatchObject({ ok: false, message: V1_READ_ONLY_MESSAGE });
  expect(writes).not.toHaveBeenCalled();
});

it("v2 relies on existing DB semantics rather than new v1 guards", async () => {
  version = 2;
  surveyArchived = observationArchived = "now";
  existing = true;
  expect(await syncObservation(input)).toEqual({ ok: true, id: observationId, created: false });
  expect(await prepareMediaUpload(mediaInput)).toMatchObject({ ok: true });
});

it("unreadable lifecycle fails closed without raw detail or Storage fallback", async () => {
  unreadable = true;
  expect(await syncObservation(input)).toEqual({
    ok: false,
    category: "VALIDATION",
    message: ARCHIVE_UNAVAILABLE_MESSAGE,
  });
  expect(await prepareMediaUpload(mediaInput)).toEqual({
    ok: false,
    category: "VALIDATION",
    message: ARCHIVE_UNAVAILABLE_MESSAGE,
  });
  expect(writes).not.toHaveBeenCalled();
  expect(storage).not.toHaveBeenCalled();
});

it.each([false, true])(
  "does not acknowledge different unsent content on receipt lookup (race=%s)",
  async (race) => {
    version = 2;
    uniqueRace = race;
    existing = !race;
    receiptPatch = { notes: "different content" };
    expect(await syncObservation(input)).toMatchObject({ ok: false, category: "VALIDATION" });
  },
);

it("acknowledges an identical receipt after a unique constraint race", async () => {
  version = 2;
  uniqueRace = true;
  expect(await syncObservation(input)).toEqual({ ok: true, id: observationId, created: false });
});
