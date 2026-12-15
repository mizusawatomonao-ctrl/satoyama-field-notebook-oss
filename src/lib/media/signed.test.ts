import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { signMedia } from "./signed";
import type { MediaAssetRow, MediaDerivativeRow } from "@/lib/supabase/database.types";

const asset = (overrides: Partial<MediaAssetRow> = {}): MediaAssetRow => ({
  id: "asset-1",
  owner_id: "owner-1",
  observation_id: "observation-1",
  client_sync_id: "sync-1",
  media_type: "image",
  storage_bucket: "media",
  storage_path: "owner-1/observations/observation-1/original.jpg",
  mime_type: "image/jpeg",
  file_size_bytes: 2_000_000,
  original_filename: "original.jpg",
  width: 4000,
  height: 3000,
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
  ...overrides,
});

const derivative = (kind: "thumbnail" | "preview"): MediaDerivativeRow => ({
  media_asset_id: "asset-1",
  kind,
  profile_version: 1,
  storage_path: `owner-1/observations/observation-1/derived/asset-1/v1/${kind}.webp`,
  mime_type: "image/webp",
  width: kind === "thumbnail" ? 480 : 1600,
  height: kind === "thumbnail" ? 360 : 1200,
  byte_size: 10_000,
  source_time_ms: null,
  generated_at: "2026-01-01T00:00:00.000Z",
});

function signingClient() {
  const createSignedUrls = vi.fn(async (paths: string[]) => ({
    data: paths.map((path) => ({ path, signedUrl: `https://signed.invalid/${path}` })),
  }));
  return {
    client: { storage: { from: vi.fn(() => ({ createSignedUrls })) } },
    createSignedUrls,
  };
}

describe("signMedia display selection", () => {
  it("uses a v1 thumbnail and propagates its dimensions for compact display", async () => {
    const { client, createSignedUrls } = signingClient();
    const [signed] = await signMedia(client as never, [asset()], {
      derivatives: [derivative("thumbnail")],
      preferredDerivative: "thumbnail",
    });

    expect(signed).toMatchObject({
      display_kind: "thumbnail",
      display_width: 480,
      display_height: 360,
      signed_url: null,
    });
    expect(createSignedUrls).not.toHaveBeenCalled();
  });

  it("uses a v1 preview for full display", async () => {
    const { client } = signingClient();
    const [signed] = await signMedia(client as never, [asset()], {
      derivatives: [derivative("preview")],
      preferredDerivative: "preview",
    });

    expect(signed).toMatchObject({
      display_kind: "preview",
      display_width: 1600,
      display_height: 1200,
      signed_url: null,
    });
  });

  it("falls back to the original for missing derivatives and unsupported generation", async () => {
    const { client, createSignedUrls } = signingClient();
    const [missing, unsupported] = await signMedia(
      client as never,
      [
        asset(),
        asset({ id: "asset-2", storage_path: "owner-1/observations/observation-1/heic.heic" }),
      ],
      { derivatives: [], preferredDerivative: "preview" },
    );

    expect(missing).toMatchObject({
      display_kind: "original",
      display_width: 4000,
      display_height: 3000,
      signed_url: null,
    });
    expect(unsupported).toMatchObject({
      display_kind: "original",
      signed_url: null,
    });
    expect(createSignedUrls).not.toHaveBeenCalled();
  });

  it("signs each selected Storage path once within a render", async () => {
    const { client, createSignedUrls } = signingClient();
    const sharedPath = "owner-1/observations/observation-1/shared.jpg";
    const signed = await signMedia(client as never, [
      asset({ id: "asset-1", storage_path: sharedPath }),
      asset({ id: "asset-2", storage_path: sharedPath }),
    ]);

    expect(createSignedUrls).not.toHaveBeenCalled();
    expect(signed.map((item) => item.signed_url)).toEqual([null, null]);
  });

  it("keeps pending media unsigned so the gallery status placeholder remains available", async () => {
    const { client, createSignedUrls } = signingClient();
    const [pending] = await signMedia(
      client as never,
      [asset({ upload_status: "pending", uploaded_at: null })],
      {
        derivatives: [derivative("preview")],
        preferredDerivative: "preview",
      },
    );

    expect(pending).toMatchObject({
      display_kind: "preview",
      display_width: 1600,
      display_height: 1200,
      signed_url: null,
      upload_status: "pending",
    });
    expect(createSignedUrls).not.toHaveBeenCalled();
  });
});
