import { describe, expect, it } from "vitest";
import { distanceMetres, formatDistance } from "./distance";

describe("distanceMetres", () => {
  it("is zero for identical points and ~111 km per degree of latitude", () => {
    expect(distanceMetres({ lat: 35.85, lon: 139.32 }, { lat: 35.85, lon: 139.32 })).toBe(0);
    const d = distanceMetres({ lat: 35, lon: 139 }, { lat: 36, lon: 139 });
    expect(d).toBeGreaterThan(110_000);
    expect(d).toBeLessThan(112_000);
  });
  it("formats metres and kilometres", () => {
    expect(formatDistance(123.4)).toBe("123 m");
    expect(formatDistance(2345)).toBe("2.3 km");
  });
});
