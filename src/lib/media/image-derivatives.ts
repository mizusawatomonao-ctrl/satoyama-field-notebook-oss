"use client";

import {
  IMAGE_DERIVATIVE_PROFILE_VERSION,
  THUMBNAIL_MAX_EDGE,
  THUMBNAIL_WEBP_QUALITY,
  type MediaDerivativeKind,
} from "./derivatives";

export type ImageDerivativeKind = Extract<MediaDerivativeKind, "preview" | "thumbnail">;
export const IMAGE_DERIVATIVE_KINDS = [
  "preview",
  "thumbnail",
] as const satisfies readonly ImageDerivativeKind[];

export interface ImageDerivativeProfile {
  kind: ImageDerivativeKind;
  profileVersion: number;
  maxLongEdge: number;
  mimeType: "image/webp";
  quality: number;
}

/** The versioned image recipes used by the browser generator. */
export const IMAGE_DERIVATIVE_PROFILES = {
  preview: {
    kind: "preview",
    profileVersion: IMAGE_DERIVATIVE_PROFILE_VERSION,
    maxLongEdge: 1600,
    mimeType: "image/webp",
    quality: 0.78,
  },
  thumbnail: {
    kind: "thumbnail",
    profileVersion: IMAGE_DERIVATIVE_PROFILE_VERSION,
    maxLongEdge: THUMBNAIL_MAX_EDGE,
    mimeType: "image/webp",
    quality: THUMBNAIL_WEBP_QUALITY / 100,
  },
} as const satisfies Record<ImageDerivativeKind, ImageDerivativeProfile>;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface GeneratedImageDerivative extends ImageDimensions {
  kind: ImageDerivativeKind;
  profileVersion: number;
  blob: Blob;
  mimeType: "image/webp";
  byteSize: number;
}

export type ImageDerivativeErrorCode = "BROWSER_UNAVAILABLE" | "DECODE_FAILED" | "ENCODE_FAILED";

/** A typed, non-retryable transformation failure for a future queue layer. */
export class ImageDerivativeError extends Error {
  constructor(
    readonly code: ImageDerivativeErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ImageDerivativeError";
  }
}

export function imageDerivativeProfile(kind: ImageDerivativeKind): ImageDerivativeProfile {
  return IMAGE_DERIVATIVE_PROFILES[kind];
}

/**
 * Fits an image inside a max-long-edge box without cropping or upscaling.
 * Rounding is applied after scaling so the long edge is never larger than its limit.
 */
export function imageDerivativeDimensions(
  source: ImageDimensions,
  maxLongEdge: number,
): ImageDimensions {
  if (
    !Number.isSafeInteger(source.width) ||
    !Number.isSafeInteger(source.height) ||
    source.width < 1 ||
    source.height < 1
  ) {
    throw new RangeError("Source image dimensions must be positive integers.");
  }
  if (!Number.isSafeInteger(maxLongEdge) || maxLongEdge < 1) {
    throw new RangeError("Maximum long edge must be a positive integer.");
  }

  const scale = Math.min(1, maxLongEdge / Math.max(source.width, source.height));
  return {
    width: Math.max(1, Math.round(source.width * scale)),
    height: Math.max(1, Math.round(source.height * scale)),
  };
}

/**
 * Browser-only image generator. It decodes once, then produces requested recipes one at a time.
 * `imageOrientation: "from-image"` asks the browser decoder to apply EXIF orientation before the
 * bitmap is drawn. The generator deliberately performs no additional EXIF rotation.
 */
export async function generateImageDerivatives(
  source: Blob,
  kinds: readonly ImageDerivativeKind[] = IMAGE_DERIVATIVE_KINDS,
): Promise<GeneratedImageDerivative[]> {
  if (kinds.length === 0) return [];
  return withDecodedImage(source, async (bitmap, sourceDimensions) => {
    const derivatives: GeneratedImageDerivative[] = [];
    for (const kind of kinds) {
      const profile = imageDerivativeProfile(kind);
      const dimensions = imageDerivativeDimensions(sourceDimensions, profile.maxLongEdge);
      const blob = await renderDerivative(bitmap, dimensions, profile.mimeType, profile.quality);
      derivatives.push({
        kind: profile.kind,
        profileVersion: profile.profileVersion,
        blob,
        mimeType: profile.mimeType,
        width: dimensions.width,
        height: dimensions.height,
        byteSize: blob.size,
      });
    }
    return derivatives;
  });
}

export function generateLocalPhotoThumbnail(source: Blob): Promise<Blob> {
  return withDecodedImage(source, renderLocalThumbnail);
}

/** JPEG supports local previews in browsers that cannot encode WebP on Canvas. */
export function renderLocalThumbnail(source: CanvasImageSource, sourceDimensions: ImageDimensions) {
  const dimensions = imageDerivativeDimensions(sourceDimensions, THUMBNAIL_MAX_EDGE);
  return renderDerivative(source, dimensions, "image/jpeg", 0.8);
}

async function withDecodedImage<T>(
  source: Blob,
  render: (bitmap: ImageBitmap, dimensions: ImageDimensions) => Promise<T>,
): Promise<T> {
  assertBrowserImageRuntime();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: "from-image" });
  } catch (cause) {
    throw new ImageDerivativeError(
      "DECODE_FAILED",
      "The browser could not decode this image for derivative generation.",
      { cause },
    );
  }

  try {
    const sourceDimensions = { width: bitmap.width, height: bitmap.height };
    try {
      imageDerivativeDimensions(sourceDimensions, 1);
    } catch (cause) {
      throw new ImageDerivativeError(
        "DECODE_FAILED",
        "The browser decoded invalid image dimensions for derivative generation.",
        { cause },
      );
    }

    return await render(bitmap, sourceDimensions);
  } finally {
    bitmap.close();
  }
}

function assertBrowserImageRuntime(): void {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    throw new ImageDerivativeError(
      "BROWSER_UNAVAILABLE",
      "Image derivative generation requires browser image decoding and Canvas APIs.",
    );
  }
}

async function renderDerivative(
  bitmap: CanvasImageSource,
  dimensions: ImageDimensions,
  mimeType: "image/webp" | "image/jpeg",
  quality: number,
): Promise<Blob> {
  let canvas: HTMLCanvasElement | null = null;

  try {
    canvas = document.createElement("canvas");
    canvas.width = dimensions.width;
    canvas.height = dimensions.height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      throw new ImageDerivativeError(
        "ENCODE_FAILED",
        "The browser could not create a canvas for image derivative generation.",
      );
    }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, dimensions.width, dimensions.height);

    // Canvas re-encodes into a fresh Blob; original EXIF and other metadata are not copied.
    const blob = await canvasToBlob(canvas, mimeType, quality);
    if (blob.type !== mimeType) {
      throw new ImageDerivativeError(
        "ENCODE_FAILED",
        "The browser could not encode an image derivative in the requested format.",
      );
    }
    return blob;
  } catch (cause) {
    if (cause instanceof ImageDerivativeError) throw cause;
    throw new ImageDerivativeError(
      "ENCODE_FAILED",
      "The browser could not encode an image derivative in the requested format.",
      { cause },
    );
  } finally {
    // Release each derivative-sized backing store before creating the next one.
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  if (typeof canvas.toBlob !== "function") {
    return Promise.reject(
      new ImageDerivativeError(
        "ENCODE_FAILED",
        "The browser does not support Canvas encoding for image derivatives.",
      ),
    );
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else {
          reject(
            new ImageDerivativeError(
              "ENCODE_FAILED",
              "The browser could not encode an image derivative in the requested format.",
            ),
          );
        }
      },
      type,
      quality,
    );
  });
}
