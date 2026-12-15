import "server-only";
import { createHash } from "node:crypto";

/** UI visibility only. Each API still verifies its own flag and authorization. */
export function nativeMediaFeatures() {
  return {
    upload: process.env.NATIVE_MEDIA_UPLOAD_ENABLED === "true",
    delivery: process.env.MEDIA_DELIVERY_ENABLED === "true",
  };
}

export function ownerObservationListResumeEnabled() {
  return (
    process.env.V2_OWNER_OBSERVATION_LIST_RESUME_ENABLED === "true" &&
    nativeMediaFeatures().delivery &&
    process.env.MEDIA_DERIVATIVE_CACHE_ENABLED === "true"
  );
}

export function ownerOriginalCustodyEnabled() {
  return process.env.MEDIA_CUSTODY_BACKUP_ENABLED === "true" && nativeMediaFeatures().delivery;
}

export function nativeThumbnailConfigured() {
  return (
    process.env.NATIVE_MEDIA_THUMBNAIL_ENABLED === "true" &&
    nativeMediaFeatures().delivery &&
    /^[a-f0-9]{64}$/.test(process.env.NATIVE_MEDIA_THUMBNAIL_ACCOUNT_SHA256 ?? "")
  );
}

export function nativeThumbnailAllowed(subject: string) {
  return (
    nativeThumbnailConfigured() &&
    createHash("sha256").update(subject, "utf8").digest("hex") ===
      process.env.NATIVE_MEDIA_THUMBNAIL_ACCOUNT_SHA256
  );
}
