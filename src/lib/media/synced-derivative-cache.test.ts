import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DerivativeCacheStore, DERIVATIVE_CACHE_LIMITS } from "./derivative-cache-store";
import { SyncedDerivativeCache, type ListCacheCandidate } from "./synced-derivative-cache";
import { bindingKey, InstallationRuntime } from "../installation/runtime";
import type { NativeMediaContext } from "./native-v2/browser";
import type { ActiveNamespace } from "../queue/db";

const namespace: ActiveNamespace = {
  installation_id: "installation",
  auth_context_id: "context",
  participant_id: "participant",
  binding_id: "binding",
  binding_epoch: 1,
  auth_kind: "permanent",
};
const tag = '"sfn1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"';
const secondTag = '"sfn1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"';
const image = (etag = tag, mime = "image/webp", bytes = new Uint8Array([1, 2, 3])) =>
  new Response(bytes, {
    headers: { "Content-Type": mime, "Content-Length": String(bytes.length), ETag: etag },
  });
const unchanged = (etag = tag, mime = "image/webp") =>
  new Response(null, {
    status: 304,
    headers: { ETag: etag, "Content-Type": mime },
  });
const cleanup: (() => Promise<unknown>)[] = [];
function fixture(
  limits = DERIVATIVE_CACHE_LIMITS,
  name = `derivative-test-${crypto.randomUUID()}`,
) {
  const store = new DerivativeCacheStore(name, limits);
  let active = true;
  const listeners = new Set<(event: "changed" | "revalidate") => void>();
  const runtime = {
    isCurrent: () => active,
    waitForCurrent: async () => active,
    subscribe: (listener: (event: "changed" | "revalidate") => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const cache = new SyncedDerivativeCache(store, runtime);
  const context = {
    token: { namespace, generation: 1 },
    signal: new AbortController().signal,
    assertCurrent() {
      if (!active) throw new Error("inactive");
    },
  } as unknown as NativeMediaContext;
  const load = (
    transport: typeof fetch,
    media = "photo",
    kind: "thumbnail" | "poster" = "thumbnail",
    version = 1,
    accept = "*/*",
  ) => cache.load(context, media, kind, version, { Accept: accept }, transport);
  cleanup.push(async () => {
    cache.dispose();
    await store.delete();
  });
  return {
    cache,
    store,
    context,
    load,
    stop() {
      active = false;
      for (const fn of listeners) fn("changed");
    },
  };
}
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

describe("persisted, currently authorized derivative display", () => {
  it("restores a list match with no GET and rejects the same proof after a separate instance purges it", async () => {
    const first = fixture();
    const transport = vi.fn(async () => image());
    const load = (match?: ListCacheCandidate) =>
      first.cache.load(first.context, "photo", "thumbnail", 1, {}, transport, "observation", {
        match,
      });
    await load();
    const proof = (await first.cache.listCandidates(first.context, new Set(["observation"]))).get(
      "photo",
    );
    expect(proof).toBeDefined();
    transport.mockClear();
    expect(first.cache.ownsUrl(await load(proof))).toBe(true);
    expect(transport).not.toHaveBeenCalled();
    const second = fixture(DERIVATIVE_CACHE_LIMITS, first.store.name);
    await second.cache.activate(namespace);
    await second.cache.invalidate(namespace, "photo", true);
    await expect(load(proof)).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    expect(await first.store.entries.count()).toBe(0);
  });
  it("persists fully received bytes and uses only an authorized bodyless 304 after reopening", async () => {
    const a = fixture();
    const first = vi.fn(async () => image());
    const firstUrl = await a.load(first);
    expect(a.cache.ownsUrl(firstUrl)).toBe(true);
    expect(await a.store.entries.count()).toBe(1);
    const b = fixture(DERIVATIVE_CACHE_LIMITS, a.store.name);
    const headers: Headers[] = [];
    const second = vi.fn(async (_url, init) => {
      headers.push(new Headers(init?.headers));
      return unchanged();
    }) as typeof fetch;
    const result = await b.load(second);
    expect(headers[0].get("if-none-match")).toBe(tag);
    expect(b.cache.ownsUrl(result)).toBe(true);
    expect(second).toHaveBeenCalledOnce();
  });
  it.each(["corrupt bytes", "expired", "missing"])(
    "reauthorizes with an unconditional 200 when %s",
    async (mode) => {
      const x = fixture();
      await x.load(async () => image());
      const entry = (await x.store.entries.toArray())[0];
      if (mode === "missing") await x.store.entries.clear();
      else if (mode === "expired")
        await x.store.entries.update(entry.key, { expires: Date.now() - 1 });
      else
        await x.store.entries.update(entry.key, {
          blob: new Blob(["bad"], { type: "image/webp" }),
        });
      const request = vi.fn(async (_url, init) => {
        expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
        return image(secondTag);
      }) as typeof fetch;
      await x.load(request);
      expect((await x.store.entries.toArray())[0].etag).toBe(secondTag);
    },
  );
  it("uses a fresh authorized 200 if the cache disappeared while awaiting 304", async () => {
    const x = fixture();
    await x.load(async () => image());
    const entered = barrier(),
      released = barrier();
    let requests = 0;
    const transport: typeof fetch = async (_url, init) => {
      if (++requests === 1) {
        expect(new Headers(init?.headers).get("if-none-match")).toBe(tag);
        entered.release();
        await released.promise;
        return unchanged();
      }
      expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
      return image();
    };
    const pending = x.load(transport);
    await entered.promise;
    await x.store.entries.clear();
    released.release();
    expect(x.cache.ownsUrl(await pending)).toBe(true);
    expect(requests).toBe(2);
  });
  it("separates poster, profile, request format and actual MIME, replacing changed representations", async () => {
    const x = fixture();
    await x.load(async () => image());
    for (const [kind, version, accept] of [
      ["poster", 1, "*/*"],
      ["thumbnail", 2, "*/*"],
      ["thumbnail", 1, "image/jpeg"],
    ] as const) {
      await x.load(
        async (_url, init) => {
          expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
          return image(secondTag, "image/jpeg");
        },
        "photo",
        kind,
        version,
        accept,
      );
    }
    await x.load(async (_url, init) => {
      expect(new Headers(init?.headers).get("if-none-match")).toBe(tag);
      return image(secondTag, "image/jpeg");
    });
    const same = await x.store.entries
      .filter((e) => e.kind === "thumbnail" && e.version === 1 && e.accept === "*/*")
      .first();
    expect(same?.mime).toBe("image/jpeg");
    expect(await x.store.entries.count()).toBe(4);
  });
  it.each([401, 403, 404, 503, "offline"] as const)(
    "never falls back after %s, revokes the target and keeps the sibling",
    async (status) => {
      const x = fixture();
      const target = await x.load(async () => image());
      const sibling = await x.load(async () => image(), "sibling");
      const transport = vi.fn(async () => {
        if (status === "offline") throw new TypeError("offline");
        return new Response(null, { status });
      });
      await expect(x.load(transport)).rejects.toThrow();
      expect(transport).toHaveBeenCalledOnce();
      expect(x.cache.ownsUrl(target)).toBe(false);
      expect(x.cache.ownsUrl(sibling)).toBe(true);
      expect((await x.store.entries.toArray()).map((e) => e.media)).toEqual(["sibling"]);
    },
  );
  it.each([200, 304])(
    "blocks late %s responses and resaves after a target delete fence; allows verified not_registered",
    async (status) => {
      const x = fixture();
      await x.load(async () => image());
      const entered = barrier(),
        released = barrier();
      const pending = x.load(async () => {
        entered.release();
        await released.promise;
        return status === 200 ? image() : unchanged();
      });
      await entered.promise;
      await x.cache.invalidate(namespace, "photo", true);
      released.release();
      await expect(pending).rejects.toThrow();
      expect(await x.store.entries.count()).toBe(0);
      await expect(x.load(async () => image())).rejects.toThrow();
      await x.cache.allow(namespace, "photo");
      expect(x.cache.ownsUrl(await x.load(async () => image()))).toBe(true);
    },
  );
  it("enforces another instance's committed IDB purge even before its notification arrives", async () => {
    const a = fixture();
    await a.load(async () => image());
    const b = fixture(DERIVATIVE_CACHE_LIMITS, a.store.name);
    const entered = barrier(),
      released = barrier();
    const pending = a.load(async () => {
      entered.release();
      await released.promise;
      return image();
    });
    await entered.promise;
    await b.cache.invalidate(namespace, "photo", true);
    released.release();
    await expect(pending).rejects.toThrow();
    expect(await a.store.entries.count()).toBe(0);
    expect((await a.store.begin(bindingKey(namespace), "photo")).blocked).toBe(true);
    const transport = vi.fn(async () => image());
    await expect(a.load(transport)).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    await a.cache.allow(namespace, "photo");
    expect(a.cache.ownsUrl(await a.load(transport))).toBe(true);
  });
  it("revokes URLs, clears old binding bytes and rejects a response after logout", async () => {
    const x = fixture();
    const old = await x.load(async () => image());
    const entered = barrier(),
      released = barrier();
    const pending = x.load(async () => {
      entered.release();
      await released.promise;
      return image();
    });
    await entered.promise;
    x.stop();
    await x.cache.clearAll();
    released.release();
    await expect(pending).rejects.toThrow();
    expect(x.cache.ownsUrl(old)).toBe(false);
    expect(await x.store.entries.count()).toBe(0);
  });
  it("clears a previous account/binding on activation, preserving neither bytes nor its validator", async () => {
    const x = fixture();
    await x.load(async () => image());
    const other = { ...namespace, auth_context_id: "other", binding_id: "other" };
    await x.cache.activate(other);
    expect(await x.store.entries.count()).toBe(0);
    expect(await x.store.fences.where("scope").equals(bindingKey(namespace)).count()).toBe(0);
  });
  it("bounds persistent bytes and LRU entries, and treats quota failure as optional storage", async () => {
    const x = fixture({ bytes: 6, entries: 2, imageBytes: 3, lifetime: 10000 });
    for (const media of ["a", "b", "c"]) await x.load(async () => image(), media);
    expect((await x.store.entries.toArray()).map((e) => e.media).sort()).toEqual(["b", "c"]);
    vi.spyOn(x.store, "save").mockRejectedValue(new DOMException("quota", "QuotaExceededError"));
    expect(x.cache.ownsUrl(await x.load(async () => image(), "d"))).toBe(true);
    expect(await x.store.entries.count()).toBe(2);
  });
  it("does not save a partial response and only commits completely received bytes", async () => {
    const x = fixture(),
      entered = barrier(),
      released = barrier();
    let part = 0;
    const pending = x.load(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                if (part++ === 0) {
                  controller.enqueue(new Uint8Array([1, 2, 3]));
                  return;
                }
                entered.release();
                await released.promise;
                controller.enqueue(new Uint8Array([4, 5, 6]));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Content-Type": "image/webp", "Content-Length": "6", ETag: tag } },
        ),
    );
    await entered.promise;
    expect(await x.store.entries.count()).toBe(0);
    released.release();
    expect(x.cache.ownsUrl(await pending)).toBe(true);
    expect((await x.store.entries.toArray())[0].size).toBe(6);
  });
  it("purges a target missing from a fresh authorized observation list and rejects its late response", async () => {
    const x = fixture();
    const old = await x.load(async () => image());
    const sibling = await x.load(async () => image(), "sibling");
    const entered = barrier(),
      released = barrier();
    const pending = x.load(async () => {
      entered.release();
      await released.promise;
      return unchanged();
    });
    await entered.promise;
    await x.cache.reconcileObservation(namespace, "", ["sibling"]);
    released.release();
    await expect(pending).rejects.toThrow();
    expect(x.cache.ownsUrl(old)).toBe(false);
    expect(x.cache.ownsUrl(sibling)).toBe(true);
    expect((await x.store.entries.toArray()).map((e) => e.media)).toEqual(["sibling"]);
  });
  it("keeps a durable pending-delete fence after reopening until positive not_registered releases it", async () => {
    const a = fixture();
    await a.load(async () => image());
    await a.cache.invalidate(namespace, "photo", true);
    const b = fixture(DERIVATIVE_CACHE_LIMITS, a.store.name);
    const transport = vi.fn(async () => image());
    await expect(b.load(transport)).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    const before = b.cache.retrySnapshot(bindingKey(namespace), "photo");
    await b.cache.allow(namespace, "photo");
    expect(b.cache.retrySnapshot(bindingKey(namespace), "photo")).toBeGreaterThan(before);
    expect(b.cache.ownsUrl(await b.load(transport))).toBe(true);
  });
  it("does not schedule automatic retries on a denial and drops persisted validators when the feature is off", async () => {
    const x = fixture();
    await x.load(async () => image());
    const revision = x.cache.retrySnapshot(bindingKey(namespace), "photo");
    await x.cache.deny(namespace, "photo");
    expect(x.cache.retrySnapshot(bindingKey(namespace), "photo")).toBe(revision);
    await x.load(async () => image());
    const response = image();
    response.headers.delete("etag");
    expect(x.cache.ownsUrl(await x.load(async () => response))).toBe(true);
    expect(await x.store.entries.count()).toBe(0);
  });
  it("retains bytes through actual same-binding pathname revalidation but revokes its earlier URL", async () => {
    const runtime = new InstallationRuntime({
      createChannel: () => ({ onmessage: null, postMessage() {}, close() {} }),
      requestLock: async (_name, _mode, work) => work(),
    });
    runtime.activate(namespace);
    const token = runtime.capture(namespace)!;
    const store = new DerivativeCacheStore(`runtime-cache-${crypto.randomUUID()}`);
    const cache = new SyncedDerivativeCache(store, runtime);
    cleanup.push(async () => {
      cache.dispose();
      await store.delete();
    });
    const context = {
      token,
      signal: new AbortController().signal,
      assertCurrent() {
        if (!runtime.isCurrent(token)) throw new Error("inactive");
      },
    } as unknown as NativeMediaContext;
    const old = await cache.load(context, "photo", "thumbnail", 1, {}, async () => image());
    const ticket = runtime.beginRevalidation();
    expect(cache.ownsUrl(old)).toBe(false);
    expect(await store.entries.count()).toBe(1);
    await runtime.revalidate(ticket, namespace.installation_id, async () => namespace);
    const transport = vi.fn(async (_url, init) => {
      expect(new Headers(init?.headers).get("if-none-match")).toBe(tag);
      return unchanged();
    });
    expect(cache.ownsUrl(await cache.load(context, "photo", "thumbnail", 1, {}, transport))).toBe(
      true,
    );
    expect(await store.entries.count()).toBe(1);
  });
});
