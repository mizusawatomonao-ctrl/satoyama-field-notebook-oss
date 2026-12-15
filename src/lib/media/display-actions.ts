"use server";

import { z } from "zod";
import { verifySession } from "@/lib/auth/dal";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "@/lib/media/derivatives";
import { signMedia, type SignedMedia } from "@/lib/media/signed";

const additionalPhotosSchema = z.object({
  observationId: z.uuid(),
  assetIds: z.array(z.uuid()).max(100),
  preferredDerivative: z.enum(["thumbnail", "preview"]),
});

export type AdditionalPhotosResult =
  { ok: true; media: SignedMedia[] } | { ok: false; message: string };

/**
 * Read-only incremental resolver. Client-provided IDs are untrusted: the
 * caller is authenticated, rows are re-read through RLS, and the observation
 * constraint prevents a request from widening to unrelated media.
 */
export async function resolveAdditionalPhotos(input: unknown): Promise<AdditionalPhotosResult> {
  const parsed = additionalPhotosSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "写真を読み込めませんでした。" };
  if (parsed.data.assetIds.length === 0) return { ok: true, media: [] };

  const { supabase } = await verifySession();
  const { data: assets, error } = await supabase
    .from("media_assets")
    .select("*")
    .eq("observation_id", parsed.data.observationId)
    .in("id", parsed.data.assetIds)
    .eq("media_type", "image")
    .is("archived_at", null)
    .order("display_order")
    .order("created_at")
    .order("id");
  if (error) return { ok: false, message: "写真を読み込めませんでした。" };

  const originals = (assets ?? []).filter((asset) => asset.media_role === "original");
  const { data: derivatives, error: derivativeError } =
    originals.length > 0
      ? await supabase
          .from("media_derivatives")
          .select("*")
          .in(
            "media_asset_id",
            originals.map((asset) => asset.id),
          )
          .eq("kind", parsed.data.preferredDerivative)
          .eq("profile_version", IMAGE_DERIVATIVE_PROFILE_VERSION)
      : { data: [], error: null };
  if (derivativeError) return { ok: false, message: "写真を読み込めませんでした。" };

  return {
    ok: true,
    media: await signMedia(supabase, assets ?? [], {
      derivatives: derivatives ?? [],
      preferredDerivative: parsed.data.preferredDerivative,
    }),
  };
}
