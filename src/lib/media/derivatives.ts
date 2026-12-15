export const MEDIA_DERIVATIVE_KINDS = ["preview", "thumbnail", "poster"] as const;

/** Shared transform-recipe version; safe to import from client and Server Action modules. */
export const IMAGE_DERIVATIVE_PROFILE_VERSION = 1;
export const THUMBNAIL_MAX_EDGE = 480;
export const THUMBNAIL_WEBP_QUALITY = 68;

export type MediaDerivativeKind = (typeof MEDIA_DERIVATIVE_KINDS)[number];

function isDerivativeKind(value: string): value is MediaDerivativeKind {
  return (MEDIA_DERIVATIVE_KINDS as readonly string[]).includes(value);
}

/** Builds the immutable, versioned private object key for one derivative recipe. */
export function buildDerivativeStoragePath(
  ownerId: string,
  observationId: string,
  mediaAssetId: string,
  profileVersion: number,
  kind: string,
): string {
  if (!isDerivativeKind(kind)) throw new Error("Unsupported media derivative kind.");
  if (!Number.isSafeInteger(profileVersion) || profileVersion < 1)
    throw new Error("Media derivative profile version must be a positive integer.");

  return `${ownerId}/observations/${observationId}/derived/${mediaAssetId}/v${profileVersion}/${kind}.webp`;
}
