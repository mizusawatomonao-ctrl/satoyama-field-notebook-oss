import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createDerivativeValidator, configuredDerivativeValidator } from "./derivative-validator";
import {
  deliver,
  selectMedia,
  type DeliveryDependencies,
  type Identity,
  type Selection,
} from "./protocol";
import { createStoragePreparer } from "./storage";

const id = "10000000-0000-4000-8000-000000000001";
const identity: Identity = {
  subject: id,
  binding: "full-binding",
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00Z",
};
const object = {
  request_id: id,
  storage_bucket: "v2-media",
  storage_path: "owner/registered/thumbnail.webp",
};
const selection: Selection = { media: id, objectClass: "thumbnail", version: 1, range: null };
const signer = createDerivativeValidator("synthetic-server-secret");
const req = (etag?: string, kind = "thumbnail", range?: string) =>
  new Request(
    `https://app.test/api/media/${id}/delivery?class=${kind}${kind === "original" ? "" : "&version=1"}`,
    { headers: { ...(etag ? { "If-None-Match": etag } : {}), ...(range ? { Range: range } : {}) } },
  );
function image(mime = "image/webp", etag = '"storage-version-a"') {
  return new Response(new Uint8Array([1, 2, 3]), {
    headers: { "Content-Type": mime, "Content-Length": "3", ETag: etag },
  });
}
function fixture(finalize = async () => {}) {
  const read = vi.fn(),
    cancel = vi.fn();
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          read();
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    { headers: image().headers },
  );
  const events: string[] = [];
  const deps: DeliveryDependencies = {
    verify: vi.fn(async () => {
      events.push("verify");
      return identity;
    }),
    accountActive: async () => {},
    db: {
      resolve: vi.fn(async () => {
        events.push("resolve");
        return object;
      }),
      finalize: vi.fn(async () => {
        await finalize();
        events.push("final-commit");
      }),
      discard: vi.fn(async () => {}),
    },
    prepare: vi.fn(async () => {
      events.push("prepare");
      return response;
    }),
    register: () => () => {},
    validator: signer,
  };
  return { deps, read, cancel, events };
}

describe("authorized registered derivative validators", () => {
  it("defaults OFF without credentials and requires an explicit server-only enablement", () => {
    for (const flag of [undefined, "", "false", "TRUE", "1"])
      expect(
        configuredDerivativeValidator({ MEDIA_DERIVATIVE_CACHE_ENABLED: flag }),
      ).toBeUndefined();
    expect(() =>
      configuredDerivativeValidator({ MEDIA_DERIVATIVE_CACHE_ENABLED: "true" }),
    ).toThrow();
    expect(
      configuredDerivativeValidator({
        MEDIA_DERIVATIVE_CACHE_ENABLED: "true",
        MEDIA_DELIVERY_STORAGE_KEY: "synthetic",
      }),
    ).toBeTypeOf("function");
  });
  it("issues an opaque, subject/binding/target/version/format-specific token", () => {
    const tag = signer(identity, object, selection, image())!;
    expect(tag).toMatch(/^"sfn1-[\w-]{43}"$/);
    expect(tag).not.toContain("storage");
    expect(signer(identity, object, selection, image())).toBe(tag);
    for (const changed of [
      signer({ ...identity, subject: "other" }, object, selection, image()),
      signer({ ...identity, binding: "other" }, object, selection, image()),
      signer(identity, { ...object, storage_path: "other/path" }, selection, image()),
      signer(identity, object, { ...selection, media: "other" }, image()),
      signer(identity, object, { ...selection, objectClass: "poster" }, image()),
      signer(identity, object, { ...selection, version: 2 }, image()),
      signer(identity, object, selection, image("image/jpeg")),
      signer(identity, object, selection, image("image/webp", '"storage-version-b"')),
    ])
      expect(changed).not.toBe(tag);
    expect(signer(identity, object, selection, image("image/webp", 'W/"weak"'))).toBeNull();
    expect(signer(identity, object, selection, image("video/mp4"))).toBeNull();
  });
  it.each(["original", "preview"])("never opts %s or Range into conditional reuse", (kind) => {
    const tag = signer(identity, object, selection, image())!;
    expect(() => selectMedia(req(tag, kind), id)).toThrow();
    expect(() => selectMedia(req(tag, "thumbnail", "bytes=0-1"), id)).toThrow();
    expect(signer(identity, object, { ...selection, range: "bytes=0-1" }, image())).toBeNull();
  });
  it("returns a bodyless 304 only after acknowledged final authorization, without pulling prepared bytes", async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const x = fixture(async () => {
      enter();
      await gate;
    });
    const pending = deliver(req(signer(identity, object, selection, image())!), id, x.deps);
    await entered;
    expect(x.read).not.toHaveBeenCalled();
    expect(x.events).toEqual(["verify", "resolve", "prepare", "verify"]);
    release();
    const result = await pending;
    expect(result.status).toBe(304);
    expect(result.body).toBeNull();
    expect((await result.arrayBuffer()).byteLength).toBe(0);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(result.headers.has("content-length")).toBe(false);
    expect(x.events.at(-1)).toBe("final-commit");
    expect(x.read).not.toHaveBeenCalled();
    expect(x.cancel).toHaveBeenCalledOnce();
  });
  it.each(["scope/delete denial", "lost COMMIT acknowledgement"])(
    "never emits a validator/304 on %s",
    async () => {
      const x = fixture(async () => {
        throw new Error("protected detail");
      });
      const result = await deliver(req(signer(identity, object, selection, image())!), id, x.deps);
      expect(result.status).toBe(503);
      expect(result.headers.has("etag")).toBe(false);
      expect(await result.text()).toBe("");
      expect(x.read).not.toHaveBeenCalled();
    },
  );
  it("returns current authorized bytes and a new validator when the source changes", async () => {
    const x = fixture();
    const result = await deliver(
      req(signer(identity, object, selection, image("image/webp", '"old"'))!),
      id,
      x.deps,
    );
    expect(result.status).toBe(200);
    expect(result.headers.get("etag")).toBe(signer(identity, object, selection, image()));
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });
  it("checks a fresh Storage validator rather than the server's warm byte cache on conditional GET", async () => {
    const transport = vi.fn(async () => image());
    const prepare = createStoragePreparer(
      "http://127.0.0.1:55321",
      "synthetic-key",
      transport,
      true,
    );
    await (await prepare(object, selection, AbortSignal.timeout(5000))).arrayBuffer();
    const cached = await prepare(object, selection, AbortSignal.timeout(5000));
    expect(cached.headers.get("etag")).toBe('"storage-version-a"');
    await cached.arrayBuffer();
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockImplementation(async () => image("image/webp", '"storage-version-b"'));
    const fresh = await prepare(
      object,
      { ...selection, ifNoneMatch: '"sfn1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' },
      AbortSignal.timeout(5000),
    );
    expect(fresh.headers.get("etag")).toBe('"storage-version-b"');
    await fresh.arrayBuffer();
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
