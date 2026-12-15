import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  DIRECT_UPLOAD_MAX_BYTES,
  buildStoragePath,
  resolveMediaMaxBytes,
  uploadStrategyFor,
  validateMedia,
} from "./validate";

describe("validateMedia", () => {
  const max = 50 * 1024 * 1024;
  it("accepts the known sample-sized MP4 and common images", () => {
    expect(validateMedia("video/mp4", 27 * 1024 * 1024, max)).toEqual({ ok: true, kind: "video" });
    expect(validateMedia("image/jpeg", 3_000_000, max)).toEqual({ ok: true, kind: "image" });
  });
  it("rejects unsupported types, empty and oversized files with a message", () => {
    expect(validateMedia("application/pdf", 10, max)).toMatchObject({
      ok: false,
      reason: "unsupported_type",
    });
    expect(validateMedia("image/jpeg", 0, max)).toMatchObject({ ok: false, reason: "empty" });
    expect(validateMedia("video/mp4", max + 1, max)).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });
});

describe("limits are configuration", () => {
  it("defaults to the verified 50 MB cap and honours the env override", () => {
    expect(resolveMediaMaxBytes(undefined)).toBe(DEFAULT_MEDIA_MAX_BYTES);
    expect(resolveMediaMaxBytes("abc")).toBe(DEFAULT_MEDIA_MAX_BYTES);
    expect(resolveMediaMaxBytes("104857600")).toBe(104857600);
  });
  it("chooses resumable upload above 6 MB", () => {
    expect(uploadStrategyFor(DIRECT_UPLOAD_MAX_BYTES)).toBe("direct");
    expect(uploadStrategyFor(DIRECT_UPLOAD_MAX_BYTES + 1)).toBe("resumable");
    expect(uploadStrategyFor(27 * 1024 * 1024)).toBe("resumable");
  });
});

describe("buildStoragePath", () => {
  it("puts the owner id first so storage RLS applies", () => {
    expect(buildStoragePath("owner", "obs", "sync", "video/mp4")).toBe(
      "owner/observations/obs/sync.mp4",
    );
  });
});
