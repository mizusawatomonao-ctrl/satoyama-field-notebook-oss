import { describe, expect, it, vi } from "vitest";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { InstallationRuntime } from "./runtime";

import { CoordinationHub, deferred } from "./test-coordination";

const verifyBinding = async () => TEST_NAMESPACE;

describe("installation runtime coordination", () => {
  it("local continuation cannot dispatch, and freeze/invalidation still cancel local work", async () => {
    const hub = new CoordinationHub();
    const runtime = new InstallationRuntime(hub.primitives());
    runtime.activate(TEST_NAMESPACE);
    const token = runtime.captureLocal(TEST_NAMESPACE)!;
    const localAbort = vi.fn(),
      networkAbort = vi.fn();
    runtime.registerLocalAbort(token, localAbort);
    runtime.registerAbort(token, networkAbort);
    const ticket = runtime.beginRevalidation(true);
    runtime.failRevalidation(ticket, true);
    expect(runtime.isLocalCurrent(token)).toBe(true);
    expect(networkAbort).toHaveBeenCalledOnce();
    expect(localAbort).not.toHaveBeenCalled();
    const dispatch = vi.fn(async () => "forbidden");
    expect(await runtime.withDispatchLock(TEST_NAMESPACE, dispatch)).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await runtime.withLocalLock(TEST_NAMESPACE, async () => "local")).toBe("local");
    const other = new InstallationRuntime(hub.primitives());
    other.activate(TEST_NAMESPACE);
    await other.withIdentitySwitchLock(TEST_NAMESPACE, async () => undefined, verifyBinding);
    expect(runtime.isLocalCurrent(token)).toBe(false);
    expect(localAbort).toHaveBeenCalledOnce();
    expect(await runtime.withLocalLock(TEST_NAMESPACE, async () => "forbidden")).toBeUndefined();
    other.unfreeze(TEST_NAMESPACE);
  });
  it("broadcasts freeze, blocks a second dispatcher, waits for active work and invalidates late results", async () => {
    const hub = new CoordinationHub();
    const first = new InstallationRuntime(hub.primitives());
    const second = new InstallationRuntime(hub.primitives());
    first.activate(TEST_NAMESPACE);
    second.activate(TEST_NAMESPACE);
    const oldToken = first.capture(TEST_NAMESPACE)!;
    const entered = deferred();
    const release = deferred();
    const dispatch = first.withDispatchLock(TEST_NAMESPACE, async () => {
      entered.resolve();
      await release.promise;
      return "old-result";
    });
    await entered.promise;

    let switchCommitted = false;
    const switching = second.withIdentitySwitchLock(
      TEST_NAMESPACE,
      async () => {
        switchCommitted = true;
      },
      verifyBinding,
    );
    await Promise.resolve();
    expect(first.isFrozen()).toBe(true);
    expect(first.isCurrent(oldToken)).toBe(false);
    expect(switchCommitted).toBe(false);
    expect(await first.withDispatchLock(TEST_NAMESPACE, async () => "unsafe")).toBeUndefined();

    release.resolve();
    await dispatch;
    await switching;
    expect(switchCommitted).toBe(true);

    second.unfreeze(TEST_NAMESPACE);
    await vi.waitFor(() => expect(first.isFrozen()).toBe(false));
    expect(first.isCurrent(oldToken)).toBe(false);
  });

  it("rejects a competing switch while the first tab's freeze is held", async () => {
    const hub = new CoordinationHub();
    const first = new InstallationRuntime(hub.primitives());
    const second = new InstallationRuntime(hub.primitives());
    first.activate(TEST_NAMESPACE);
    second.activate(TEST_NAMESPACE);
    const firstEntered = deferred();
    const releaseFirst = deferred();

    const firstSwitch = first.withIdentitySwitchLock(
      TEST_NAMESPACE,
      async () => {
        firstEntered.resolve();
        await releaseFirst.promise;
        first.invalidate(TEST_NAMESPACE);
      },
      verifyBinding,
    );
    await firstEntered.promise;

    let secondCallbackExecuted = false;
    await expect(
      second.withIdentitySwitchLock(
        TEST_NAMESPACE,
        async () => {
          secondCallbackExecuted = true;
        },
        verifyBinding,
      ),
    ).rejects.toThrow("identity_switch_in_progress");
    expect(secondCallbackExecuted).toBe(false);

    releaseFirst.resolve();
    await firstSwitch;
    expect(secondCallbackExecuted).toBe(false);
  });

  it("fails closed when required browser coordination is unavailable", async () => {
    const runtime = new InstallationRuntime(null);
    runtime.activate(TEST_NAMESPACE);
    expect(await runtime.withDispatchLock(TEST_NAMESPACE, async () => "unsafe")).toBeUndefined();
    await expect(
      runtime.withIdentitySwitchLock(TEST_NAMESPACE, async () => undefined, verifyBinding),
    ).rejects.toThrow("identity_switch_coordination_unavailable");
  });
});

describe("complete binding identity", () => {
  it.each([
    { binding_id: "00000000-0000-4000-8000-000000000104" },
    { binding_epoch: 2 },
    { auth_kind: "anonymous" as const },
  ])("invalidates tokens and aborts on a binding-only change %j", async (patch) => {
    const runtime = new InstallationRuntime(new CoordinationHub().primitives());
    runtime.activate(TEST_NAMESPACE);
    const token = runtime.capture(TEST_NAMESPACE)!;
    const abort = vi.fn();
    runtime.registerAbort(token, abort);
    const next = { ...TEST_NAMESPACE, ...patch };
    runtime.activate(next);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(runtime.isCurrent(token)).toBe(false);
    expect(runtime.isActiveBinding(TEST_NAMESPACE)).toBe(false);
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
    expect(runtime.isCurrent(runtime.capture(next)!)).toBe(true);
    expect(await runtime.withDispatchLock(TEST_NAMESPACE, async () => "unsafe")).toBeUndefined();
    await expect(
      runtime.withIdentitySwitchLock(TEST_NAMESPACE, async () => "unsafe", verifyBinding),
    ).rejects.toThrow("identity_switch_context_changed");
    runtime.invalidate(TEST_NAMESPACE);
    runtime.unfreeze(TEST_NAMESPACE);
    expect(runtime.isActiveBinding(next)).toBe(true);
  });

  it("same-full-binding refresh keeps generation, canonical object and aborters", async () => {
    const runtime = new InstallationRuntime(new CoordinationHub().primitives());
    runtime.activate(TEST_NAMESPACE);
    const token = runtime.capture(TEST_NAMESPACE)!;
    const abort = vi.fn();
    runtime.registerAbort(token, abort);
    const ticket = runtime.beginRevalidation();
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
    expect(runtime.isCurrent(token)).toBe(false);
    const result = await runtime.revalidate(ticket, TEST_NAMESPACE.installation_id, async () => ({
      ...TEST_NAMESPACE,
    }));
    expect(result.namespace).toBe(token.namespace);
    expect(runtime.isCurrent(token)).toBe(true);
    expect(runtime.capture(TEST_NAMESPACE)!.generation).toBe(token.generation);
    expect(abort).not.toHaveBeenCalled();
    expect(runtime.isFrozen()).toBe(false);
    runtime.unfreeze(TEST_NAMESPACE);
    expect(runtime.isCurrent(token)).toBe(true);
  });

  it("snapshots caller-owned objects and executes all aborters despite one throwing", () => {
    const runtime = new InstallationRuntime(null);
    const namespace = { ...TEST_NAMESPACE };
    runtime.activate(namespace);
    const token = runtime.capture(namespace)!;
    const abort = vi.fn();
    runtime.registerAbort(token, () => {
      throw new Error("synthetic");
    });
    runtime.registerAbort(token, abort);
    namespace.binding_epoch++;
    expect(runtime.isCurrent(token)).toBe(true);
    expect(runtime.capture(namespace)).toBeNull();
    runtime.activate(namespace);
    expect(abort).toHaveBeenCalledOnce();
    expect(runtime.isCurrent(token)).toBe(false);
  });

  it("checks full binding after dispatch and exclusive lock waits", async () => {
    const hub = new CoordinationHub();
    const runtime = new InstallationRuntime(hub.primitives());
    runtime.activate(TEST_NAMESPACE);
    const held = deferred();
    const entered = deferred();
    const blocker = hub
      .primitives()
      .requestLock(
        `satoyama-installation-switch-${TEST_NAMESPACE.installation_id}`,
        "exclusive",
        async () => {
          entered.resolve();
          await held.promise;
        },
      );
    await entered.promise;
    const dispatch = vi.fn(async () => "unsafe");
    const switching = vi.fn(async () => "unsafe");
    const waitingDispatch = runtime.withDispatchLock(TEST_NAMESPACE, dispatch);
    const waitingSwitch = runtime.withIdentitySwitchLock(TEST_NAMESPACE, switching, verifyBinding);
    const rejected = expect(waitingSwitch).rejects.toThrow("identity_switch_context_changed");
    runtime.activate({ ...TEST_NAMESPACE, binding_epoch: 2 });
    held.resolve();
    await blocker;
    expect(await waitingDispatch).toBeUndefined();
    await rejected;
    expect(dispatch).not.toHaveBeenCalled();
    expect(switching).not.toHaveBeenCalled();
  });
});

describe("notification ordering", () => {
  it("ignores delayed old-binding freeze, unfreeze and invalidation", async () => {
    const hub = new CoordinationHub();
    const first = new InstallationRuntime(hub.primitives());
    const second = new InstallationRuntime(hub.primitives());
    first.activate(TEST_NAMESPACE);
    second.activate(TEST_NAMESPACE);
    hub.delayed = true;
    await first.withIdentitySwitchLock(TEST_NAMESPACE, async () => undefined, verifyBinding);
    first.unfreeze(TEST_NAMESPACE);
    first.invalidate(TEST_NAMESPACE);
    const next = { ...TEST_NAMESPACE, binding_epoch: 2 };
    second.activate(next);
    const token = second.capture(next)!;
    while (hub.messages.length) hub.deliver(hub.messages.length - 1);
    expect(second.isCurrent(token)).toBe(true);
  });

  it("an old unfreeze cannot release a newer switch from the same sender", async () => {
    const hub = new CoordinationHub();
    const first = new InstallationRuntime(hub.primitives());
    const second = new InstallationRuntime(hub.primitives());
    first.activate(TEST_NAMESPACE);
    second.activate(TEST_NAMESPACE);
    hub.delayed = true;
    await first.withIdentitySwitchLock(TEST_NAMESPACE, async () => undefined, verifyBinding);
    first.unfreeze(TEST_NAMESPACE);
    await first.withIdentitySwitchLock(TEST_NAMESPACE, async () => undefined, verifyBinding);
    hub.deliver(2); // second freeze before the first switch's release
    hub.deliver(1); // stale unfreeze
    hub.deliver(0); // stale freeze
    expect(second.isFrozen()).toBe(true);
    first.unfreeze(TEST_NAMESPACE);
    hub.deliver();
    await vi.waitFor(() => expect(second.isFrozen()).toBe(false));
  });

  it("unfreeze-before-freeze does not later refreeze a completed switch", async () => {
    const hub = new CoordinationHub();
    const first = new InstallationRuntime(hub.primitives());
    const second = new InstallationRuntime(hub.primitives());
    first.activate(TEST_NAMESPACE);
    second.activate(TEST_NAMESPACE);
    hub.delayed = true;
    await first.withIdentitySwitchLock(TEST_NAMESPACE, async () => undefined, verifyBinding);
    first.unfreeze(TEST_NAMESPACE);
    hub.deliver(1);
    hub.deliver(0);
    expect(second.isFrozen()).toBe(false);
  });

  it("one sender's unfreeze cannot release another sender's hold", async () => {
    const hub = new CoordinationHub();
    const observer = new InstallationRuntime(hub.primitives());
    observer.activate(TEST_NAMESPACE);
    // Simulate overlapping notices from older/non-cooperating senders, without
    // allowing a current runtime to begin a second switch under remote freeze.
    const sender = hub
      .primitives()
      .createChannel(`satoyama-installation-${TEST_NAMESPACE.installation_id}`);
    const post = (senderId: string, type: "freeze" | "unfreeze", sequence: number) =>
      sender.postMessage({
        type,
        senderId,
        sequence,
        switchId: senderId,
        protocol: 2,
        installationId: TEST_NAMESPACE.installation_id,
        namespace: TEST_NAMESPACE,
        generation: 1,
      });
    post("first", "freeze", 1);
    post("second", "freeze", 1);
    post("first", "unfreeze", 2);
    await Promise.resolve();
    expect(observer.isFrozen()).toBe(true);
    post("second", "unfreeze", 2);
    await vi.waitFor(() => expect(observer.isFrozen()).toBe(false));
  });

  it("legacy freeze invalidates and legacy unfreeze only requests verification", async () => {
    const hub = new CoordinationHub();
    const runtime = new InstallationRuntime(hub.primitives());
    runtime.activate(TEST_NAMESPACE);
    const legacy = hub
      .primitives()
      .createChannel(`satoyama-installation-${TEST_NAMESPACE.installation_id}`);
    const listener = vi.fn();
    runtime.subscribe(listener);
    const token = runtime.capture(TEST_NAMESPACE)!;
    legacy.postMessage({
      type: "freeze",
      installationId: TEST_NAMESPACE.installation_id,
      generation: 50,
    });
    legacy.postMessage({
      type: "unfreeze",
      installationId: TEST_NAMESPACE.installation_id,
      generation: 1,
    });
    expect(listener).toHaveBeenLastCalledWith("revalidate");
    expect(runtime.isCurrent(token)).toBe(false);
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
    expect(runtime.isFrozen()).toBe(true);
    const ticket = runtime.beginRevalidation();
    await runtime.revalidate(ticket, TEST_NAMESPACE.installation_id, async () => TEST_NAMESPACE);
    expect(runtime.isActiveBinding(TEST_NAMESPACE)).toBe(true);
    expect(runtime.isCurrent(token)).toBe(false);
  });
});
