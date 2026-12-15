import { describe, expect, it } from "vitest";
import {
  PHOTO_DISPLAY_COOKIE,
  photoDisplayCookie,
  photoDisplayMode,
} from "./photo-display-preference";

describe("photo display preference", () => {
  it.each([
    [undefined, "off"],
    ["off", "off"],
    ["on", "all"],
    ["representative", "representative"],
    ["all", "all"],
    ["invalid", "off"],
  ] as const)("maps cookie %s to %s", (stored, expected) => {
    expect(photoDisplayMode(stored)).toBe(expected);
  });

  it("persists a mode in a browser-local cookie that survives a reload", () => {
    const stored = photoDisplayCookie("representative");
    expect(stored).toContain(`${PHOTO_DISPLAY_COOKIE}=representative`);
    expect(stored).toContain("Max-Age=31536000");
    expect(photoDisplayMode("representative")).toBe("representative");
  });
});
