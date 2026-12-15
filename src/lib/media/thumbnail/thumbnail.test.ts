import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { createThumbnailStorage, prepareThumbnail } from "./prepare";
import { ensureThumbnail } from "./service";
import type { ThumbnailSource } from "./contract";

vi.mock("server-only", () => ({}));

const subject = "11111111-1111-4111-8111-111111111111";
const media = "22222222-2222-4222-8222-222222222222";
const observation = "33333333-3333-4333-8333-333333333333";
const reservation = "44444444-4444-4444-8444-444444444444";
const path = `${subject}/observations/${observation}/derived/${media}/v1/thumbnail.webp`;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const signal = new AbortController().signal;
function source(
  bytes: Buffer,
  mime: ThumbnailSource["originalMime"] = "image/jpeg",
): ThumbnailSource {
  return {
    originalPath: `${subject}/native-v2/${reservation}`,
    originalSize: bytes.length,
    originalMime: mime,
    originalSha: digest(bytes),
    thumbnailPath: path,
    ready: false,
  };
}
function response(data: Uint8Array<ArrayBuffer>, mime: string) {
  return new Response(data, {
    headers: { "content-type": mime, "content-length": String(data.byteLength) },
  });
}

describe("native v2 thumbnail generation", () => {
  it("fits JPEG/PNG into the existing thumbnail profile without carrying EXIF metadata", async () => {
    const image = sharp({ create: { width: 900, height: 600, channels: 3, background: "blue" } });
    const jpeg = await image.clone().jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const png = await image.png().toBuffer();
    const rotated = await prepareThumbnail(jpeg, signal);
    expect(rotated.evidence).toMatchObject({
      width: 320,
      height: 480,
      sha256: digest(rotated.data),
    });
    expect(await sharp(rotated.data).metadata()).toMatchObject({
      format: "webp",
      width: 320,
      height: 480,
    });
    expect((await sharp(rotated.data).metadata()).exif).toBeUndefined();
    expect((await prepareThumbnail(png, signal)).evidence).toMatchObject({
      width: 480,
      height: 320,
    });
    await expect(prepareThumbnail(Buffer.from("not an image"), signal)).rejects.toThrow();
  });

  it("verifies the receipt source and reconciles a duplicate immutable write using exact bytes", async () => {
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: "red" } })
      .jpeg()
      .toBuffer();
    const state = source(image);
    const generated = await prepareThumbnail(image, signal);
    const calls: string[] = [];
    const store = createThumbnailStorage(
      "https://project.test",
      "fixture-key",
      async (url, init) => {
        calls.push(String(url));
        if (init?.method === "POST") {
          const h = new Headers(init.headers);
          expect(h.get("x-upsert")).toBe("false");
          expect(JSON.parse(Buffer.from(h.get("x-metadata")!, "base64").toString())).toEqual({
            sha256: generated.evidence.sha256,
          });
          return new Response(null, { status: 409 });
        }
        if (String(url).endsWith(reservation)) return response(new Uint8Array(image), "image/jpeg");
        return response(generated.data, "image/webp");
      },
    );
    await expect(
      store.prepare({ ...state, originalSha: "0".repeat(64) }, signal),
    ).rejects.toThrow();
    await expect(store.prepare(state, signal)).resolves.toEqual(generated);
    await expect(store.store(state, generated, signal)).resolves.toBeUndefined();
    expect(calls.slice(-2)).toEqual([
      `https://project.test/storage/v1/object/v2-media/${path}`,
      `https://project.test/storage/v1/object/authenticated/v2-media/${path}`,
    ]);
    const corrupt = createThumbnailStorage("https://project.test", "fixture-key", async () =>
      response(new Uint8Array(generated.data.length), "image/webp"),
    );
    await expect(corrupt.store(state, generated, signal)).rejects.toThrow();
  });

  function fixture() {
    const original = source(Buffer.from("fixture"));
    const evidence = { size: 1, width: 1, height: 1, sha256: "c".repeat(64) };
    const identity = {
      subject,
      anonymous: false,
      expiresAt: "2099-01-01T00:00:00Z",
      binding: "current-binding",
      authSessionId: reservation,
    };
    const request = () =>
      new Request(`https://app.test/api/media/${media}/thumbnail`, { method: "POST" });
    const deps = {
      verify: vi.fn(async () => identity),
      allowsAccount: vi.fn(() => true),
      db: {
        thumbnailSource: vi.fn(async () => original),
        registerThumbnail: vi.fn(async () => undefined),
      },
      storage: {
        prepare: vi.fn(async () => ({ data: new Uint8Array([42]), evidence })),
        store: vi.fn(async () => undefined),
      },
    };
    return { deps, identity, original, request, evidence };
  }

  it("refuses a verified account outside the owner scope before any DB or Storage work", async () => {
    const { deps, request } = fixture();
    deps.allowsAccount.mockReturnValue(false);
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(404);
    expect(deps.allowsAccount).toHaveBeenCalledWith(subject);
    expect(deps.db.thumbnailSource).not.toHaveBeenCalled();
    expect(deps.storage.prepare).not.toHaveBeenCalled();
    expect(deps.storage.store).not.toHaveBeenCalled();
  });

  it("accepts an empty Node-style body stream and rejects a nonempty body before authorization", async () => {
    const { deps, original, request } = fixture();
    deps.db.thumbnailSource.mockResolvedValue({ ...original, ready: true });
    const url = request().url;
    const empty = new ReadableStream({ start: (controller) => controller.close() });
    const streamed = new Request(url, {
      method: "POST",
      body: empty,
      duplex: "half",
    } as RequestInit);
    expect((await ensureThumbnail(streamed, media, deps)).status).toBe(204);
    expect(deps.verify).toHaveBeenCalledTimes(1);
    const nonempty = new Request(url, { method: "POST", body: "unexpected" });
    expect((await ensureThumbnail(nonempty, media, deps)).status).toBe(400);
    expect(deps.verify).toHaveBeenCalledTimes(1);
  });

  it("reports a ready derivative without source or Storage writes, and retries only by reauthorizing", async () => {
    const { deps, original, request, evidence } = fixture();
    deps.db.thumbnailSource.mockResolvedValueOnce({ ...original, ready: true });
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(204);
    expect(deps.storage.prepare).not.toHaveBeenCalled();
    deps.db.registerThumbnail.mockRejectedValueOnce(new Error("unknown commit"));
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(404);
    expect(deps.db.registerThumbnail).toHaveBeenCalledTimes(1);
    deps.db.thumbnailSource.mockResolvedValueOnce({ ...original, ready: true });
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(204);
    expect(deps.db.registerThumbnail).toHaveBeenCalledWith(
      expect.anything(),
      media,
      path,
      evidence,
      expect.anything(),
    );
    expect(deps.storage.store).toHaveBeenCalledTimes(1);
  });

  it("refuses denied sources and revoked bindings before Storage write or durable registration", async () => {
    const { deps, identity, request } = fixture();
    deps.db.thumbnailSource.mockRejectedValueOnce(new Error("not authorized"));
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(404);
    expect(deps.storage.prepare).not.toHaveBeenCalled();
    deps.verify
      .mockResolvedValueOnce(identity)
      .mockResolvedValueOnce({ ...identity, binding: "switched" });
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(404);
    expect(deps.storage.store).not.toHaveBeenCalled();
    deps.verify
      .mockResolvedValueOnce(identity)
      .mockResolvedValueOnce(identity)
      .mockRejectedValueOnce(new Error("expired"));
    expect((await ensureThumbnail(request(), media, deps)).status).toBe(404);
    expect(deps.storage.store).toHaveBeenCalledTimes(1);
    expect(deps.db.registerThumbnail).not.toHaveBeenCalled();
  });
});
