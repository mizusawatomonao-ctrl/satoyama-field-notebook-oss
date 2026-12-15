import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  NativeMediaOperation,
  originalDigest,
  type OperationDependencies,
  type OperationState,
} from "./operation";
import {
  NATIVE_MAX_BYTES,
  uploadResultSchema,
  type Intent,
  type Reservation,
  type Receipt,
  type UploadResult,
} from "./contract";
import { ALLOWED_MIME_TYPES } from "../validate";

const observation = randomUUID();
const file = () => new File(["synthetic original"], "photo.jpg", { type: "image/jpeg" });
function fixture() {
  let saved: string | null = null;
  const journal = {
    read: () => saved,
    write: (value: string | null) => {
      saved = value;
    },
  };
  const states: OperationState[] = [];
  const operation = new NativeMediaOperation(observation, (value) => states.push(value), journal);
  let reservation: Reservation;
  const receipt = (): Receipt => ({
    id: randomUUID(),
    reservation_id: reservation.id,
    operation_id: reservation.operation_id,
    media_asset_id: randomUUID(),
    verified_size_bytes: reservation.expected_size_bytes,
    verified_mime_type: reservation.expected_mime_type,
    verified_sha256: reservation.expected_sha256,
    finalized_at: new Date().toISOString(),
  });
  const upload = vi.fn(async () => ({ data: null, error: null }));
  const call = vi.fn(async (input: unknown): Promise<UploadResult> => {
    const value = input as Intent & { action: string };
    if (value.action === "reserve") {
      reservation = {
        id: randomUUID(),
        operation_id: value.operationId,
        observation_id: value.observationId,
        storage_bucket: "v2-media",
        storage_path: `subject/native-v2/${randomUUID()}`,
        expected_size_bytes: value.size,
        expected_mime_type: value.mime,
        expected_sha256: value.sha256,
        state: "reserved",
        expires_at: "2099-01-01T00:00:00Z",
      };
      return { status: "reserved", reservation };
    }
    if (value.action === "reconcile") return { status: "missing", reservation };
    return { status: "finalized", receipt: receipt() };
  });
  const deps: OperationDependencies = {
    assertCurrent: vi.fn(),
    call,
    storage: { from: vi.fn(() => ({ upload })) } as unknown as SupabaseClient["storage"],
  };
  return { operation, states, deps, call, upload, journal, receipt, saved: () => saved };
}

describe("U3 original operation", () => {
  it("explicitly retires only an acknowledged deleted pending operation while preserving the selected File", async () => {
    const f = fixture(),
      original = file();
    await f.operation.select(original, f.deps.assertCurrent);
    f.call.mockResolvedValue({ status: "deleted" });
    await f.operation.run(f.deps);
    expect(f.operation.state.phase).toBe("deleted");
    expect(f.upload).not.toHaveBeenCalled();
    expect(f.saved()).not.toBeNull();
    await expect(
      f.operation.retireDeleted(() => {
        throw new Error("different binding");
      }),
    ).rejects.toThrow();
    expect(f.saved()).not.toBeNull();
    await f.operation.retireDeleted(f.deps.assertCurrent);
    expect(f.saved()).toBeNull();
    expect(f.operation.file).toBe(original);
    expect(await original.text()).toBe("synthetic original");
    expect(new NativeMediaOperation(observation, () => {}, f.journal).state.phase).toBe("selected");
  });
  it("only explicit resume requests permission; lost acknowledgments reuse the durable nonce after restart", async () => {
    const f = fixture(),
      original = f.call.getMockImplementation()!;
    let permit: import("./contract").ResumePermit | undefined,
      lose = true;
    f.call.mockImplementation(async (input) => {
      const i = input as { action: string; requestId: string };
      if (i.action === "reconcile") return { status: "expired" };
      if (i.action === "resume") {
        const r = JSON.parse(f.saved()!).reservation as Reservation;
        permit ??= {
          id: randomUUID(),
          request_id: i.requestId,
          reservation_id: r.id,
          issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        };
        if (lose) {
          lose = false;
          throw new Error("lost permit response");
        }
        return { status: "resumable", reservation: r, permit };
      }
      return original(input);
    });
    await f.operation.select(file(), f.deps.assertCurrent);
    await f.operation.run(f.deps);
    expect(f.call.mock.calls.some(([i]) => (i as { action: string }).action === "resume")).toBe(
      false,
    );
    await f.operation.run(f.deps, { resumeExpired: true });
    const nonce = JSON.parse(f.saved()!).resume_requests[0].request_id;
    expect(f.upload).not.toHaveBeenCalled();
    expect(permit!.request_id).toBe(nonce);
    const recovered = new NativeMediaOperation(observation, () => {}, f.journal);
    await recovered.run(f.deps, { resumeExpired: true }); // File-less restart cannot request admission
    expect(
      f.call.mock.calls.filter(([i]) => (i as { action: string }).action === "resume"),
    ).toHaveLength(1);
    await recovered.select(file(), f.deps.assertCurrent);
    await recovered.run(f.deps, { resumeExpired: true });
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(recovered.state.phase).toBe("finalized");
    const ids = f.call.mock.calls
      .filter(([i]) => (i as { action: string }).action === "resume")
      .map(([i]) => (i as { requestId: string }).requestId);
    expect(ids).toEqual([nonce, nonce]);
  });
  it("retains the original intent and journal when expired reconciliation cannot authorize a send", async () => {
    const f = fixture();
    await f.operation.select(file(), f.deps.assertCurrent);
    const call = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (input) =>
      (input as { action: string }).action === "reconcile" ? { status: "expired" } : call(input),
    );
    await f.operation.run(f.deps);
    expect(f.operation.state.phase).toBe("unavailable");
    expect(f.operation.state.message).toContain("予約期限");
    expect(f.operation.intent).toBeDefined();
    expect(f.saved()).not.toBeNull();
    expect(f.operation.file).toBeDefined();
    expect(f.upload).not.toHaveBeenCalled();
    expect(f.call.mock.calls.map(([i]) => (i as { action: string }).action)).toEqual([
      "reserve",
      "reconcile",
    ]);
  });
  it("retains an expired permit and requires a new explicit invocation before a fresh nonce", async () => {
    const f = fixture(),
      original = f.call.getMockImplementation()!;
    let issued = 0;
    f.call.mockImplementation(async (input) => {
      const i = input as { action: string; requestId: string };
      if (i.action === "reconcile") return { status: "expired" };
      if (i.action !== "resume") return original(input);
      const r = JSON.parse(f.saved()!).reservation as Reservation;
      issued++;
      return {
        status: issued === 1 ? "resume_expired" : "resumable",
        reservation: r,
        permit: {
          id: randomUUID(),
          request_id: i.requestId,
          reservation_id: r.id,
          issued_at: new Date(Date.now() - 60_000).toISOString(),
          expires_at: new Date(Date.now() + (issued === 1 ? -1000 : 60_000)).toISOString(),
        },
      };
    });
    await f.operation.select(file(), f.deps.assertCurrent);
    await f.operation.run(f.deps, { resumeExpired: true });
    const first = structuredClone(f.operation.resumeRequests[0]);
    expect(issued).toBe(1);
    expect(f.upload).not.toHaveBeenCalled();
    await f.operation.run(f.deps);
    expect(issued).toBe(1);
    await f.operation.run(f.deps, { resumeExpired: true });
    expect(f.operation.resumeRequests).toHaveLength(2);
    expect(f.operation.resumeRequests[0]).toEqual(first);
    expect(f.operation.resumeRequests[1].request_id).not.toBe(first.request_id);
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(f.operation.state.phase).toBe("finalized");
  });
  it("cannot upload if persisting the returned permit fails", async () => {
    const f = fixture(),
      original = f.call.getMockImplementation()!,
      write = f.journal.write;
    f.call.mockImplementation(async (input) => {
      const i = input as { action: string; requestId: string };
      if (i.action === "reconcile") return { status: "expired" };
      if (i.action !== "resume") return original(input);
      const r = JSON.parse(f.saved()!).reservation as Reservation;
      return {
        status: "resumable",
        reservation: r,
        permit: {
          id: randomUUID(),
          request_id: i.requestId,
          reservation_id: r.id,
          issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      };
    });
    f.journal.write = (value) => {
      if (value && JSON.parse(value).resume_requests?.some((r: { permit?: unknown }) => r.permit))
        throw new Error("synthetic quota");
      write(value);
    };
    await f.operation.select(file(), f.deps.assertCurrent);
    await f.operation.run(f.deps, { resumeExpired: true });
    expect(f.operation.state.phase).toBe("uncertain");
    expect(f.operation.file).toBeDefined();
    expect(JSON.parse(f.saved()!).resume_requests[0].permit).toBeUndefined();
    expect(f.upload).not.toHaveBeenCalled();
  });
  it("locks an unreadable initial original before intent and refuses an unprovable reselect", async () => {
    const f = fixture();
    const original = file();
    const read = vi
      .spyOn(original, "arrayBuffer")
      .mockRejectedValue(new DOMException("URI expired", "NotReadableError"));
    await f.operation.select(original, f.deps.assertCurrent);
    expect(await f.operation.select(file(), f.deps.assertCurrent)).toBe(false);
    await f.operation.run(f.deps);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.operation.intent).toBeUndefined();
    read.mockResolvedValue(await file().arrayBuffer());
    expect(await f.operation.select(file(), f.deps.assertCurrent)).toBe(true);
    await f.operation.run(f.deps);
    expect(f.operation.state.phase).toBe("finalized");
  });
  it("requires digest identity before intent even when name, MIME and size are identical", async () => {
    const f = fixture();
    await f.operation.select(file(), f.deps.assertCurrent);
    const old = f.operation.file;
    const different = new File(["different original"], old!.name, { type: old!.type });
    expect(different.size).toBe(old!.size);
    expect(await f.operation.select(different, f.deps.assertCurrent)).toBe(false);
    expect(f.operation.file).toBe(old);
    expect(f.call).not.toHaveBeenCalled();
  });
  it("does not reserve or upload after view disposal during a read", async () => {
    const f = fixture();
    let release!: (value: ArrayBuffer) => void;
    const source = file();
    vi.spyOn(source, "arrayBuffer").mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const selecting = f.operation.select(source, f.deps.assertCurrent);
    f.operation.dispose();
    release(await file().arrayBuffer());
    expect(await selecting).toBe(false);
    await f.operation.run(f.deps);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.operation.file).toBeUndefined();
  });
  it.each(ALLOWED_MIME_TYPES)("validates accepted %s", async (mime) => {
    expect(await originalDigest(new Blob(["x"], { type: mime }))).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each([
    new Blob(["x"], { type: "text/plain" }),
    new Blob([], { type: "image/jpeg" }),
    { type: "video/mp4", size: NATIVE_MAX_BYTES + 1, arrayBuffer: vi.fn() } as unknown as Blob,
  ])("rejects invalid originals before hashing/reserving", async (blob) => {
    await expect(originalDigest(blob)).rejects.toThrow();
  });
  it("shows success only after a matching receipt, releases File and stores no bytes/token", async () => {
    const f = fixture();
    const original = file();
    await f.operation.select(original, f.deps.assertCurrent);
    expect(f.operation.file).toBe(original);
    await f.operation.run(f.deps);
    expect(f.states.map((s) => s.phase)).toEqual([
      "validating",
      "selected",
      "validating",
      "reserving",
      "reconciling",
      "uploading",
      "reconciling",
      "finalized",
    ]);
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(f.operation.state.receipt?.verified_size_bytes).toBe(original.size);
    expect(f.operation.file).toBeUndefined();
    expect(f.saved()).toBeNull();
  });
  it("retains File and same operation/reservation after 503 or lost COMMIT", async () => {
    const f = fixture();
    await f.operation.select(file(), f.deps.assertCurrent);
    const normal = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (input) =>
      (input as { action: string }).action === "finalize" ? { status: "uncertain" } : normal(input),
    );
    await f.operation.run(f.deps);
    const first = f.operation.intent!.operationId;
    expect(f.operation.state.phase).toBe("uncertain");
    expect(f.operation.file).toBeDefined();
    expect(JSON.parse(f.saved()!).intent.operationId).toBe(first);
    expect(f.saved()).not.toMatch(/synthetic original|access_token|Authorization/);
    f.call.mockImplementation(async () => ({ status: "finalized", receipt: f.receipt() }));
    await f.operation.run(f.deps);
    expect(f.operation.intent!.operationId).toBe(first);
    expect(f.operation.state.phase).toBe("finalized");
    expect(f.upload).toHaveBeenCalledTimes(1);
  });
  it("retries a lost reserve response with the same operation", async () => {
    const f = fixture();
    await f.operation.select(file(), f.deps.assertCurrent);
    f.call.mockRejectedValueOnce(new Error("timeout"));
    await f.operation.run(f.deps);
    const first = f.operation.intent!.operationId;
    await f.operation.run(f.deps);
    expect((f.call.mock.calls[0][0] as Intent).operationId).toBe(first);
    expect((f.call.mock.calls[1][0] as Intent).operationId).toBe(first);
    expect(f.operation.state.phase).toBe("finalized");
  });
  it("reconciles a returned Storage error instead of inferring failure", async () => {
    const f = fixture();
    f.upload.mockResolvedValueOnce({ error: { message: "lost" }, data: null } as never);
    await f.operation.select(file(), f.deps.assertCurrent);
    await f.operation.run(f.deps);
    expect(f.operation.state.phase).toBe("finalized");
  });
  it("never succeeds from Storage alone or from mismatched receipts", async () => {
    for (const result of ["uncertain", "wrong-receipt"] as const) {
      const f = fixture();
      const normal = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (input) => {
        if ((input as { action: string }).action !== "finalize") return normal(input);
        return result === "uncertain"
          ? { status: "uncertain" }
          : { status: "finalized", receipt: { ...f.receipt(), operation_id: randomUUID() } };
      });
      await f.operation.select(file(), f.deps.assertCurrent);
      await f.operation.run(f.deps);
      expect(f.operation.state.phase).toBe("uncertain");
      expect(f.operation.state.receipt).toBeUndefined();
      expect(f.operation.file).toBeDefined();
    }
  });
  it("blocks synchronous duplicate taps and suppresses delayed success on invalidation/unmount", async () => {
    for (const dispose of [false, true]) {
      const f = fixture();
      await f.operation.select(file(), f.deps.assertCurrent);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const normal = f.call.getMockImplementation()!;
      f.call.mockImplementation(async (input) => {
        const value = await normal(input);
        if ((input as { action: string }).action === "finalize") await pending;
        return value;
      });
      const running = f.operation.run(f.deps);
      await f.operation.run(f.deps);
      await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(3));
      if (dispose) f.operation.dispose();
      else
        f.deps.assertCurrent = () => {
          throw new Error("binding changed");
        };
      release();
      await running;
      expect(f.operation.state.receipt).toBeUndefined();
      expect(f.upload).toHaveBeenCalledTimes(1);
    }
  });
  it("recovers descriptors after reload; reselect requires size/MIME/digest match", async () => {
    const f = fixture();
    await f.operation.select(file(), f.deps.assertCurrent);
    const normal = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (input) =>
      (input as { action: string }).action === "finalize" ? { status: "uncertain" } : normal(input),
    );
    await f.operation.run(f.deps);
    const recovered = new NativeMediaOperation(observation, () => {}, f.journal);
    expect(recovered.state.phase).toBe("uncertain");
    expect(recovered.file).toBeUndefined();
    await recovered.run(f.deps);
    expect(f.upload).toHaveBeenCalledTimes(1);
    await recovered.select(
      new File(["different original"], "other.jpg", { type: "image/jpeg" }),
      f.deps.assertCurrent,
    );
    expect(recovered.file).toBeUndefined();
    await recovered.select(file(), f.deps.assertCurrent);
    expect(recovered.file).toBeDefined();
    expect(recovered.intent).toEqual(f.operation.intent);
    expect(new NativeMediaOperation(randomUUID(), () => {}, f.journal).intent).toBeUndefined();
  });
  it("keeps the original receipt on journal cleanup failure and fails closed if writes fail", async () => {
    const f = fixture();
    const write = f.journal.write;
    f.journal.write = (value) => {
      if (value === null) throw new Error();
      write(value);
    };
    await f.operation.select(file(), f.deps.assertCurrent);
    await f.operation.run(f.deps);
    expect(f.operation.state.phase).toBe("finalized");
    const g = fixture();
    g.journal.write = () => {
      throw new Error("quota");
    };
    await g.operation.select(file(), g.deps.assertCurrent);
    await g.operation.run(g.deps);
    await g.operation.run(g.deps);
    expect(g.call).not.toHaveBeenCalled();
    expect(g.operation.file).toBeDefined();
  });
  it("rejects malformed success payloads", () => {
    expect(uploadResultSchema.safeParse({ status: "finalized", receipt: {} }).success).toBe(false);
  });
  it("accepts U2's ledger receipt while projecting away protected identifiers", async () => {
    const f = fixture();
    await f.operation.select(file(), f.deps.assertCurrent);
    await f.operation.run(f.deps);
    const result = uploadResultSchema.parse({
      status: "finalized",
      receipt: {
        ...f.operation.state.receipt!,
        protected_object_id: randomUUID(),
        protected_key_id: randomUUID(),
      },
    });
    expect(result).toEqual({ status: "finalized", receipt: f.operation.state.receipt });
    if (result.status !== "finalized") throw new Error("missing receipt");
    expect(result.receipt).not.toHaveProperty("protected_object_id");
    expect(result.receipt).not.toHaveProperty("protected_key_id");
  });
});
it("awaits durable async journal before any reserve; failed write cannot start network", async () => {
  const f = fixture();
  let release!: () => void;
  let reject!: () => void;
  const gate = new Promise<void>((resolve, rejectPromise) => {
    release = resolve;
    reject = () => rejectPromise(new DOMException("quota", "QuotaExceededError"));
  });
  let entered!: () => void;
  const writing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const operation = new NativeMediaOperation(observation, () => {}, {
    read: () => null,
    write: () => {
      entered();
      return gate;
    },
  });
  await operation.select(file(), f.deps.assertCurrent);
  const running = operation.run(f.deps);
  await writing;
  expect(f.call).not.toHaveBeenCalled();
  reject();
  await running;
  expect(operation.state.phase).toBe("uncertain");
  expect(f.call).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  release();
});
