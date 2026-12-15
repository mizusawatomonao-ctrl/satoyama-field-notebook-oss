import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, MediaAssetRow } from "@/lib/supabase/database.types";
import { signMedia, type SignMediaOptions, type SignedMedia } from "./signed";
import type { PhotoDisplayMode } from "./photo-display-preference";

/**
 * Produces gallery metadata without creating any signed URLs. This is the OFF
 * path: it deliberately has no Storage API call, so it cannot start an image
 * request in the browser either.
 */
export function mediaWithoutSignedUrls(assets: MediaAssetRow[]): SignedMedia[] {
  return assets.map((asset) => ({
    ...asset,
    signed_url: null,
    display_kind: "original",
    display_width: asset.width,
    display_height: asset.height,
  }));
}

export async function resolveMediaForDisplay(
  supabase: SupabaseClient<Database>,
  assets: MediaAssetRow[],
  options: SignMediaOptions = {},
): Promise<SignedMedia[]> {
  return signMedia(supabase, assets, options);
}

export type ExplicitPhotoDisplay = {
  assetId?: string;
};

/**
 * Selects only assets whose URLs may be resolved. Input order is already
 * deterministic (`display_order`, `created_at`, `id`), so the first image per
 * observation is the temporary representative without adding DB state.
 */
export function selectMediaForDisplay(
  assets: MediaAssetRow[],
  mode: PhotoDisplayMode,
  explicit: ExplicitPhotoDisplay = {},
): MediaAssetRow[] {
  const selectedIds = new Set<string>();

  if (mode === "all") {
    for (const asset of assets) selectedIds.add(asset.id);
  } else if (mode === "representative") {
    const representedObservations = new Set<string>();
    for (const asset of assets) {
      if (
        asset.media_type !== "image" ||
        !asset.observation_id ||
        representedObservations.has(asset.observation_id)
      )
        continue;
      representedObservations.add(asset.observation_id);
      selectedIds.add(asset.id);
    }
  }

  if (explicit.assetId) {
    const requested = assets.find(
      (asset) => asset.id === explicit.assetId && asset.media_type === "image",
    );
    if (requested) selectedIds.add(requested.id);
  }
  return assets.filter((asset) => selectedIds.has(asset.id));
}

export function imageDerivativeAssetIds(assets: MediaAssetRow[]): string[] {
  return assets
    .filter((asset) => asset.media_role === "original" && asset.media_type === "image")
    .map((asset) => asset.id);
}
