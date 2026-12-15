import { V1_READ_ONLY_MESSAGE } from "./v1-read-only";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareMediaUpload, confirmMediaUpload } from "./sync-actions";
import { verifySession } from "@/lib/auth/dal";
import { categorize } from "../queue/state";

vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn() }));
vi.mock("server-only", () => ({}));

const valid = {
  client_sync_id: "11111111-1111-4111-8111-111111111111",
  observation_id: "22222222-2222-4222-8222-222222222222",
  mime_type: "image/jpeg",
  size_bytes: 100,
  original_filename: "private-photo.jpg",
  device_file_time: null,
  display_order: 0,
};
const extraction = {
  extractor: "client/exifreader",
  extractor_version: "4.44.1",
  datetime_original_raw: null,
  offset_time_original_raw: null,
  subsec_time_original_raw: null,
  gps_latitude: null,
  gps_longitude: null,
  gps_altitude_m: null,
  gps_img_direction: null,
  make: null,
  model: null,
  focal_length_mm: null,
  f_number: null,
  exif_width: null,
  exif_height: null,
  orientation: null,
  file_last_modified: null,
  filename_datetime_raw: null,
  filename_pattern: null,
  filename_time_basis: null,
  raw_tags: {},
  checksum_sha256: null,
};

beforeEach(() => vi.resetAllMocks());

describe("prepareMediaUpload safe validation diagnostics", () => {
  it.each([
    [{ device_file_time: "private-date" }, "device_file_time:invalid_format"],
    [{ client_sync_id: "private-id" }, "client_sync_id:invalid_format"],
    [{ original_filename: "private-name".repeat(30) }, "original_filename:too_big"],
    [{ width: 0 }, "width:too_small"],
    [{ extraction: { ...extraction, gps_latitude: 999 } }, "extraction.gps_latitude:too_big"],
    [
      { extraction: { ...extraction, model: "private-model".repeat(30) } },
      "extraction.model:too_big",
    ],
    [
      { extraction: { ...extraction, raw_tags: { "private-key": "private-value".repeat(30) } } },
      "extraction.raw_tags:too_big",
    ],
    [
      { extraction: { ...extraction, raw_tags: { ["private-key".repeat(30)]: "secret" } } },
      "extraction.raw_tags:invalid_key",
    ],
    [{ captured_at: "2026-09-11T01:02:03Z" }, "captured_at_source:custom"],
    [
      {
        media_role: "supporting_evidence",
        captured_at: "2026-09-11T01:02:03Z",
        captured_at_source: "manual",
      },
      "captured_at:custom",
    ],
  ])("rejects invalid metadata before database/Storage access (%j)", async (patch, detail) => {
    const result = await prepareMediaUpload({ ...valid, ...patch });
    expect(result).toEqual({
      ok: false,
      category: "VALIDATION",
      message: `メディア情報が不正です [prepareMediaUpload.schema: ${detail}]`,
    });
    expect(verifySession).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/private-|secret|999|2026-09-11/);
    if (!result.ok) {
      expect(categorize(new Error(`validation: ${result.message}`))).toEqual({
        category: "VALIDATION",
        message: result.message,
      });
    }
  });

  it("bounds large failures and handles non-object input", async () => {
    const result = await prepareMediaUpload({ ...valid, extraction: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain(", more]");
      expect(result.message.length).toBeLessThan(600);
    }
    expect(await prepareMediaUpload(null)).toEqual({
      ok: false,
      category: "VALIDATION",
      message: "メディア情報が不正です [prepareMediaUpload.schema: media:invalid_type]",
    });
    expect(verifySession).not.toHaveBeenCalled();
  });

  it.each([valid, { ...valid, extraction }])(
    "valid input still reaches authentication",
    async (input) => {
      vi.mocked(verifySession).mockRejectedValue(new Error("authentication sentinel"));
      await expect(prepareMediaUpload(input)).resolves.toEqual({
        ok: false,
        category: "AUTHENTICATION",
        message: "送信に失敗しました",
        diagnostic: { stage: "PREPARE_AUTH", code: "auth_error" },
      });
      expect(verifySession).toHaveBeenCalledOnce();
    },
  );
});

it("extraction insert forwards only structured code/status without reading error detail", async () => {
  const error = { code: "22P05" };
  for (const key of ["message", "details", "hint"]) {
    Object.defineProperty(error, key, {
      enumerable: true,
      get() {
        throw new Error("private field read");
      },
    });
  }
  const insert = vi.fn().mockResolvedValue({ error, status: 400 });
  const storage = vi.fn();
  const supabase = {
    from: (table: string) =>
      table === "observations"
        ? {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { archived_at: null, surveys: { authz_version: 1, archived_at: null } },
                }),
              }),
            }),
          }
        : table === "media_metadata_extractions"
          ? { insert }
          : {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: valid.client_sync_id,
                      observation_id: valid.observation_id,
                      upload_status: "pending",
                    },
                  }),
                }),
              }),
            },
    storage: { from: storage },
  };
  vi.mocked(verifySession).mockResolvedValue({ supabase } as unknown as Awaited<
    ReturnType<typeof verifySession>
  >);
  expect(await prepareMediaUpload({ ...valid, extraction })).toEqual({
    ok: false,
    category: "VALIDATION",
    message: V1_READ_ONLY_MESSAGE,
  });
  expect(insert).not.toHaveBeenCalled();
  expect(storage).not.toHaveBeenCalled();
});

it("preparation serializes raw evidence only on the insert copy for an existing media identity", async () => {
  const localExtraction = Object.freeze({
    ...extraction,
    raw_tags: Object.freeze({
      GPSProcessingMethod: "GPS\u0000",
      Make: "日本語",
      Software: "\\u0000",
    }),
    checksum_sha256: "a".repeat(64),
  });
  const row = {
    id: valid.client_sync_id,
    observation_id: valid.observation_id,
    storage_bucket: "media",
    storage_path: "synthetic",
    upload_status: "pending",
  };
  const insert = vi.fn().mockResolvedValue({ error: null, status: 201 });
  const supabase = {
    from: (table: string) =>
      table === "observations"
        ? {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { archived_at: null, surveys: { authz_version: 1, archived_at: null } },
                }),
              }),
            }),
          }
        : table === "media_metadata_extractions"
          ? { insert }
          : {
              select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row }) }) }),
            },
    storage: { from: () => ({ exists: async () => ({ data: false, error: null }) }) },
  };
  vi.mocked(verifySession).mockResolvedValue({ supabase } as unknown as Awaited<
    ReturnType<typeof verifySession>
  >);
  expect(await prepareMediaUpload({ ...valid, extraction: localExtraction })).toEqual({
    ok: false,
    category: "VALIDATION",
    message: V1_READ_ONLY_MESSAGE,
  });
  expect(insert).not.toHaveBeenCalled();
  expect(localExtraction.raw_tags.GPSProcessingMethod).toBe("GPS\u0000");
});

it("confirm update failure preserves stage/status without database detail", async () => {
  const updateResult = {
    error: { code: "XX000", message: "private database body JWT GPS" },
    status: 500,
  };
  const update = { eq: vi.fn() };
  update.eq.mockReturnValueOnce(update).mockResolvedValueOnce(updateResult);
  const select = {
    eq: () => ({
      maybeSingle: async () => ({
        data: {
          id: valid.client_sync_id,
          observation_id: valid.observation_id,
          storage_bucket: "private",
          storage_path: "private.jpg",
          upload_status: "pending",
        },
      }),
    }),
  };
  const supabase = {
    from: (table: string) =>
      table === "observations"
        ? {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { archived_at: null, surveys: { authz_version: 1, archived_at: null } },
                }),
              }),
            }),
          }
        : { select: () => select, update: () => update },
    storage: { from: () => ({ exists: async () => ({ data: true, error: null }) }) },
  };
  vi.mocked(verifySession).mockResolvedValue({ supabase } as unknown as Awaited<
    ReturnType<typeof verifySession>
  >);
  expect(await confirmMediaUpload({ media_id: valid.client_sync_id })).toEqual({
    ok: false,
    category: "VALIDATION",
    message: V1_READ_ONLY_MESSAGE,
  });
});

it("does not swallow Next authentication redirects", async () => {
  const redirect = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/login;307;",
  });
  vi.mocked(verifySession).mockRejectedValue(redirect);
  await expect(prepareMediaUpload(valid)).rejects.toBe(redirect);
  await expect(confirmMediaUpload({ media_id: valid.client_sync_id })).rejects.toBe(redirect);
});
