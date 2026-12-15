import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "../supabase/database.types";
import { creatorSafeMediaSchema } from "./creator-safe-media-contract";
import { getObservationMediaCreatorSafe } from "./creator-safe-media";
vi.mock("server-only", () => ({}));
const observation = randomUUID();
const entry = {
  media_asset_id: randomUUID(),
  observation_id: observation,
  media_type: "image",
  media_role: "original",
  display_order: 0,
};
const forbidden = [
  "storage_bucket",
  "storage_path",
  "owner_id",
  "auth_uid",
  "participant_id",
  "binding_id",
  "client_sync_id",
  "original_filename",
  "checksum_sha256",
  "file_size_bytes",
  "mime_type",
  "captured_at",
  "captured_at_source",
  "upload_status",
  "uploaded_at",
  "created_at",
  "updated_at",
  "source_media_asset_id",
  "evidence_kind",
  "exif",
  "gps_latitude",
  "raw_tags",
  "derivative_path",
  "derivative_available",
  "protected_media_object_id",
  "readiness_id",
  "manifest",
];
function fixture(data: unknown, error: unknown = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  const from = vi.fn(() => {
    throw new Error("raw fallback forbidden");
  });
  const storage = {
    from: vi.fn(() => {
      throw new Error("Storage forbidden");
    }),
  };
  return {
    client: { rpc, from, storage } as unknown as SupabaseClient<Database>,
    rpc,
    from,
    storage,
  };
}
describe("M3 strict relational contract", () => {
  it("accepts exact entries, both enums and PostgreSQL integer endpoints", () => {
    expect(creatorSafeMediaSchema.parse([entry])).toEqual([entry]);
    expect(creatorSafeMediaSchema.parse([])).toEqual([]);
    expect(
      creatorSafeMediaSchema.parse([
        {
          ...entry,
          media_type: "video",
          media_role: "supporting_evidence",
          display_order: -2147483648,
        },
        { ...entry, display_order: 2147483647 },
      ]),
    ).toHaveLength(2);
  });
  it.each(forbidden)("rejects extra %s anywhere in the response", (key) => {
    expect(creatorSafeMediaSchema.safeParse([entry, { ...entry, [key]: "private" }]).success).toBe(
      false,
    );
  });
  it.each([
    { media_asset_id: "bad" },
    { observation_id: "bad" },
    { media_type: "audio" },
    { media_role: "thumbnail" },
    { display_order: 1.5 },
    { display_order: "0" },
    { display_order: null },
    { display_order: Infinity },
    { display_order: 2147483648 },
    { display_order: -2147483649 },
  ])("rejects the complete response on malformed entry: %j", (patch) => {
    expect(creatorSafeMediaSchema.safeParse([entry, { ...entry, ...patch }]).success).toBe(false);
  });
  it("rejects missing fields and non-array responses", () => {
    for (const key of Object.keys(entry)) {
      const bad = { ...entry } as Record<string, unknown>;
      delete bad[key];
      expect(creatorSafeMediaSchema.safeParse([entry, bad]).success).toBe(false);
    }
    for (const bad of [null, {}, entry, [entry, null]])
      expect(creatorSafeMediaSchema.safeParse(bad).success).toBe(false);
  });
});
describe("M3 server-only adapter", () => {
  it("calls only the safe RPC and preserves authorized []", async () => {
    const f = fixture([entry]);
    expect(await getObservationMediaCreatorSafe(f.client, observation)).toEqual([entry]);
    expect(f.rpc).toHaveBeenCalledWith("get_observation_media_creator_safe", {
      p_observation_id: observation,
    });
    expect(await getObservationMediaCreatorSafe(fixture([]).client, observation)).toEqual([]);
    expect(f.from).not.toHaveBeenCalled();
    expect(f.storage.from).not.toHaveBeenCalled();
  });
  it("fails closed on errors, malformed/partial payloads, or a different Observation", async () => {
    for (const data of [
      null,
      {},
      [entry, { ...entry, storage_path: "private" }],
      [{ ...entry, observation_id: randomUUID() }],
    ]) {
      const f = fixture(data);
      expect(await getObservationMediaCreatorSafe(f.client, observation)).toBeNull();
      expect(f.from).not.toHaveBeenCalled();
      expect(f.storage.from).not.toHaveBeenCalled();
    }
    const f = fixture([entry], { code: "42501", message: "PRIVATE_ERROR" });
    expect(await getObservationMediaCreatorSafe(f.client, observation)).toBeNull();
    expect(f.from).not.toHaveBeenCalled();
    expect(f.storage.from).not.toHaveBeenCalled();
  });
  it("rejects invalid input before RPC and has no delivery/raw dependency", async () => {
    const f = fixture([]);
    expect(await getObservationMediaCreatorSafe(f.client, "bad")).toBeNull();
    expect(f.rpc).not.toHaveBeenCalled();
    const source = readFileSync("src/lib/media/creator-safe-media.ts", "utf8");
    expect(source).toContain('import "server-only"');
    expect(source).not.toMatch(
      /\.from\(|\.storage\b|signMedia|photo-display|media_derivatives|media_metadata_extractions|owner_id/,
    );
  });
});
