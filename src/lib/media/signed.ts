import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  IMAGE_DERIVATIVE_PROFILE_VERSION,
  type MediaDerivativeKind,
} from "@/lib/media/derivatives";
import type { Database, MediaAssetRow, MediaDerivativeRow } from "@/lib/supabase/database.types";

export const IMAGE_URL_TTL_SECONDS = 10 * 60;
export const VIDEO_URL_TTL_SECONDS = 60 * 60;

export type DisplayMediaKind = "original" | Extract<MediaDerivativeKind, "preview" | "thumbnail">;

export type SignedMedia = MediaAssetRow & {
  signed_url: string | null;
  display_kind: DisplayMediaKind;
  display_width: number | null;
  display_height: number | null;
};

export type SignMediaOptions = {
  derivatives?: MediaDerivativeRow[];
  preferredDerivative?: Extract<MediaDerivativeKind, "preview" | "thumbnail">;
};

function displayPathFor(
  asset: MediaAssetRow,
  derivatives: readonly MediaDerivativeRow[],
  preferredDerivative: SignMediaOptions["preferredDerivative"],
): {
  kind: DisplayMediaKind;
  path: string;
  width: number | null;
  height: number | null;
} {
  const derivative =
    asset.media_type === "image" && asset.media_role === "original" && preferredDerivative
      ? derivatives.find(
          (candidate) =>
            candidate.media_asset_id === asset.id &&
            candidate.kind === preferredDerivative &&
            candidate.profile_version === IMAGE_DERIVATIVE_PROFILE_VERSION,
        )
      : undefined;
  if (derivative) {
    return {
      kind: preferredDerivative!,
      path: derivative.storage_path,
      width: derivative.width,
      height: derivative.height,
    };
  }
  return {
    kind: "original",
    path: asset.storage_path,
    width: asset.width,
    height: asset.height,
  };
}

/**
 * Short-lived signed URLs for the caller's own uploaded originals.
 * RLS on media_assets / storage.objects makes it impossible to sign another
 * user's object; unsigned/public URLs are never produced.
 */
export async function signMedia(
  supabase: SupabaseClient<Database>,
  assets: MediaAssetRow[],
  { derivatives = [], preferredDerivative }: SignMediaOptions = {},
): Promise<SignedMedia[]> {
  // Legacy display is paused by G0. No new bearer URLs, even for cookie=all.
  // G1 separately closes direct Storage access and previously issued capabilities.
  void supabase;
  return assets.map((asset) => {
    const display = displayPathFor(asset, derivatives, preferredDerivative);
    return {
      ...asset,
      signed_url: null,
      display_kind: display.kind,
      display_width: display.width,
      display_height: display.height,
    };
  });
}
