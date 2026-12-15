import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deliver,
  DELIVERY_LIFETIME_MS,
  selectMedia,
  type DeliveryDependencies,
  type Identity,
  type Preparation,
} from "./protocol";
import { cacheRouteDecision } from "../../pwa/cache-policy";

const media = "10000000-0000-4000-8000-000000000001";
const identity: Identity = {
  subject: media,
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00.000Z",
  binding: "complete-binding-epoch-1",
};
const preparation: Preparation = {
  request_id: media,
  storage_bucket: "PRIVATE_BUCKET",
  storage_path: "PRIVATE_PATH",
};
function request(
  query = "class=original",
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  return new Request(`https://app.test/api/media/${media}/delivery?${query}`, { headers, signal });
}
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}
function fixture(overrides: Partial<DeliveryDependencies> = {}) {
  const events: string[] = [];
  const cancel = vi.fn();
  const read = vi.fn();
  let time = 0;
  let emergency = () => {};
  const upstream = () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            read();
            c.enqueue(new Uint8Array([1, 2, 3]));
            c.close();
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
      {
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": "3",
          ETag: "PRIVATE_ETAG",
          "X-Secret": "PRIVATE_SECRET",
        },
      },
    );
  const deps: DeliveryDependencies = {
    accountActive: vi.fn(async () => {}),
    now: () => time,
    verify: vi.fn(async () => {
      events.push("verify");
      return identity;
    }),
    db: {
      resolve: vi.fn(async () => {
        events.push("resolve-commit");
        return preparation;
      }),
      finalize: vi.fn(async () => {
        events.push("audit-commit");
      }),
      discard: vi.fn(async () => {}),
    },
    prepare: vi.fn(async () => {
      events.push("prepare");
      return upstream();
    }),
    register: vi.fn((_s, stop) => {
      emergency = stop;
      return vi.fn();
    }),
    ...overrides,
  };
  return {
    deps,
    events,
    read,
    cancel,
    advance: (ms: number) => {
      time += ms;
    },
    stop: () => emergency(),
  };
}
afterEach(() => vi.useRealTimers());

it("account stop aborts a pending preparation before final authorization or audit", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.prepare = vi.fn(
    (_p, _s, signal) =>
      new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  const pending = deliver(request(), media, f.deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.deps.prepare).toHaveBeenCalledOnce();
  f.deps.accountActive = vi.fn(async () => {
    throw new Error("account stopped");
  });
  await vi.advanceTimersByTimeAsync(2_000);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(f.deps.db.finalize).not.toHaveBeenCalled();
  expect(f.deps.db.discard).toHaveBeenCalledWith(preparation);
});

describe("M4-B one response release protocol", () => {
  it("prepares headers but reads zero body bytes until final COMMIT acknowledgment", async () => {
    const f = fixture();
    const commit = barrier();
    f.deps.db.finalize = vi.fn(async () => {
      f.events.push("audit");
      await commit.promise;
      f.events.push("commit");
    });
    const pending = deliver(request(), media, f.deps);
    await vi.waitFor(() => expect(f.deps.db.finalize).toHaveBeenCalled());
    expect(f.read).not.toHaveBeenCalled();
    commit.release();
    const response = await pending;
    expect(f.read).not.toHaveBeenCalled();
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(f.events).toEqual(["verify", "resolve-commit", "prepare", "verify", "audit", "commit"]);
  });
  it.each(["audit insert failure", "rollback", "COMMIT acknowledgment lost", "connection failure"])(
    "%s releases zero bytes and cancels upstream",
    async (label) => {
      const f = fixture();
      f.deps.db.finalize = vi.fn(async () => {
        throw new Error(`PRIVATE_PATH token ${label}`);
      });
      const response = await deliver(request(), media, f.deps);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
      expect(f.read).not.toHaveBeenCalled();
      expect(f.cancel).toHaveBeenCalled();
      expect(f.deps.db.discard).toHaveBeenCalledWith(preparation);
    },
  );
  it("revoke during Storage preparation is refused by final authorization", async () => {
    let revoked = false;
    const f = fixture();
    const original = f.deps.prepare;
    f.deps.prepare = async (...args) => {
      const r = await original(...args);
      revoked = true;
      return r;
    };
    f.deps.db.finalize = vi.fn(async () => {
      if (revoked) throw new Error("denied");
    });
    expect((await deliver(request(), media, f.deps)).status).toBe(503);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.cancel).toHaveBeenCalled();
  });
  it("full binding change, epoch change or original credential substitution refuses release", async () => {
    for (const patch of [
      { binding: "epoch2" },
      { subject: "other" },
      { expiresAt: "2098-01-01" },
      { anonymous: true },
    ]) {
      const f = fixture();
      f.deps.verify = vi
        .fn()
        .mockResolvedValueOnce(identity)
        .mockResolvedValueOnce({ ...identity, ...patch });
      expect((await deliver(request(), media, f.deps)).status).toBe(403);
      expect(f.read).not.toHaveBeenCalled();
      expect(f.deps.db.finalize).not.toHaveBeenCalled();
    }
  });
  it("L before revoke before first byte permits only that response, refusing the next GET and Range", async () => {
    let revoked = false;
    const f = fixture();
    f.deps.db.resolve = vi.fn(async () => {
      if (revoked) throw new Error("revoked");
      return preparation;
    });
    f.deps.db.finalize = vi.fn(async () => {
      revoked = true;
    });
    const first = await deliver(request(), media, f.deps);
    expect(f.read).not.toHaveBeenCalled();
    expect((await first.arrayBuffer()).byteLength).toBe(3);
    for (const headers of [{}, { range: "bytes=0-1" }] as Record<string, string>[])
      expect((await deliver(request("class=original", headers), media, f.deps)).status).toBe(503);
    expect(f.deps.db.finalize).toHaveBeenCalledTimes(1);
  });
  it("every Range independently resolves and finalizes the exact selection", async () => {
    const f = fixture();
    f.deps.prepare = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2]), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "2",
            "content-range": "bytes 0-1/3",
          },
        }),
    );
    for (let i = 0; i < 2; i++) {
      const r = await deliver(request("class=original", { range: "bytes=0-1" }), media, f.deps);
      expect(r.status).toBe(206);
      expect(await r.arrayBuffer()).toHaveProperty("byteLength", 2);
    }
    expect(f.deps.db.resolve).toHaveBeenCalledTimes(2);
    expect(f.deps.db.finalize).toHaveBeenCalledTimes(2);
    expect(f.deps.db.finalize).toHaveBeenCalledWith(
      preparation,
      identity,
      expect.objectContaining({ range: "bytes=0-1", objectClass: "original", version: null }),
      expect.any(AbortSignal),
    );
  });
  it("missing derivative is refused without original resolution or finalization", async () => {
    const f = fixture();
    f.deps.prepare = vi.fn(async () => {
      throw new Error("missing derivative");
    });
    const r = await deliver(request("class=preview&version=1"), media, f.deps);
    expect(r.status).toBe(503);
    expect(f.deps.db.resolve).toHaveBeenCalledTimes(1);
    expect(f.deps.db.finalize).not.toHaveBeenCalled();
    expect(f.deps.db.resolve).toHaveBeenCalledWith(
      identity,
      expect.objectContaining({ objectClass: "preview", version: 1 }),
      expect.any(AbortSignal),
    );
  });
  it.each(["timer", "monotonic-check"])(
    "300 second %s stops pending body and upstream",
    async (mode) => {
      vi.useFakeTimers();
      const f = fixture();
      const r = await deliver(request(), media, f.deps);
      if (mode === "timer") await vi.advanceTimersByTimeAsync(DELIVERY_LIFETIME_MS);
      else f.advance(DELIVERY_LIFETIME_MS);
      await expect(r.arrayBuffer()).rejects.toThrow("media_delivery_unavailable");
      expect(f.cancel).toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
    },
  );
  it("DB wait and COMMIT latency consume the same conservative deadline", async () => {
    const f = fixture();
    f.deps.db.finalize = vi.fn(async () => {
      f.advance(300_001);
    });
    expect((await deliver(request(), media, f.deps)).status).toBe(503);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.cancel).toHaveBeenCalled();
  });
  it.each(["disconnect", "consumer-cancel", "forced-stop"])(
    "%s cancels prepared upstream",
    async (mode) => {
      const control = new AbortController();
      const f = fixture();
      const r = await deliver(request("class=original", {}, control.signal), media, f.deps);
      if (mode === "disconnect") control.abort();
      else if (mode === "forced-stop") f.stop();
      else await r.body!.cancel();
      if (mode !== "consumer-cancel") await expect(r.arrayBuffer()).rejects.toThrow();
      expect(f.cancel).toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
    },
  );
  it("large logical video stays pull driven under backpressure and cancels without buffering the object", async () => {
    const pull = vi.fn((c) => c.enqueue(new Uint8Array(64 * 1024)));
    const cancel = vi.fn();
    const f = fixture({
      prepare: async () =>
        new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
          headers: { "content-type": "video/mp4", "content-length": String(4 * 1024 ** 3) },
        }),
    });
    const r = await deliver(request(), media, f.deps);
    expect(pull).not.toHaveBeenCalled();
    const reader = r.body!.getReader();
    for (let i = 0; i < 100; i++) await reader.read();
    expect(pull).toHaveBeenCalledTimes(100);
    await reader.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it("rejects overlong and truncated representations and aborts their resource", async () => {
    for (const size of ["2", "4"]) {
      const f = fixture();
      const original = f.deps.prepare;
      f.deps.prepare = async (...args) => {
        const r = await original(...args);
        r.headers.set("content-length", size);
        return r;
      };
      const r = await deliver(request(), media, f.deps);
      await expect(r.arrayBuffer()).rejects.toThrow();
    }
  });
  it("only allowlisted private response headers reach the browser; PWA treats all gateway requests network-only", async () => {
    const f = fixture();
    const r = await deliver(request(), media, f.deps);
    await r.body!.cancel();
    expect(r.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(r.headers.get("cdn-cache-control")).toBe("no-store");
    expect(r.headers.get("vercel-cdn-cache-control")).toBe("no-store");
    expect(JSON.stringify([...r.headers])).not.toMatch(/PRIVATE_|storage|token|etag/i);
    expect(
      cacheRouteDecision({
        sameOrigin: true,
        pathname: `/api/media/${media}/delivery`,
        method: "GET",
        mode: "cors",
        destination: "video",
        hasRscHeader: false,
      }),
    ).toBe("network-only");
  });
  it.each([
    "bytes=0-1,3-4",
    "bytes=-0",
    "bytes=4-2",
    "bytes=-",
    "items=0-1",
    "bytes=9007199254740992-",
    "bytes= 0-1",
  ])("invalid Range %s never resolves", async (range) => {
    const f = fixture();
    expect((await deliver(request("class=original", { range }), media, f.deps)).status).toBe(416);
    expect(f.deps.db.resolve).not.toHaveBeenCalled();
  });
  it.each([
    "class=preview",
    "class=preview&version=2",
    "class=original&version=1",
    "class=original&path=secret",
    "class=original&class=preview",
    "class=unknown",
  ])("invalid selection %s never authenticates", async (query) => {
    const f = fixture();
    expect((await deliver(request(query), media, f.deps)).status).toBe(400);
    expect(f.deps.verify).not.toHaveBeenCalled();
  });
  it.each([
    { status: 200, range: "bytes 0-1/3" },
    { status: 206, range: "bytes 1-2/3" },
    { status: 206, range: "bytes 0-2/3" },
    { status: 206, range: "bytes 0-1/*" },
  ])("rejects mismatched prepared Range %# before L", async (value) => {
    const f = fixture({
      prepare: async () =>
        new Response(new Uint8Array([1, 2]), {
          status: value.status,
          headers: {
            "content-type": "video/mp4",
            "content-length": "2",
            "content-range": value.range,
          },
        }),
    });
    expect(
      (await deliver(request("class=original", { range: "bytes=0-1" }), media, f.deps)).status,
    ).toBe(502);
    expect(f.deps.db.finalize).not.toHaveBeenCalled();
  });
  it("accepts suffix, open and clamped single ranges with their exact representation", async () => {
    for (const range of ["bytes=-2", "bytes=1-", "bytes=1-99"]) {
      const f = fixture({
        prepare: async () =>
          new Response(new Uint8Array([2, 3]), {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-length": "2",
              "content-range": "bytes 1-2/3",
            },
          }),
      });
      const r = await deliver(request("class=original", { range }), media, f.deps);
      expect(r.status).toBe(206);
      await r.arrayBuffer();
    }
  });
  it("does not support conditional cache responses or unsafe MIME/encoded bodies", async () => {
    expect(() => selectMedia(request("class=original", { "if-range": "secret" }), media)).toThrow();
    for (const extra of [{ "content-type": "image/svg+xml" }, { "content-encoding": "gzip" }]) {
      const f = fixture();
      const prepare = f.deps.prepare;
      f.deps.prepare = async (...args) => {
        const r = await prepare(...args);
        for (const [k, v] of Object.entries(extra)) r.headers.set(k, v);
        return r;
      };
      expect((await deliver(request(), media, f.deps)).status).toBe(502);
      expect(f.deps.db.finalize).not.toHaveBeenCalled();
    }
  });
});

it("deadline interrupts a stalled upstream read without waiting for another chunk", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const deps: DeliveryDependencies = {
    accountActive: async () => {},
    verify: async () => identity,
    db: { resolve: async () => preparation, finalize: async () => {}, discard: async () => {} },
    register: () => () => {},
    prepare: async () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              return new Promise(() => {});
            },
            cancel,
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "video/mp4", "content-length": "3" } },
      ),
  };
  const r = await deliver(request(), media, deps);
  const pending = r.arrayBuffer();
  const denied = expect(pending).rejects.toThrow("media_delivery_unavailable");
  await vi.advanceTimersByTimeAsync(300_000);
  await denied;
  expect(cancel).toHaveBeenCalled();
});
it("abort while initial verification is pending does not register an abandoned request", async () => {
  const control = new AbortController();
  const ready = barrier();
  const f = fixture();
  f.deps.verify = async () => {
    await ready.promise;
    return identity;
  };
  const pending = deliver(request("class=original", {}, control.signal), media, f.deps);
  control.abort();
  ready.release();
  expect((await pending).status).toBe(503);
  expect(f.deps.register).not.toHaveBeenCalled();
  expect(f.deps.db.resolve).not.toHaveBeenCalled();
});
