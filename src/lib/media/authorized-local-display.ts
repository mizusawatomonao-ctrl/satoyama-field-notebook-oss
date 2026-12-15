"use client";

import type { NativeMediaContext } from "./native-v2/browser";
import { getObservationMediaCreatorSafe } from "@/lib/media/creator-safe-media-query";
import type { CreatorSafeMediaEntry } from "./creator-safe-media-contract";
import { finalizedDisplayCache } from "./finalized-display-cache";
import type { ImageDerivativeKind } from "./image-derivatives";

/** Existing creator-safe RPC must authorize the exact media on this request.
 * The local image is never evidence of current membership, receipt or a count. */
export async function authorizedLocalDisplay(
  context: NativeMediaContext,
  observationId: string,
  mediaId: string,
  kind: ImageDerivativeKind,
  freshEntries?: CreatorSafeMediaEntry[] | null,
) {
  context.assertCurrent();
  if (!finalizedDisplayCache.has(context.token, observationId, mediaId, kind)) return null;
  const entries =
    freshEntries === undefined
      ? await getObservationMediaCreatorSafe(context.client, observationId, context.signal)
      : freshEntries;
  context.assertCurrent();
  if (
    !entries?.some(
      (entry) =>
        entry.observation_id === observationId &&
        entry.media_asset_id === mediaId &&
        entry.media_type === "image",
    )
  )
    throw new Error("local_display_not_authorized");
  return finalizedDisplayCache.createUrl(context.token, observationId, mediaId, kind);
}
