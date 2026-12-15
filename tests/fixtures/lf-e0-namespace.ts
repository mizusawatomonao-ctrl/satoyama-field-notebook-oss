/** Test-only substitute for the server-verified provider. No app route imports this. */
import { useSyncExternalStore } from "react";
import { installationRuntime } from "../../src/lib/installation/runtime";

export const namespace = {
  installation_id: "00000000-0000-4000-8000-000000000001",
  auth_context_id: "00000000-0000-4000-8000-000000000002",
  participant_id: "00000000-0000-4000-8000-000000000003",
  binding_id: "00000000-0000-4000-8000-000000000004",
  binding_epoch: 1,
  auth_kind: "permanent" as const,
};
const ready = { namespace, loading: false, error: false };
const waiting = { namespace: null, loading: true, error: false };
export async function resolveActiveNamespace() {
  // Canonical verification is independent of the runtime's own exclusive freeze.
  return namespace;
}
export function useActiveNamespace() {
  return useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => (installationRuntime.capture(namespace) ? ready : waiting),
    () => waiting,
  );
}
