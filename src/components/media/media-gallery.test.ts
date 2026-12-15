import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/media/display-actions", () => ({ resolveAdditionalPhotos: vi.fn() }));

import { additionalPhotoAssetIds, MediaGallery, mergeResolvedMedia } from "./media-gallery";
import type { SignedMedia } from "@/lib/media/signed";

function photo(id: string, signedUrl: string | null = null): SignedMedia {
  return {
    id,
    owner_id: "owner-1",
    observation_id: "observation-1",
    client_sync_id: `sync-${id}`,
    media_type: "image",
    storage_bucket: "media",
    storage_path: `owner-1/${id}.jpg`,
    mime_type: "image/jpeg",
    file_size_bytes: 42,
    original_filename: `${id}.jpg`,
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
    signed_url: signedUrl,
    display_kind: "thumbnail",
    display_width: 480,
    display_height: 320,
  };
}

describe("MediaGallery photo modes", () => {
  it("renders only a dense count/action line for OFF SSR", () => {
    const html = renderToStaticMarkup(
      createElement(MediaGallery, {
        media: [photo("one"), photo("two")],
        compact: true,
        photoDisplayMode: "off",
        showPhotoHref: "/survey?photo=",
      }),
    );

    expect(html).toContain("写真 2枚");
    expect(html).toContain("代表写真を見る");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("h-16");
    expect(html).not.toContain("signed.invalid");
  });

  it("shows one representative and defers the remaining photo URLs", () => {
    const html = renderToStaticMarkup(
      createElement(MediaGallery, {
        media: [photo("one", "https://signed.invalid/one.jpg"), photo("two"), photo("three")],
        compact: true,
        photoDisplayMode: "representative",
        additionalPhotoKind: "thumbnail",
      }),
    );

    expect(html.match(/<img/g)).toHaveLength(1);
    expect(html).toContain("他の写真を見る（+2）");
    expect(html).not.toContain("two.jpg");
    expect(html).not.toContain("three.jpg");
  });

  it("requests only unresolved photos when expanding an existing representative", () => {
    const representative = photo("one", "https://signed.invalid/one.jpg");
    const second = photo("two");
    expect(additionalPhotoAssetIds([representative, second, photo("three")])).toEqual([
      "two",
      "three",
    ]);

    const resolvedSecond = photo("two", "https://signed.invalid/two.jpg");
    const merged = mergeResolvedMedia(
      [representative, second],
      new Map([[resolvedSecond.id, resolvedSecond]]),
    );
    expect(merged[0]).toBe(representative);
    expect(merged[0].signed_url).toBe("https://signed.invalid/one.jpg");
    expect(merged[1]).toBe(resolvedSecond);
  });

  it("renders every resolved photo in all mode", () => {
    const html = renderToStaticMarkup(
      createElement(MediaGallery, {
        media: [
          photo("one", "https://signed.invalid/one.jpg"),
          photo("two", "https://signed.invalid/two.jpg"),
        ],
        compact: true,
        photoDisplayMode: "all",
      }),
    );

    expect(html.match(/<img/g)).toHaveLength(2);
    expect(html).not.toContain("他の写真を見る");
  });
});
