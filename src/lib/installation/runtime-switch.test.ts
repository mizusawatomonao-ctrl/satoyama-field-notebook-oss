import { expect, it, vi } from "vitest";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import type { ActiveNamespace } from "@/lib/queue/db";
import { InstallationRuntime } from "./runtime";
import { CoordinationHub, deferred } from "./test-coordination";

const channelName = `satoyama-installation-${TEST_NAMESPACE.installation_id}`;
const lockName = `satoyama-installation-switch-${TEST_NAMESPACE.installation_id}`;

function remoteFreeze(hub: CoordinationHub, legacy = false) {
  hub
    .primitives()
    .createChannel(channelName)
    .postMessage({
      type: "freeze",
      installationId: TEST_NAMESPACE.installation_id,
      generation: 50,
      ...(legacy
        ? {}
        : {
            protocol: 2 as const,
            senderId: "remote",
            sequence: 1,
            namespace: TEST_NAMESPACE,
            switchId: "remote-switch",
          }),
    });
}

it("rejects a new switch while another tab's freeze is held", async () => {
  const hub = new CoordinationHub();
  const first = new InstallationRuntime(hub.primitives());
  const second = new InstallationRuntime(hub.primitives());
  first.activate(TEST_NAMESPACE);
  second.activate(TEST_NAMESPACE);
  await first.withIdentitySwitchLock(
    TEST_NAMESPACE,
    async () => undefined,
    async () => TEST_NAMESPACE,
  );
  const callback = vi.fn(async () => undefined);
  const verify = vi.fn(async () => TEST_NAMESPACE);
  await expect(second.withIdentitySwitchLock(TEST_NAMESPACE, callback, verify)).rejects.toThrow(
    "identity_switch_in_progress",
  );
  expect(callback).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(second.isFrozen()).toBe(true);
  first.unfreeze(TEST_NAMESPACE);
});

it.each([
  null,
  { ...TEST_NAMESPACE, binding_id: crypto.randomUUID() },
  { ...TEST_NAMESPACE, binding_epoch: 2 },
  { ...TEST_NAMESPACE, auth_kind: "anonymous" as const },
  { ...TEST_NAMESPACE, participant_id: crypto.randomUUID(), auth_context_id: crypto.randomUUID() },
])(
  "rejects a switch queued before another tab changes authority to %j with every notification delayed",
  async (next) => {
    const hub = new CoordinationHub();
    const first = new InstallationRuntime(hub.primitives());
    const second = new InstallationRuntime(hub.primitives());
    first.activate(TEST_NAMESPACE);
    second.activate(TEST_NAMESPACE);
    hub.delayed = true;
    let authority: ActiveNamespace | null = TEST_NAMESPACE;
    const verify = vi.fn(async () => authority);
    const entered = deferred();
    const release = deferred();
    const firstSwitch = first.withIdentitySwitchLock(
      TEST_NAMESPACE,
      async () => {
        entered.resolve();
        await release.promise;
        authority = next;
        first.invalidate(TEST_NAMESPACE);
      },
      verify,
    );
    await entered.promise;
    const callback = vi.fn(async () => "unsafe");
    const secondSwitch = second.withIdentitySwitchLock(TEST_NAMESPACE, callback, verify);
    const rejected = expect(secondSwitch).rejects.toThrow("identity_switch_context_changed");
    const callsBeforeGrant = verify.mock.calls.length;
    release.resolve();
    await firstSwitch;
    await rejected;
    expect(callsBeforeGrant).toBe(1); // No verification before exclusive lock grant.
    expect(verify).toHaveBeenCalledTimes(2);
    expect(callback).not.toHaveBeenCalled();
    expect(second.capture(TEST_NAMESPACE)).toBeNull();
    while (hub.messages.length) hub.deliver(hub.messages.length - 1);
    expect(second.capture(TEST_NAMESPACE)).toBeNull();
  },
);

it("rejects legacy freeze without queueing a lock or verifying", async () => {
  const hub = new CoordinationHub();
  const runtime = new InstallationRuntime(hub.primitives());
  runtime.activate(TEST_NAMESPACE);
  remoteFreeze(hub, true);
  const callback = vi.fn(async () => undefined);
  const verify = vi.fn(async () => TEST_NAMESPACE);
  await expect(runtime.withIdentitySwitchLock(TEST_NAMESPACE, callback, verify)).rejects.toThrow(
    "identity_switch_in_progress",
  );
  expect(callback).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
});

it.each([false, true])(
  "rejects freeze arriving during lock wait (legacy=%s) without clearing it",
  async (legacy) => {
    const hub = new CoordinationHub();
    const runtime = new InstallationRuntime(hub.primitives());
    runtime.activate(TEST_NAMESPACE);
    const entered = deferred();
    const release = deferred();
    const blocker = hub.primitives().requestLock(lockName, "exclusive", async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const callback = vi.fn(async () => undefined);
    const verify = vi.fn(async () => TEST_NAMESPACE);
    const switching = runtime.withIdentitySwitchLock(TEST_NAMESPACE, callback, verify);
    const rejected = expect(switching).rejects.toThrow("identity_switch_context_changed");
    remoteFreeze(hub, legacy);
    release.resolve();
    await blocker;
    await rejected;
    expect(callback).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(runtime.isFrozen()).toBe(true);
    expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
  },
);

it.each(["invalidate", "binding", "refresh", "remote", "legacy"])(
  "rejects an old verification result after %s while holding the exclusive lock",
  async (change) => {
    const hub = new CoordinationHub();
    const runtime = new InstallationRuntime(hub.primitives());
    runtime.activate(TEST_NAMESPACE);
    const result = deferred<ActiveNamespace | null>();
    const verify = vi.fn((signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return result.promise;
    });
    const callback = vi.fn(async () => undefined);
    const switching = runtime.withIdentitySwitchLock(TEST_NAMESPACE, callback, verify);
    const rejected = expect(switching).rejects.toThrow("identity_switch_context_changed");
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    if (change === "invalidate") runtime.invalidate(TEST_NAMESPACE);
    else if (change === "binding") runtime.activate({ ...TEST_NAMESPACE, binding_epoch: 2 });
    else if (change === "refresh") runtime.beginRevalidation();
    else remoteFreeze(hub, change === "legacy");
    expect(verify.mock.calls[0][0].aborted).toBe(true);
    result.resolve(TEST_NAMESPACE); // Simulate a transport that ignores abort.
    await rejected;
    expect(callback).not.toHaveBeenCalled();
  },
);

it("fails closed on failed verification, releases the lock and permits a verified retry", async () => {
  const hub = new CoordinationHub();
  const runtime = new InstallationRuntime(hub.primitives());
  runtime.activate(TEST_NAMESPACE);
  const callback = vi.fn(async () => "safe");
  await expect(
    runtime.withIdentitySwitchLock(TEST_NAMESPACE, callback, async () => {
      throw new Error("synthetic network failure");
    }),
  ).rejects.toThrow("identity_switch_context_changed");
  expect(callback).not.toHaveBeenCalled();
  expect(runtime.capture(TEST_NAMESPACE)).toBeNull();
  const ticket = runtime.beginRevalidation();
  await runtime.revalidate(ticket, TEST_NAMESPACE.installation_id, async () => TEST_NAMESPACE);
  await expect(
    runtime.withIdentitySwitchLock(TEST_NAMESPACE, callback, async () => ({ ...TEST_NAMESPACE })),
  ).resolves.toBe("safe");
  expect(callback).toHaveBeenCalledOnce();
  runtime.unfreeze(TEST_NAMESPACE);
  expect(runtime.isActiveBinding(TEST_NAMESPACE)).toBe(true);
});

it("holds the exclusive lock across verification and callback while allowing its own local freeze", async () => {
  const hub = new CoordinationHub();
  const runtime = new InstallationRuntime(hub.primitives());
  runtime.activate(TEST_NAMESPACE);
  const result = deferred<ActiveNamespace | null>();
  const callbackRelease = deferred();
  const verify = vi.fn(() => result.promise);
  const callback = vi.fn(async () => {
    await callbackRelease.promise;
    return "safe";
  });
  const switching = runtime.withIdentitySwitchLock(TEST_NAMESPACE, callback, verify);
  await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
  const shared = vi.fn(async () => undefined);
  const dispatch = hub.primitives().requestLock(lockName, "shared", shared);
  expect(runtime.isFrozen()).toBe(true);
  expect(shared).not.toHaveBeenCalled();
  result.resolve({ ...TEST_NAMESPACE });
  await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
  expect(shared).not.toHaveBeenCalled();
  callbackRelease.resolve();
  await expect(switching).resolves.toBe("safe");
  await dispatch;
  expect(shared).toHaveBeenCalledOnce();
  runtime.unfreeze(TEST_NAMESPACE);
  expect(runtime.isActiveBinding(TEST_NAMESPACE)).toBe(true);
});
