import { describe, expect, it } from "vitest";
import { parseFilenameDatetime } from "./filename-patterns";

describe("parseFilenameDatetime", () => {
  it("recognises the OPPO IMGyyyymmddhhmmss pattern seen on the real device", () => {
    expect(parseFilenameDatetime("IMG20260823100039.jpg")).toEqual({
      pattern: "img_yyyymmddhhmmss",
      basis: "local",
      raw: "20260823100039",
      wall: "2026-08-23T10:00:39",
    });
  });

  it("recognises IMG_/VID_ underscore, Pixel PXL_ (UTC) and screenshot patterns", () => {
    expect(parseFilenameDatetime("VID_20260823_100039.mp4")?.pattern).toBe("img_yyyymmdd_hhmmss");
    const pxl = parseFilenameDatetime("PXL_20260823_010039123.jpg");
    expect(pxl).toMatchObject({
      pattern: "pxl_yyyymmdd_hhmmss_utc",
      basis: "utc",
      wall: "2026-08-23T01:00:39",
    });
    expect(parseFilenameDatetime("Screenshot_20260908-093412.png")?.wall).toBe(
      "2026-09-08T09:34:12",
    );
    expect(parseFilenameDatetime("/sdcard/DCIM/2026-08-23 10.00.39.jpg")?.wall).toBe(
      "2026-08-23T10:00:39",
    );
  });

  it("rejects names without a plausible timestamp", () => {
    expect(parseFilenameDatetime("DSC_0001.JPG")).toBeNull();
    expect(parseFilenameDatetime("IMG20261345990039.jpg")).toBeNull();
    expect(parseFilenameDatetime("photo.jpg")).toBeNull();
    expect(parseFilenameDatetime(null)).toBeNull();
  });
});
