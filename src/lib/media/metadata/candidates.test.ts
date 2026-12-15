import { describe, expect, it } from "vitest";
import {
  buildTimeCandidates,
  compareInstants,
  defaultCandidate,
  exifDateTimeToWall,
  offsetToMinutes,
  resolveCandidateInstant,
} from "./candidates";
import type { ExtractedMetadata } from "./types";

function meta(partial: Partial<ExtractedMetadata>): ExtractedMetadata {
  return {
    extractor: "test",
    extractor_version: "0",
    datetime_original_raw: null,
    offset_time_original_raw: null,
    subsec_time_original_raw: null,
    gps_latitude: null,
    gps_longitude: null,
    gps_altitude_m: null,
    gps_img_direction: null,
    make: null,
    model: null,
    focal_length_mm: null,
    f_number: null,
    exif_width: null,
    exif_height: null,
    orientation: null,
    file_last_modified: null,
    filename_datetime_raw: null,
    filename_pattern: null,
    filename_time_basis: null,
    raw_tags: {},
    checksum_sha256: null,
    ...partial,
  };
}

describe("candidates", () => {
  it("parses EXIF date/time and offsets", () => {
    expect(exifDateTimeToWall("2026:08:23 10:00:39")).toBe("2026-08-23T10:00:39");
    expect(exifDateTimeToWall("garbage")).toBeNull();
    expect(offsetToMinutes("+09:00")).toBe(540);
    expect(offsetToMinutes("-03:30")).toBe(-210);
    expect(offsetToMinutes("+99:00")).toBeNull();
  });

  it("EXIF with offset is strong and fully determined", () => {
    const [c] = buildTimeCandidates(
      meta({ datetime_original_raw: "2026:08:23 10:00:39", offset_time_original_raw: "+09:00" }),
    );
    expect(c).toMatchObject({ id: "exif", strength: "strong", needsZone: false });
    expect(c.instant).toBe("2026-08-23T01:00:39.000Z");
  });

  it("EXIF without offset needs an explicit zone and is never resolved silently", () => {
    const [c] = buildTimeCandidates(meta({ datetime_original_raw: "2026:08:23 10:00:39" }));
    expect(c).toMatchObject({
      id: "exif_assumed_zone",
      strength: "moderate",
      needsZone: true,
      instant: null,
    });
    expect(resolveCandidateInstant(c, "Asia/Tokyo")).toBe("2026-08-23T01:00:39.000Z");
    expect(resolveCandidateInstant(c, "UTC")).toBe("2026-08-23T10:00:39.000Z");
  });

  it("filename candidates: local needs zone, UTC-based is strong", () => {
    const local = buildTimeCandidates(
      meta({
        filename_datetime_raw: "20260823100039",
        filename_pattern: "img_yyyymmddhhmmss",
        filename_time_basis: "local",
      }),
    )[0];
    expect(local).toMatchObject({
      id: "filename",
      strength: "moderate",
      needsZone: true,
      wall: "2026-08-23T10:00:39",
    });
    const utc = buildTimeCandidates(
      meta({
        filename_datetime_raw: "20260823010039",
        filename_pattern: "pxl_yyyymmdd_hhmmss_utc",
        filename_time_basis: "utc",
      }),
    )[0];
    expect(utc).toMatchObject({ strength: "strong", instant: "2026-08-23T01:00:39.000Z" });
  });

  it("file time is weak and never the default", () => {
    const cs = buildTimeCandidates(meta({ file_last_modified: "2026-09-01T00:00:00.000Z" }));
    expect(cs[0]).toMatchObject({ id: "file_time", strength: "weak" });
    expect(defaultCandidate(cs)).toBeNull();
    const withExif = buildTimeCandidates(
      meta({
        datetime_original_raw: "2026:08:23 10:00:39",
        file_last_modified: "2026-09-01T00:00:00.000Z",
      }),
    );
    expect(defaultCandidate(withExif)?.id).toBe("exif_assumed_zone");
  });

  it("classifies agreement across several media without deciding for the user", () => {
    expect(compareInstants(["2026-08-23T01:00:39Z"])).toBe("single");
    expect(compareInstants(["2026-08-23T01:00:39Z", "2026-08-23T01:00:50Z"])).toBe("same_minute");
    expect(compareInstants(["2026-08-23T01:00:39Z", "2026-08-23T01:30:00Z"])).toBe("within_hour");
    expect(compareInstants(["2026-08-23T01:00:39Z", "2026-08-23T09:00:00Z"])).toBe("same_day");
    expect(compareInstants(["2026-08-23T01:00:39Z", "2026-08-25T01:00:39Z"])).toBe(
      "different_days",
    );
    expect(compareInstants(["2026-08-23T01:00:39Z", null])).toBe("mixed");
  });
});
