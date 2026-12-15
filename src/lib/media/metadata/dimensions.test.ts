import { beforeEach, describe, expect, it, vi } from "vitest";
import { dimensionFromTag, normalizeExtractionDimensions, positiveDimension } from "./dimensions";
import { extractFromBuffer } from "./extract";

const load = vi.hoisted(() => vi.fn<() => Record<string, unknown>>());
vi.mock("exifreader", () => ({ load }));
beforeEach(() => load.mockReturnValue({}));

const extract = () =>
  extractFromBuffer({ buffer: new ArrayBuffer(0), filename: null, lastModified: null });

describe("dimension candidates", () => {
  it.each([
    0,
    -0,
    -1,
    0.5,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "",
    " ",
    "12pixels",
    "12.5",
    "12junk",
    "1e3",
    "0x10",
    null,
    undefined,
    true,
    [NaN],
    [Infinity],
    [1, 2],
    [[1, 2]],
    [],
  ])("rejects unusable candidate %j before falling back", async (value) => {
    // A valid-looking description must never hide an invalid raw value.
    expect(dimensionFromTag({ value, description: "malformed" })).toBeNull();
    load.mockReturnValue({
      exif: { PixelXDimension: { value }, PixelYDimension: { value } },
      file: { "Image Width": { value: 640 }, "Image Height": { value: 480 } },
    });
    const meta = await extract();
    expect([meta.exif_width, meta.exif_height]).toEqual([640, 480]);
  });

  it.each([1, 3456, [3456], "3456", ["3456"], " 3456 "])(
    "accepts a complete positive integer %j",
    (value) => {
      expect(dimensionFromTag({ value })).toBe(value === 1 ? 1 : 3456);
    },
  );

  it("accepts a complete description only when the value is absent", () => {
    expect(dimensionFromTag({ description: "3456" })).toBe(3456);
    expect(dimensionFromTag({ value: 1.5, description: "2" })).toBeNull();
    expect(dimensionFromTag({ value: 0, description: "640" })).toBeNull();
    expect(dimensionFromTag({ description: "640px" })).toBeNull();
  });

  it("valid EXIF wins over different file-header dimensions", async () => {
    load.mockReturnValue({
      exif: { PixelXDimension: { value: [3456] }, PixelYDimension: { value: 4608 } },
      file: { "Image Width": { value: 640 }, "Image Height": { value: 480 } },
    });
    const meta = await extract();
    expect([meta.exif_width, meta.exif_height]).toEqual([3456, 4608]);
  });

  it("validates each dimension independently and returns null when neither candidate is usable", async () => {
    load.mockReturnValue({
      exif: { PixelXDimension: { value: 200 }, PixelYDimension: { value: -1, description: "-1" } },
      file: { "Image Width": { value: 100 }, "Image Height": { value: 0 } },
    });
    const meta = await extract();
    expect([meta.exif_width, meta.exif_height]).toEqual([200, null]);
    expect(meta.raw_tags.PixelYDimension).toBe("-1");
  });
});

describe("outbound legacy dimension projections", () => {
  it.each([
    0,
    -1,
    0.5,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "12",
    "12junk",
    "",
    undefined,
  ])("normalizes only unusable dimensions %j in a copy", async (value) => {
    const original = Object.freeze({
      ...(await extract()),
      exif_width: value as number,
      exif_height: value as number,
      // Other invalid fields must still reach server validation, unchanged.
      orientation: 99,
      raw_tags: Object.freeze({ PixelXDimension: "0", PixelYDimension: "-1" }),
    });
    const outbound = normalizeExtractionDimensions(original)!;
    expect(outbound).not.toBe(original);
    expect(outbound).toEqual({ ...original, exif_width: null, exif_height: null });
    expect(outbound.raw_tags).toBe(original.raw_tags);
    expect(original.exif_width).toBe(value);
    expect(original.exif_height).toBe(value);
    expect(positiveDimension(value)).toBeNull();
  });

  it("preserves valid existing projections, explicit unknowns and absent extraction", async () => {
    for (const dimensions of [
      { exif_width: 3456, exif_height: 4608 },
      { exif_width: null, exif_height: null },
    ]) {
      const original = Object.freeze({ ...(await extract()), ...dimensions });
      expect(normalizeExtractionDimensions(original)).toEqual(original);
    }
    expect(normalizeExtractionDimensions(null)).toBeNull();
    expect(normalizeExtractionDimensions(undefined)).toBeNull();
  });
});
