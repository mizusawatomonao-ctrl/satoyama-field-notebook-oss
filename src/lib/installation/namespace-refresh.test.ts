import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import type { ActiveNamespace } from "@/lib/queue/db";
import { InstallationRuntime } from "./runtime";
import { NamespaceRevalidator, type NamespaceState } from "./namespace-refresh";
import { NamespaceTransportError } from "./namespace";
import { CoordinationHub, deferred } from "./test-coordination";

const controllers: NamespaceRevalidator[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});

function setup(
  resolve: (signal: AbortSignal) => Promise<ActiveNamespace | null>,
  hub = new CoordinationHub(),
) {
  const runtime = new InstallationRuntime(hub.primitives());
  const states: NamespaceState[] = [];
  const controller = new NamespaceRevalidator(
    runtime,
    () => TEST_NAMESPACE.installation_id,
    resolve,
    (state) => states.push(state),
  );
  controllers.push(controller);
  return { runtime, controller, states, current: () => states.at(-1)! };
}

describe("provider revalidation requests", () => {
  it("keeps only local access for the verified open screen during a transient recheck failure", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(TEST_NAMESPACE)
      .mockRejectedValue(new NamespaceTransportError());
    const { controller, runtime, current } = setup(resolve);
    await controller.refresh();
    const token = runtime.capture(TEST_NAMESPACE)!;
    await controller.refresh(true);
    expect(current().localNamespace).toEqual(TEST_NAMESPACE);
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
    expect(runtime.isLocalCurrent(token)).toBe(true);
  });
  it("does not invent a local owner on offline bootstrap or retain one after a definite rejection", async () => {
    const { controller, runtime, current } = setup(async () => {
      throw new NamespaceTransportError();
    });
    await controller.refresh(true);
    expect(current().localNamespace).toBeUndefined();
    expect(runtime.captureLocal(TEST_NAMESPACE)).toBeNull();
    const ready = setup(
      vi.fn().mockResolvedValueOnce(TEST_NAMESPACE).mockRejectedValue(new Error("frozen")),
    );
    await ready.controller.refresh();
    await ready.controller.refresh(true);
    expect(ready.current().localNamespace).toBeUndefined();
    expect(ready.runtime.captureLocal(TEST_NAMESPACE)).toBeNull();
  });
  it("sign-out during a soft recheck wins over its late response and all local continuity", async () => {
    const old = deferred<ActiveNamespace | null>();
    const resolve = vi.fn().mockResolvedValueOnce(TEST_NAMESPACE).mockReturnValueOnce(old.promise);
    const { controller, runtime, current } = setup(resolve);
    await controller.refresh();
    const pending = controller.refresh(true);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    expect(current().localNamespace).toEqual(TEST_NAMESPACE);
    controller.signedOut();
    old.resolve(TEST_NAMESPACE);
    await pending;
    expect(current().localNamespace).toBeUndefined();
    expect(runtime.captureLocal(TEST_NAMESPACE)).toBeNull();
  });
  it("canonical binding change revokes the old local token after a soft recheck", async () => {
    const next = { ...TEST_NAMESPACE, binding_id: crypto.randomUUID(), binding_epoch: 2 };
    const { controller, runtime, current } = setup(
      vi.fn().mockResolvedValueOnce(TEST_NAMESPACE).mockResolvedValueOnce(next),
    );
    await controller.refresh();
    const old = runtime.captureLocal(TEST_NAMESPACE)!;
    await controller.refresh(true);
    expect(current().namespace).toEqual(next);
    expect(current().localNamespace).toBeUndefined();
    expect(runtime.isLocalCurrent(old)).toBe(false);
    expect(runtime.captureLocal(TEST_NAMESPACE)).toBeNull();
  });
  it("successful same-binding soft refresh preserves local and in-flight network work", async () => {
    const { controller, runtime } = setup(async () => TEST_NAMESPACE);
    await controller.refresh();
    const token = runtime.capture(TEST_NAMESPACE)!;
    const networkAbort = vi.fn(),
      localAbort = vi.fn();
    runtime.registerAbort(token, networkAbort);
    runtime.registerLocalAbort(token, localAbort);
    await controller.refresh(true);
    expect(runtime.isCurrent(token)).toBe(true);
    expect(runtime.isLocalCurrent(token)).toBe(true);
    expect(networkAbort).not.toHaveBeenCalled();
    expect(localAbort).not.toHaveBeenCalled();
  });
  it("remote freeze aborts a pending RPC and lets the exclusive lock proceed", async () => {
    const hub = new CoordinationHub();
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(TEST_NAMESPACE)
      .mockImplementationOnce(
        (signal: AbortSignal) =>
          new Promise<ActiveNamespace | null>((_done, reject) => {
            signal.addEventListener("abort", () => reject(new Error("synthetic abort")), {
              once: true,
            });
          }),
      );
    const { controller, runtime, current } = setup(resolve, hub);
    await controller.refresh();
    const pending = controller.refresh();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    const other = new InstallationRuntime(hub.primitives());
    other.activate(TEST_NAMESPACE);
    const switched = vi.fn(async () => undefined);
    await other.withIdentitySwitchLock(TEST_NAMESPACE, switched, async () => TEST_NAMESPACE);
    await pending;
    expect(switched).toHaveBeenCalledOnce();
    expect(current().namespace).toBeNull();
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
    other.unfreeze(TEST_NAMESPACE);
  });
  it("rejects an older successful resolve arriving after a new account", async () => {
    const old = deferred<ActiveNamespace | null>();
    const next = {
      ...TEST_NAMESPACE,
      participant_id: crypto.randomUUID(),
      auth_context_id: crypto.randomUUID(),
      binding_id: crypto.randomUUID(),
    };
    const resolve = vi
      .fn()
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValue(next);
    const { controller, runtime, current } = setup(resolve);
    const first = controller.refresh();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    const oldSignal = resolve.mock.calls[0][0] as AbortSignal;
    await controller.refresh();
    expect(oldSignal.aborted).toBe(true);
    expect(current().namespace).toEqual(next);
    old.resolve(TEST_NAMESPACE);
    await first;
    expect(current().namespace).toEqual(next);
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
  });

  it("signed-out immediately closes access and rejects late success, including initial bootstrap", async () => {
    const old = deferred<ActiveNamespace | null>();
    const resolve = vi.fn(() => old.promise);
    const { controller, runtime, current } = setup(resolve);
    const pending = controller.refresh();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    controller.signedOut();
    old.resolve(TEST_NAMESPACE);
    await pending;
    expect(current()).toEqual({ namespace: null, loading: false, error: false });
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
  });

  it("failure during auth refresh hides context, aborts old work and safely retries", async () => {
    const failed = deferred<ActiveNamespace | null>();
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(TEST_NAMESPACE)
      .mockImplementationOnce(() => failed.promise)
      .mockResolvedValue(TEST_NAMESPACE);
    const { controller, runtime, current } = setup(resolve);
    await controller.refresh();
    const token = runtime.capture(TEST_NAMESPACE)!;
    const abort = vi.fn();
    runtime.registerAbort(token, abort);
    const refreshing = controller.refresh();
    expect(current()).toEqual({ namespace: null, loading: true, error: false });
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    failed.reject(new Error("synthetic"));
    await refreshing;
    expect(current()).toEqual({ namespace: null, loading: false, error: true });
    expect(abort).toHaveBeenCalledOnce();
    await controller.refresh();
    expect(current().error).toBe(false);
    expect(runtime.isActiveBinding(TEST_NAMESPACE)).toBe(true);
    expect(runtime.isCurrent(token)).toBe(false);
  });

  it("same binding keeps its object/generation and permits guarded logout after refresh", async () => {
    const { controller, runtime, current } = setup(async () => ({ ...TEST_NAMESPACE }));
    await controller.refresh();
    const namespace = current().namespace;
    const token = runtime.capture(TEST_NAMESPACE)!;
    const abort = vi.fn();
    runtime.registerAbort(token, abort);
    await controller.refresh();
    expect(current().namespace).toBe(namespace);
    expect(runtime.isCurrent(token)).toBe(true);
    expect(abort).not.toHaveBeenCalled();
    const signOut = vi.fn(async () => runtime.invalidate(TEST_NAMESPACE));
    await runtime.withIdentitySwitchLock(TEST_NAMESPACE, signOut, async () => TEST_NAMESPACE);
    expect(signOut).toHaveBeenCalledOnce();
    expect(current().namespace).toBeNull();
  });

  it("remote invalidation wins over a pending successful resolve", async () => {
    const hub = new CoordinationHub();
    const old = deferred<ActiveNamespace | null>();
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(TEST_NAMESPACE)
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValue(null);
    const { controller, runtime, current } = setup(resolve, hub);
    await controller.refresh();
    const pending = controller.refresh();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    const other = new InstallationRuntime(hub.primitives());
    other.activate(TEST_NAMESPACE);
    other.invalidate(TEST_NAMESPACE);
    old.resolve(TEST_NAMESPACE);
    await pending;
    await vi.waitFor(() => expect(current().loading).toBe(false));
    expect(current().namespace).toBeNull();
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
  });

  it("unmount cancels pending resolution without publishing or reactivating", async () => {
    const old = deferred<ActiveNamespace | null>();
    const resolve = vi.fn(() => old.promise);
    const { controller, runtime, states } = setup(resolve);
    const pending = controller.refresh();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    controller.dispose();
    const count = states.length;
    old.resolve(TEST_NAMESPACE);
    await pending;
    expect(states).toHaveLength(count);
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
  });

  it("defers Supabase calls until after a synchronous auth callback returns", async () => {
    let inAuthCallback = true;
    const resolve = vi.fn(async () => {
      expect(inAuthCallback).toBe(false);
      return TEST_NAMESPACE;
    });
    const { controller } = setup(resolve);
    const pending = controller.refresh();
    expect(resolve).not.toHaveBeenCalled();
    inAuthCallback = false;
    await pending;
    expect(resolve).toHaveBeenCalledOnce();
  });
});
