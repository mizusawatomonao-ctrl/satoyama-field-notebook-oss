import { describe, expect, it } from "vitest";
import { buildDerivativeStoragePath } from "./derivatives";

const ownerId = "11111111-1111-4111-8111-111111111111";
const observationId = "22222222-2222-4222-8222-222222222222";
const mediaAssetId = "33333333-3333-4333-8333-333333333333";

describe("buildDerivativeStoragePath", () => {
  it("builds the deterministic versioned WebP key under the owner folder", () => {
    expect(buildDerivativeStoragePath(ownerId, observationId, mediaAssetId, 1, "preview")).toBe(
      `${ownerId}/observations/${observationId}/derived/${mediaAssetId}/v1/preview.webp`,
    );
  });

  it("uses distinct stable keys for each supported kind and recipe version", () => {
    const preview = buildDerivativeStoragePath(ownerId, observationId, mediaAssetId, 1, "preview");
    const thumbnail = buildDerivativeStoragePath(
      ownerId,
      observationId,
      mediaAssetId,
      1,
      "thumbnail",
    );
    const nextVersion = buildDerivativeStoragePath(
      ownerId,
      observationId,
      mediaAssetId,
      2,
      "preview",
    );

    expect(new Set([preview, thumbnail, nextVersion])).toHaveLength(3);
    expect(preview.split("/", 1)).toEqual([ownerId]);
  });

  it.each(["invalid", "", "PREVIEW"])('rejects unsupported kind "%s"', (kind) => {
    expect(() => buildDerivativeStoragePath(ownerId, observationId, mediaAssetId, 1, kind)).toThrow(
      "Unsupported media derivative kind.",
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid profile version %s",
    (version) => {
      expect(() =>
        buildDerivativeStoragePath(ownerId, observationId, mediaAssetId, version, "poster"),
      ).toThrow("Media derivative profile version must be a positive integer.");
    },
  );
});
