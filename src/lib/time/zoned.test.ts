import { describe, expect, it } from "vitest";
import { formatInstant, instantToWallTime, isValidTimeZone, wallTimeToInstant } from "./zoned";

describe("wallTimeToInstant", () => {
  it("interprets the wall time in the given zone, not the server zone", () => {
    expect(wallTimeToInstant("2026-09-08T09:00", "Asia/Tokyo")?.toISOString()).toBe(
      "2026-09-08T00:00:00.000Z",
    );
    expect(wallTimeToInstant("2026-09-08T09:00", "UTC")?.toISOString()).toBe(
      "2026-09-08T09:00:00.000Z",
    );
    expect(wallTimeToInstant("2026-09-08T09:00", "America/Los_Angeles")?.toISOString()).toBe(
      "2026-09-08T16:00:00.000Z",
    );
  });

  it("handles DST on both sides of a transition", () => {
    expect(wallTimeToInstant("2026-01-15T12:00", "Europe/Berlin")?.toISOString()).toBe(
      "2026-01-15T11:00:00.000Z",
    );
    expect(wallTimeToInstant("2026-07-15T12:00", "Europe/Berlin")?.toISOString()).toBe(
      "2026-07-15T10:00:00.000Z",
    );
  });

  it("accepts optional seconds and rejects garbage", () => {
    expect(wallTimeToInstant("2026-09-08T09:00:30", "Asia/Tokyo")?.toISOString()).toBe(
      "2026-09-08T00:00:30.000Z",
    );
    expect(wallTimeToInstant("2026-09-08", "Asia/Tokyo")).toBeNull();
    expect(wallTimeToInstant("2026-09-08T09:00", "Mars/Olympus")).toBeNull();
    expect(wallTimeToInstant("2026-13-40T09:00", "Asia/Tokyo")).toBeNull();
  });
});

describe("instantToWallTime / formatInstant", () => {
  it("round-trips through the zone", () => {
    const instant = "2026-09-08T00:00:00.000Z";
    expect(instantToWallTime(instant, "Asia/Tokyo")).toBe("2026-09-08T09:00");
    expect(
      wallTimeToInstant(instantToWallTime(instant, "Asia/Tokyo"), "Asia/Tokyo")?.toISOString(),
    ).toBe(instant);
    expect(formatInstant(instant, "Asia/Tokyo")).toBe("2026-09-08 09:00 (Asia/Tokyo)");
    expect(formatInstant(instant, "Asia/Tokyo", false)).toBe("2026-09-08 09:00");
    expect(formatInstant("2026-08-23T01:00:39Z", "Asia/Tokyo", true, true)).toBe(
      "2026-08-23 10:00:39 (Asia/Tokyo)",
    );
  });

  it("validates zones", () => {
    expect(isValidTimeZone("Asia/Tokyo")).toBe(true);
    expect(isValidTimeZone("Nope/Nowhere")).toBe(false);
  });
});
