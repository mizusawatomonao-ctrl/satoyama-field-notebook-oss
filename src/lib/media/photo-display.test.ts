import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { MediaAssetRow, MediaDerivativeRow } from "@/lib/supabase/database.types";
import {
  imageDerivativeAssetIds,
  mediaWithoutSignedUrls,
  resolveMediaForDisplay,
  selectMediaForDisplay,
} from "./photo-display";
import { photoDisplayMode } from "./photo-display-preference";

const asset: MediaAssetRow = {
  id: "media-1",
  owner_id: "owner-1",
  observation_id: "observation-1",
  client_sync_id: "sync-1",
  media_type: "image",
  storage_bucket: "media",
  storage_path: "owner-1/original.jpg",
  mime_type: "image/jpeg",
  file_size_bytes: 42,
  original_filename: "original.jpg",
  width: 1200,
  height: 800,
  duration_ms: null,
  captured_at: null,
  captured_at_source: null,
  checksum_sha256: null,
  upload_status: "uploaded",
  uploaded_at: "2026-01-01T00:00:00.000Z",
  display_order: 0,
  is_cover: false,
  media_role: "original",
  evidence_kind: null,
  source_media_asset_id: null,
  archived_at: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

function signingClient() {
  const createSignedUrls = vi.fn(async (paths: string[]) => ({
    data: paths.map((path) => ({ path, signedUrl: `https://signed.invalid/${path}` })),
  }));
  return {
    client: { storage: { from: vi.fn(() => ({ createSignedUrls })) } },
    createSignedUrls,
  };
}

describe("photo display media gate", () => {
  it("selects no automatic assets when photos are OFF", () => {
    const selected = selectMediaForDisplay([asset], "off");
    expect(selected).toEqual([]);
    expect(imageDerivativeAssetIds(selected)).toEqual([]);
    expect(mediaWithoutSignedUrls([asset])).toMatchObject([
      { id: asset.id, signed_url: null, display_kind: "original" },
    ]);
  });

  it("does not call the Storage signed URL API for an empty selection", async () => {
    const { client, createSignedUrls } = signingClient();
    await resolveMediaForDisplay(client as never, [], { preferredDerivative: "thumbnail" });
    expect(createSignedUrls).not.toHaveBeenCalled();
  });

  it("allows one explicitly requested photo without changing the global preference", async () => {
    const { client, createSignedUrls } = signingClient();
    const selected = selectMediaForDisplay([asset], "off", { assetId: asset.id });

    const media = await resolveMediaForDisplay(client as never, selected, {
      preferredDerivative: "thumbnail",
    });

    expect(createSignedUrls).not.toHaveBeenCalled();
    expect(media[0].signed_url).toBeNull();
    expect(photoDisplayMode("off")).toBe("off");
  });

  it("selects one representative per observation or all media according to mode", () => {
    const second = { ...asset, id: "media-2", storage_path: "owner-1/second.jpg" };
    const other = {
      ...asset,
      id: "media-3",
      observation_id: "observation-2",
      storage_path: "owner-1/other.jpg",
    };
    const assets = [asset, second, other];

    expect(selectMediaForDisplay(assets, "representative").map((item) => item.id)).toEqual([
      "media-1",
      "media-3",
    ]);
    expect(selectMediaForDisplay(assets, "all").map((item) => item.id)).toEqual([
      "media-1",
      "media-2",
      "media-3",
    ]);
  });

  it("uses the first image in stable media order regardless of media role", () => {
    const supporting = { ...asset, id: "evidence-1", media_role: "supporting_evidence" as const };
    const original = { ...asset, id: "original-2", display_order: 1 };
    expect(selectMediaForDisplay([supporting, original], "representative")).toEqual([supporting]);
  });

  it("keeps M1's thumbnail path and original fallback when photos are ON", async () => {
    const { client } = signingClient();
    const thumbnail: MediaDerivativeRow = {
      media_asset_id: asset.id,
      kind: "thumbnail",
      profile_version: 1,
      storage_path: "owner-1/thumbnail.webp",
      mime_type: "image/webp",
      width: 480,
      height: 320,
      byte_size: 100,
      source_time_ms: null,
      generated_at: "2026-01-01T00:00:00.000Z",
    };

    const [withThumbnail] = await resolveMediaForDisplay(client as never, [asset], {
      derivatives: [thumbnail],
      preferredDerivative: "thumbnail",
    });
    const [withFallback] = await resolveMediaForDisplay(client as never, [asset], {
      preferredDerivative: "thumbnail",
    });

    expect(withThumbnail).toMatchObject({
      display_kind: "thumbnail",
      signed_url: null,
    });
    expect(withFallback).toMatchObject({
      display_kind: "original",
      signed_url: null,
    });
  });
});
