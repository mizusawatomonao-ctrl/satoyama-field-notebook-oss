import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IMAGE_DERIVATIVE_PROFILES,
  generateImageDerivatives,
  generateLocalPhotoThumbnail,
  imageDerivativeDimensions,
} from "./image-derivatives";

interface FakeCanvas {
  width: number;
  height: number;
  getContext: ReturnType<typeof vi.fn>;
  toBlob: ReturnType<typeof vi.fn>;
}

function installBrowser(
  options: {
    bitmap?: { width: number; height: number; close: ReturnType<typeof vi.fn> };
    decodeError?: Error;
    blobForCanvas?: (type: string) => Blob | null;
  } = {},
) {
  const bitmap = options.bitmap ?? { width: 800, height: 600, close: vi.fn() };
  const drawImage = vi.fn();
  const canvases: FakeCanvas[] = [];
  const createImageBitmap = options.decodeError
    ? vi.fn().mockRejectedValue(options.decodeError)
    : vi.fn().mockResolvedValue(bitmap);

  vi.stubGlobal("window", {});
  vi.stubGlobal("createImageBitmap", createImageBitmap);
  vi.stubGlobal("document", {
    createElement: vi.fn(() => {
      const canvas: FakeCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn(() => ({
          drawImage,
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "low",
        })),
        toBlob: vi.fn((callback: (blob: Blob | null) => void, type: string) => {
          callback(options.blobForCanvas?.(type) ?? new Blob(["webp"], { type }));
        }),
      };
      canvases.push(canvas);
      return canvas;
    }),
  });

  return { bitmap, canvases, createImageBitmap, drawImage };
}

afterEach(() => vi.unstubAllGlobals());

describe("imageDerivativeDimensions", () => {
  it("fits landscape previews without cropping", () => {
    expect(imageDerivativeDimensions({ width: 3200, height: 1800 }, 1600)).toEqual({
      width: 1600,
      height: 900,
    });
  });

  it("fits portrait previews without cropping", () => {
    expect(imageDerivativeDimensions({ width: 1800, height: 3200 }, 1600)).toEqual({
      width: 900,
      height: 1600,
    });
  });

  it("calculates thumbnails and never upscales", () => {
    expect(imageDerivativeDimensions({ width: 800, height: 600 }, 480)).toEqual({
      width: 480,
      height: 360,
    });
    expect(imageDerivativeDimensions({ width: 300, height: 200 }, 480)).toEqual({
      width: 300,
      height: 200,
    });
  });
});

describe("image derivative v1 profiles", () => {
  it("defines the accepted WebP recipes", () => {
    expect(IMAGE_DERIVATIVE_PROFILES.preview).toMatchObject({
      kind: "preview",
      profileVersion: 1,
      maxLongEdge: 1600,
      mimeType: "image/webp",
      quality: 0.78,
    });
    expect(IMAGE_DERIVATIVE_PROFILES.thumbnail).toMatchObject({
      kind: "thumbnail",
      profileVersion: 1,
      maxLongEdge: 480,
      mimeType: "image/webp",
      quality: 0.68,
    });
  });
});

describe("generateImageDerivatives", () => {
  it("fails explicitly instead of using browser APIs during server rendering", async () => {
    await expect(generateImageDerivatives(new Blob(["source"]))).rejects.toEqual(
      expect.objectContaining({ code: "BROWSER_UNAVAILABLE" }),
    );
  });

  it("generates preview and thumbnail sequentially from one decoded original", async () => {
    const { bitmap, canvases, createImageBitmap, drawImage } = installBrowser();
    const original = new Blob(["original evidence"], { type: "image/jpeg" });

    const derivatives = await generateImageDerivatives(original);

    expect(createImageBitmap).toHaveBeenCalledTimes(1);
    expect(createImageBitmap).toHaveBeenCalledWith(original, { imageOrientation: "from-image" });
    expect(derivatives).toEqual([
      expect.objectContaining({
        kind: "preview",
        profileVersion: 1,
        mimeType: "image/webp",
        width: 800,
        height: 600,
        byteSize: 4,
      }),
      expect.objectContaining({
        kind: "thumbnail",
        profileVersion: 1,
        mimeType: "image/webp",
        width: 480,
        height: 360,
        byteSize: 4,
      }),
    ]);
    expect(drawImage).toHaveBeenNthCalledWith(1, bitmap, 0, 0, 800, 600);
    expect(drawImage).toHaveBeenNthCalledWith(2, bitmap, 0, 0, 480, 360);
    expect(canvases).toHaveLength(2);
    expect(canvases.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it("leaves the original Blob untouched and returns a distinct WebP Blob", async () => {
    installBrowser();
    const original = new Blob(["original evidence"], { type: "image/jpeg" });
    const originalSize = original.size;

    const [preview] = await generateImageDerivatives(original, ["preview"]);

    expect(original.type).toBe("image/jpeg");
    expect(original.size).toBe(originalSize);
    await expect(original.text()).resolves.toBe("original evidence");
    expect(preview.blob).not.toBe(original);
    expect(preview.blob.type).toBe("image/webp");
  });

  it("isolates decode failure with a typed error", async () => {
    installBrowser({ decodeError: new Error("unsupported image") });

    await expect(
      generateImageDerivatives(new Blob(["heic"], { type: "image/heic" })),
    ).rejects.toEqual(expect.objectContaining({ code: "DECODE_FAILED" }));
  });

  it("isolates unsupported WebP encoding and still closes the bitmap", async () => {
    const { bitmap } = installBrowser({
      blobForCanvas: () => new Blob(["png"], { type: "image/png" }),
    });

    await expect(generateImageDerivatives(new Blob(["source"]), ["preview"])).rejects.toEqual(
      expect.objectContaining({ code: "ENCODE_FAILED" }),
    );
    expect(bitmap.close).toHaveBeenCalledOnce();
  });
});

it("encodes a local thumbnail as JPEG without requiring Canvas WebP support", async () => {
  const { bitmap, drawImage, canvases } = installBrowser({
    blobForCanvas: (type) =>
      new Blob(["data"], { type: type === "image/webp" ? "image/png" : type }),
  });
  const thumbnail = await generateLocalPhotoThumbnail(new Blob(["photo"], { type: "image/jpeg" }));

  expect(thumbnail.type).toBe("image/jpeg");
  expect(canvases[0].toBlob).toHaveBeenCalledOnce();
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 480, 360);
  expect(bitmap.close).toHaveBeenCalledOnce();
});
