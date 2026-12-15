import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { safeWebp } from "./browser";
import { createRetirementStorage, type RetirementManifest } from "./retirement-storage";

vi.mock("server-only", () => ({}));

const storageUrl = "https://example.test";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const signal = new AbortController().signal;
let preview: Buffer;
let thumbnail: Buffer;
let plain: Buffer;

function image(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: "#468652" } });
}

beforeAll(async () => {
  [preview, thumbnail, plain] = await Promise.all([
    image(1600, 1200).withIccProfile("srgb").webp().toBuffer(),
    image(480, 360).withIccProfile("srgb").webp().toBuffer(),
    image(480, 360).webp().toBuffer(),
  ]);
});

function verifyDisplays(
  objects: {
    kind: "preview" | "thumbnail";
    bytes: Buffer;
    width: number;
    height: number;
    contentType?: string;
  }[],
  lineage: RetirementManifest["lineage"] = "legacy",
) {
  const bucket = lineage === "legacy" ? "media" : "v2-media";
  const manifest: RetirementManifest = {
    media: randomUUID(),
    observation: randomUUID(),
    survey: randomUUID(),
    lineage,
    bucket,
    path: "fixture/original.png",
    size: 1,
    sha256: "0".repeat(64),
    mime: "image/png",
    type: "image",
    displays: objects.map(({ kind, bytes, width, height }) => ({
      kind,
      bucket,
      path: `fixture/${kind}.webp`,
      size: bytes.length,
      width,
      height,
    })),
  };
  const transport: typeof fetch = async (url, options) => {
    expect(options?.method ?? "GET").toBe("GET");
    const object = objects.find(
      ({ kind }) =>
        url === `${storageUrl}/storage/v1/object/authenticated/${bucket}/fixture/${kind}.webp`,
    );
    if (!object) throw new Error("unexpected fixture path");
    return new Response(Uint8Array.from(object.bytes), {
      headers: {
        "Content-Type": object.contentType ?? "image/webp",
        "Content-Length": String(object.bytes.length),
      },
    });
  };
  return createRetirementStorage(storageUrl, "fixture-key", transport).displays(manifest, signal);
}

function verifyThumbnail(bytes: Buffer, width = 480, contentType?: string) {
  return verifyDisplays([{ kind: "thumbnail", bytes, width, height: 360, contentType }]);
}

function riff(...chunks: Buffer[]) {
  const bytes = Buffer.concat([thumbnail.subarray(0, 12), ...chunks]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

function thumbnailChunks() {
  expect(thumbnail.toString("ascii", 12, 16)).toBe("VP8X");
  expect(thumbnail.toString("ascii", 30, 34)).toBe("ICCP");
  const size = thumbnail.readUInt32LE(34);
  const end = 38 + size + (size % 2);
  return {
    extended: Buffer.from(thumbnail.subarray(12, 30)),
    profile: Buffer.from(thumbnail.subarray(30, end)),
    frame: thumbnail.subarray(end),
  };
}

describe("C Storage display validation", () => {
  it("accepts legacy ICC preview and thumbnail and hashes the exact Storage bytes", async () => {
    expect(preview.toString("ascii", 30, 34)).toBe("ICCP");
    expect(thumbnail.toString("ascii", 30, 34)).toBe("ICCP");
    await expect(
      verifyDisplays([
        { kind: "preview", bytes: preview, width: 1600, height: 1200 },
        { kind: "thumbnail", bytes: thumbnail, width: 480, height: 360 },
      ]),
    ).resolves.toEqual({ preview: digest(preview), thumbnail: digest(thumbnail) });
  });

  it("keeps ICC rejected by default and for native displays, and keeps accepting plain WebP", async () => {
    expect(safeWebp(thumbnail, 480)).toBe(false);
    const object = { kind: "thumbnail", bytes: thumbnail, width: 480, height: 360 } as const;
    await expect(verifyDisplays([object], "native")).rejects.toThrow("display_unverified");
    await expect(verifyDisplays([{ ...object, bytes: plain }], "native")).resolves.toEqual({
      thumbnail: digest(plain),
    });
    await expect(verifyThumbnail(plain)).resolves.toEqual({ thumbnail: digest(plain) });
  });

  it("still requires the exact decoded dimensions and WebP content type for legacy ICC", async () => {
    await expect(verifyThumbnail(thumbnail, 479)).rejects.toThrow("display_size_changed");
    await expect(verifyThumbnail(thumbnail, 480, "image/png")).rejects.toThrow(
      "storage_representation_changed",
    );
  });

  it.each([
    ["EXIF", 0x08],
    ["XMP ", 0x04],
    ["ANIM", 0x02],
    ["ANMF", 0x02],
  ])("rejects a %s chunk or its flag even when legacy ICC is present", async (tag, flag) => {
    const { extended, profile, frame } = thumbnailChunks();
    const chunk = Buffer.alloc(10);
    chunk.write(tag, "ascii");
    chunk.writeUInt32LE(2, 4);
    await expect(verifyThumbnail(riff(extended, profile, frame, chunk))).rejects.toThrow(
      "display_unverified",
    );
    extended[8] |= flag;
    await expect(verifyThumbnail(riff(extended, profile, frame))).rejects.toThrow(
      "display_unverified",
    );
  });

  it("rejects a missing, unflagged, duplicate or misplaced ICC chunk", async () => {
    const { extended, profile, frame } = thumbnailChunks();
    const unflagged = Buffer.from(extended);
    unflagged[8] &= ~0x20;
    for (const bytes of [
      riff(extended, frame),
      riff(unflagged, profile, frame),
      riff(extended, profile, profile, frame),
      riff(extended, frame, profile),
    ]) {
      await expect(verifyThumbnail(bytes)).rejects.toThrow("display_unverified");
    }
  });

  it.each([
    ["profile size", 0, 1],
    ["profile signature", 36, 0],
    ["tag count", 128, 0xffffffff],
    ["tag length", 140, 0xffffffff],
  ])("rejects an ICC profile with an invalid %s", async (_label, offset, value) => {
    const { extended, profile, frame } = thumbnailChunks();
    profile.writeUInt32BE(value, 8 + offset);
    await expect(verifyThumbnail(riff(extended, profile, frame))).rejects.toThrow(
      "display_unverified",
    );
  });
});
