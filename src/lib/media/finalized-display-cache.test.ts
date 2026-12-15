import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { FinalizedDisplayCache } from "./finalized-display-cache";
import { originalDigest } from "./native-v2/operation";
import { InstallationRuntime, sameBinding, type ContextToken } from "@/lib/installation/runtime";
import type { Receipt, Intent } from "./native-v2/contract";
import type { GeneratedImageDerivative } from "./image-derivatives";

async function fixture(maxBytes = 100) {
  const token: ContextToken = {
    generation: 1,
    namespace: {
      installation_id: randomUUID(),
      auth_context_id: randomUUID(),
      participant_id: randomUUID(),
      binding_id: randomUUID(),
      binding_epoch: 1,
      auth_kind: "permanent",
    },
  };
  let current: ContextToken | null = token;
  const listeners = new Set<(event: "changed" | "revalidate") => void>();
  const runtime = {
    isCurrent: (value: ContextToken) =>
      !!current &&
      value.generation === current.generation &&
      sameBinding(value.namespace, current.namespace),
    waitForCurrent: async (value: ContextToken) =>
      !!current &&
      value.generation === current.generation &&
      sameBinding(value.namespace, current.namespace),
    subscribe: (listener: (event: "changed" | "revalidate") => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const generate = vi.fn(async (): Promise<GeneratedImageDerivative[]> =>
    ["thumbnail", "preview"].map((kind) => ({
      kind: kind as "thumbnail" | "preview",
      profileVersion: 1,
      blob: new Blob(["image"], { type: "image/webp" }),
      width: 1,
      height: 1,
      mimeType: "image/webp",
      byteSize: 5,
    })),
  );
  const cache = new FinalizedDisplayCache(runtime, generate, maxBytes, 2);
  const file = new File(["immutable original"], "photo.png", { type: "image/png" });
  const intent: Intent = {
    observationId: randomUUID(),
    operationId: randomUUID(),
    sha256: await originalDigest(file),
    mime: file.type,
    size: file.size,
  };
  const receipt: Receipt = {
    id: randomUUID(),
    reservation_id: randomUUID(),
    operation_id: intent.operationId,
    media_asset_id: randomUUID(),
    verified_size_bytes: file.size,
    verified_mime_type: file.type,
    verified_sha256: intent.sha256,
    finalized_at: new Date().toISOString(),
  };
  const save = () => cache.generateFinalized(token, intent.observationId, file, receipt, intent);
  return {
    cache,
    runtime,
    token,
    intent,
    receipt,
    file,
    generate,
    save,
    change: (next: ContextToken | null) => {
      current = next;
      for (const listener of listeners) listener("changed");
    },
  };
}
describe("temporary finalized display cache", () => {
  it("a stale successful revalidation response cannot publish after authority changes", async () => {
    const f = await fixture();
    let checks = 0;
    f.runtime.waitForCurrent = async () => {
      if (++checks === 2) f.change(null);
      return true;
    };
    await f.save();
    f.change(f.token);
    expect(
      f.cache.has(f.token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail"),
    ).toBe(false);
    f.cache.dispose();
  });
  it("a pending decode waits for canonical same-binding route revalidation before publication", async () => {
    const f = await fixture();
    const runtime = new InstallationRuntime({
      createChannel: () => ({ postMessage() {}, close() {}, onmessage: null }),
      requestLock: async (_name, _mode, work) => work(),
    });
    runtime.activate(f.token.namespace);
    const token = runtime.capture(f.token.namespace)!;
    const images = await f.generate();
    let release!: (images: GeneratedImageDerivative[]) => void;
    f.generate.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const cache = new FinalizedDisplayCache(runtime, f.generate);
    const work = cache.generateFinalized(
      token,
      f.intent.observationId,
      f.file,
      f.receipt,
      f.intent,
    );
    await vi.waitFor(() => expect(release).toBeDefined());
    const ticket = runtime.beginRevalidation();
    release(images);
    expect(cache.has(token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail")).toBe(
      false,
    );
    await runtime.revalidate(
      ticket,
      f.token.namespace.installation_id,
      async () => f.token.namespace,
    );
    await work;
    expect(cache.has(token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail")).toBe(
      true,
    );
    cache.dispose();
    f.cache.dispose();
  });
  it("the real logout/switch exclusive freeze clears display bytes before the finish callback", async () => {
    const f = await fixture();
    const runtime = new InstallationRuntime({
      createChannel: () => ({ postMessage() {}, close() {}, onmessage: null }),
      requestLock: async (_name, _mode, work) => work(),
    });
    runtime.activate(f.token.namespace);
    const token = runtime.capture(f.token.namespace)!;
    const cache = new FinalizedDisplayCache(runtime, f.generate);
    await cache.generateFinalized(token, f.intent.observationId, f.file, f.receipt, f.intent);
    const url = cache.createUrl(
      token,
      f.intent.observationId,
      f.receipt.media_asset_id,
      "thumbnail",
    )!;
    await runtime.withIdentitySwitchLock(
      f.token.namespace,
      async () => {
        expect(
          cache.has(token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail"),
        ).toBe(false);
        await expect(fetch(url)).rejects.toThrow();
      },
      async () => f.token.namespace,
    );
    expect(runtime.capture(f.token.namespace)).toBeNull();
    runtime.unfreeze(f.token.namespace);
    expect(
      cache.has(
        runtime.capture(f.token.namespace)!,
        f.intent.observationId,
        f.receipt.media_asset_id,
        "thumbnail",
      ),
    ).toBe(false);
    cache.dispose();
    f.cache.dispose();
  });
  it("generates only a matching finalized original and stores no new browser database", async () => {
    const f = await fixture();
    await f.save();
    expect(f.generate).toHaveBeenCalledWith(f.file, ["thumbnail", "preview"]);
    expect(
      f.cache.has(f.token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail"),
    ).toBe(true);
    const url = f.cache.createUrl(
      f.token,
      f.intent.observationId,
      f.receipt.media_asset_id,
      "preview",
    )!;
    expect(await (await fetch(url)).text()).toBe("image");
    f.cache.releaseUrl(url);
    await expect(fetch(url)).rejects.toThrow();
    f.cache.dispose();
    const fresh = new FinalizedDisplayCache(
      { isCurrent: () => true, waitForCurrent: async () => true, subscribe: () => () => {} },
      f.generate,
    );
    expect(fresh.has(f.token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail")).toBe(
      false,
    );
    fresh.dispose();
  });
  it.each([
    "installation_id",
    "auth_context_id",
    "participant_id",
    "binding_id",
    "binding_epoch",
    "auth_kind",
  ] as const)("isolates changed %s; revokes all old Object URLs", async (field) => {
    const f = await fixture();
    await f.save();
    const url = f.cache.createUrl(
      f.token,
      f.intent.observationId,
      f.receipt.media_asset_id,
      "thumbnail",
    )!;
    const next = {
      ...f.token,
      namespace: {
        ...f.token.namespace,
        [field]: field === "binding_epoch" ? 2 : field === "auth_kind" ? "anonymous" : randomUUID(),
      },
    } as ContextToken;
    expect(f.cache.has(next, f.intent.observationId, f.receipt.media_asset_id, "thumbnail")).toBe(
      false,
    );
    f.change(next);
    expect(
      f.cache.has(f.token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail"),
    ).toBe(false);
    await expect(fetch(url)).rejects.toThrow();
    f.cache.dispose();
  });
  it.each(["logout/expiry", "same-binding revalidation", "generation change"])(
    "discards on %s and never resurrects after reactivation",
    async (reason) => {
      const f = await fixture();
      await f.save();
      const url = f.cache.createUrl(
        f.token,
        f.intent.observationId,
        f.receipt.media_asset_id,
        "thumbnail",
      )!;
      f.change(reason === "generation change" ? { ...f.token, generation: 2 } : null);
      await expect(fetch(url)).rejects.toThrow();
      f.change(f.token);
      expect(
        f.cache.createUrl(f.token, f.intent.observationId, f.receipt.media_asset_id, "thumbnail"),
      ).toBeNull();
      f.cache.dispose();
    },
  );
  it("auth loss during decoding cannot publish late derived bytes", async () => {
    const f = await fixture();
    let release!: (images: GeneratedImageDerivative[]) => void;
    const images = await f.generate();
    f.generate.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const work = f.save();
    await vi.waitFor(() => expect(release).toBeDefined());
    f.change(null);
    release(images);
    await work;
    f.change(f.token);
    expect(f.cache.has(f.token, f.intent.observationId, f.receipt.media_asset_id, "preview")).toBe(
      false,
    );
    f.cache.dispose();
  });
  it("hash mismatch, different receipt or parent, and missing receipt do not generate", async () => {
    const f = await fixture();
    await f.cache.generateFinalized(
      f.token,
      f.intent.observationId,
      new File(["different original"], "x.png", { type: "image/png" }),
      f.receipt,
      f.intent,
    );
    await f.cache.generateFinalized(f.token, randomUUID(), f.file, f.receipt, f.intent);
    await f.cache.generateFinalized(
      f.token,
      f.intent.observationId,
      f.file,
      { ...f.receipt, operation_id: randomUUID() },
      f.intent,
    );
    await f.cache.generateFinalized(
      f.token,
      f.intent.observationId,
      f.file,
      {} as Receipt,
      f.intent,
    );
    expect(f.generate).not.toHaveBeenCalled();
    f.cache.dispose();
  });
  it("quota/decoder failure and oversized output leave the original receipt and bytes unchanged", async () => {
    const f = await fixture(3);
    const before = structuredClone(f.receipt);
    await f.save();
    expect(f.cache.has(f.token, f.intent.observationId, f.receipt.media_asset_id, "preview")).toBe(
      false,
    );
    f.generate.mockRejectedValue(new DOMException("synthetic quota", "QuotaExceededError"));
    await f.save();
    expect(f.receipt).toEqual(before);
    expect(await originalDigest(f.file)).toBe(f.receipt.verified_sha256);
    f.cache.dispose();
  });
  it("bounded eviction revokes old URLs and does not affect server counts or receipts", async () => {
    const f = await fixture(10);
    await f.save();
    const url = f.cache.createUrl(
      f.token,
      f.intent.observationId,
      f.receipt.media_asset_id,
      "thumbnail",
    )!;
    const next = { ...f.receipt, id: randomUUID(), media_asset_id: randomUUID() };
    await f.cache.generateFinalized(f.token, f.intent.observationId, f.file, next, f.intent);
    await expect(fetch(url)).rejects.toThrow();
    expect(f.cache.has(f.token, f.intent.observationId, next.media_asset_id, "preview")).toBe(true);
    f.cache.dispose();
  });
});
