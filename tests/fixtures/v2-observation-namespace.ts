import { useSyncExternalStore } from "react";
import { NamespaceTransportError } from "../../src/lib/auth/availability";
import {
  NamespaceRevalidator,
  type NamespaceState,
} from "../../src/lib/installation/namespace-refresh";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { namespace as initial } from "./lf-e0-namespace";
export let namespace = { ...initial };
let ready = { namespace, loading: false, error: false };
const waiting = { namespace: null, loading: true, error: false };
let custody: (NamespaceState & { retry: () => void }) | undefined;
let custodyRevalidator: NamespaceRevalidator | undefined;
const subscribers = new Set<() => void>();
function subscribe(notify: () => void) {
  subscribers.add(notify);
  const stop = installationRuntime.subscribe(notify);
  return () => {
    subscribers.delete(notify);
    stop();
  };
}

export function useActiveNamespace() {
  return useSyncExternalStore(
    subscribe,
    () => custody ?? (installationRuntime.capture(namespace) ? ready : waiting),
    () => waiting,
  );
}
export function installCustodyAuthFixture() {
  const retry = () => void custodyRevalidator?.refresh(true);
  custodyRevalidator = new NamespaceRevalidator(
    installationRuntime,
    () => namespace.installation_id,
    async (signal) => {
      const response = await fetch("/synthetic-verify", { signal });
      if (response.status === 503) throw new NamespaceTransportError();
      return response.ok ? namespace : null;
    },
    (state) => {
      custody = { ...state, retry };
      for (const notify of subscribers) notify();
    },
  );
  window.addEventListener("online", retry);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") retry();
  });
  void custodyRevalidator.refresh(false);
}

export function signOutCustodyFixture() {
  custodyRevalidator?.signedOut();
}

export function switchBinding() {
  namespace = { ...namespace, binding_epoch: namespace.binding_epoch + 1 };
  ready = { namespace, loading: false, error: false };
  installationRuntime.activate(namespace);
  void custodyRevalidator?.refresh(false);
}
export async function refreshBinding() {
  const ticket = installationRuntime.beginRevalidation();
  await installationRuntime.revalidate(ticket, namespace.installation_id, async () => {
    await fetch("/synthetic-verify");
    return namespace;
  });
}
