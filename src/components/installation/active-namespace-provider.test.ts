import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthChangeEvent, Session } from "@supabase/supabase-js";
import { NamespaceTransportError } from "@/lib/installation/namespace";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import { installationRuntime } from "@/lib/installation/runtime";
import { deferred } from "@/lib/installation/test-coordination";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { NamespaceState } from "@/lib/installation/namespace-refresh";
import { ActiveNamespaceProvider } from "./active-namespace-provider";

const hooks = vi.hoisted(() => ({
  pathname: "/",
  effect: undefined as undefined | (() => () => void),
  auth: undefined as undefined | ((event: AuthChangeEvent, session?: Session) => void),
  resolved: undefined as undefined | { pathname: string | null; state: NamespaceState },
  resolve: vi.fn(),
  unsubscribe: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => () => void) => {
    hooks.effect = effect;
  },
  useMemo: (get: () => unknown) => get(),
  useState: (initial: typeof hooks.resolved) => [
    hooks.resolved ?? initial,
    (value: typeof hooks.resolved) => {
      hooks.resolved = value;
    },
  ],
}));
vi.mock("next/navigation", () => ({ usePathname: () => hooks.pathname }));
vi.mock("@/lib/installation/namespace", async (original) => ({
  ...(await original<typeof import("@/lib/installation/namespace")>()),
  getOrCreateInstallationId: () => TEST_NAMESPACE.installation_id,
  resolveActiveNamespace: hooks.resolve,
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      onAuthStateChange: (callback: typeof hooks.auth) => {
        hooks.auth = callback;
        return { data: { subscription: { unsubscribe: hooks.unsubscribe } } };
      },
    },
  }),
}));

let cleanup: (() => void) | undefined;
let browser: EventTarget;
let doc: EventTarget & { visibilityState: string };
beforeEach(() => {
  activateTestNamespace();
  hooks.resolved = undefined;
  hooks.pathname = "/";
  hooks.resolve.mockResolvedValue(TEST_NAMESPACE);
  browser = new EventTarget();
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", doc);
});
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function render() {
  return ActiveNamespaceProvider({ children: "stable child/form" });
}
async function mount() {
  render();
  cleanup = hooks.effect!();
  hooks.auth!("INITIAL_SESSION", { user: { id: "account-a" } } as Session);
  await vi.waitFor(() => expect(hooks.resolved?.state.loading).toBe(false));
}

it("does not publish an input-capable owner before the initial Auth identity notification", async () => {
  render();
  cleanup = hooks.effect!();
  browser.dispatchEvent(new Event("online"));
  doc.dispatchEvent(new Event("visibilitychange"));
  // Flush the startup turn while deliberately holding INITIAL_SESSION.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(hooks.resolve).not.toHaveBeenCalled();
  expect(render().props.value.namespace).toBeNull();
  hooks.auth!("INITIAL_SESSION", { user: { id: "account-a" } } as Session);
  await vi.waitFor(() => expect(hooks.resolved?.state.namespace).toEqual(TEST_NAMESPACE));
  expect(hooks.resolve).toHaveBeenCalledOnce();
});

it("ignores an already queued initial Auth callback after unmount", async () => {
  render();
  cleanup = hooks.effect!();
  const stale = hooks.auth!;
  cleanup();
  cleanup = undefined;
  stale("INITIAL_SESSION", { user: { id: "account-a" } } as Session);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(hooks.resolve).not.toHaveBeenCalled();
});

it("lets an explicit retry recover when the startup Auth event could not establish a session", async () => {
  render();
  cleanup = hooks.effect!();
  hooks.resolve.mockRejectedValueOnce(new NamespaceTransportError());
  hooks.auth!("INITIAL_SESSION");
  await vi.waitFor(() => expect(hooks.resolved?.state.error).toBe(true));
  expect(render().props.value.namespace).toBeNull();
  render().props.value.retry();
  await vi.waitFor(() => expect(hooks.resolved?.state.namespace).toEqual(TEST_NAMESPACE));
  expect(hooks.resolve).toHaveBeenCalledTimes(2);
});

it("revalidates auth, visible return and online events without replacing children or binding", async () => {
  await mount();
  const namespace = hooks.resolved!.state.namespace;
  const token = installationRuntime.capture(TEST_NAMESPACE)!;
  // An offline notification alone must not suspend the established Queue-only
  // local input path. Server transports independently verify current authority.
  browser.dispatchEvent(new Event("offline"));
  expect(hooks.resolve).toHaveBeenCalledTimes(1);
  expect(hooks.resolved!.state.namespace).toBe(namespace);
  expect(installationRuntime.isCurrent(token)).toBe(true);
  for (const event of ["SIGNED_IN", "TOKEN_REFRESHED", "USER_UPDATED"] as const) {
    const calls = hooks.resolve.mock.calls.length;
    hooks.auth!(event);
    expect(hooks.resolved!.state.namespace).toBeNull();
    await vi.waitFor(() => expect(hooks.resolve).toHaveBeenCalledTimes(calls + 1));
    await vi.waitFor(() => expect(hooks.resolved!.state.namespace).toBe(namespace));
  }
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(hooks.resolve).toHaveBeenCalledTimes(4);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(hooks.resolve).toHaveBeenCalledTimes(5));
  browser.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(hooks.resolve).toHaveBeenCalledTimes(6));
  expect(installationRuntime.isCurrent(token)).toBe(true);
  expect(render().props.children).toBe("stable child/form");
  cleanup!();
  cleanup = undefined;
  browser.dispatchEvent(new Event("online"));
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(hooks.unsubscribe).toHaveBeenCalledOnce();
  expect(hooks.resolve).toHaveBeenCalledTimes(6);
});

it("signed-out and navigation after re-login cannot publish an old account response", async () => {
  await mount();
  const old = deferred<ActiveNamespace | null>();
  hooks.resolve.mockReturnValueOnce(old.promise);
  hooks.auth!("TOKEN_REFRESHED");
  await vi.waitFor(() => expect(hooks.resolve).toHaveBeenCalledTimes(2));
  hooks.auth!("SIGNED_OUT");
  expect(hooks.resolved!.state.namespace).toBeNull();
  cleanup!();
  const next = {
    ...TEST_NAMESPACE,
    binding_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    auth_context_id: crypto.randomUUID(),
  };
  hooks.resolve.mockResolvedValue(next);
  hooks.pathname = "/surveys/new";
  expect(render().props.value.namespace).toBeNull(); // mask the old route before its effect
  cleanup = hooks.effect!();
  hooks.auth!("INITIAL_SESSION", { user: { id: "account-b" } } as Session);
  await vi.waitFor(() => expect(hooks.resolved!.state.namespace).toEqual(next));
  old.resolve(TEST_NAMESPACE);
  await Promise.resolve();
  expect(hooks.resolved!.state.namespace).toEqual(next);
  expect(installationRuntime.capture(TEST_NAMESPACE)).toBeNull();
});

it("same-Account focus/network failure retains only local access; a different Account never inherits it", async () => {
  await mount();
  const account = { user: { id: "account-a" } } as Session;
  hooks.auth!("INITIAL_SESSION", account);
  await vi.waitFor(() => expect(hooks.resolve).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(hooks.resolved!.state.namespace).toEqual(TEST_NAMESPACE));
  const token = installationRuntime.captureLocal(TEST_NAMESPACE)!;
  hooks.resolve.mockRejectedValue(new NamespaceTransportError());
  hooks.auth!("SIGNED_IN", account);
  expect(hooks.resolved!.state.localNamespace).toEqual(TEST_NAMESPACE);
  await vi.waitFor(() => expect(hooks.resolved!.state.loading).toBe(false));
  expect(hooks.resolved!.state.localNamespace).toEqual(TEST_NAMESPACE);
  expect(installationRuntime.isCurrent(token)).toBe(false);
  expect(installationRuntime.isLocalCurrent(token)).toBe(true);
  hooks.auth!("SIGNED_IN", { user: { id: "account-b" } } as Session);
  expect(hooks.resolved!.state.localNamespace).toBeUndefined();
  expect(installationRuntime.captureLocal(TEST_NAMESPACE)).toBeNull();
  await vi.waitFor(() => expect(hooks.resolved!.state.loading).toBe(false));
  expect(hooks.resolved!.state.namespace).toBeNull();
  expect(hooks.resolved!.state.localNamespace).toBeUndefined();
});

it("a null initial-session recheck is not sign-out, but canonical absence and SIGNED_OUT revoke local access", async () => {
  await mount();
  hooks.resolve.mockRejectedValue(new NamespaceTransportError());
  hooks.auth!("INITIAL_SESSION");
  await vi.waitFor(() => expect(hooks.resolved!.state.loading).toBe(false));
  expect(hooks.resolved!.state.localNamespace).toEqual(TEST_NAMESPACE);
  hooks.resolve.mockResolvedValue(null);
  hooks.auth!("INITIAL_SESSION");
  await vi.waitFor(() => expect(hooks.resolved!.state.loading).toBe(false));
  expect(hooks.resolved!.state.localNamespace).toBeUndefined();
  expect(installationRuntime.captureLocal(TEST_NAMESPACE)).toBeNull();
  hooks.auth!("SIGNED_OUT");
  expect(hooks.resolved!.state.namespace).toBeNull();
});
