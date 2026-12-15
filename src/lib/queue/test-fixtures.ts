import type { ActiveNamespace } from "./db";
import { installationRuntime, type RuntimePrimitives } from "@/lib/installation/runtime";

export const TEST_NAMESPACE: ActiveNamespace = Object.freeze({
  installation_id: "00000000-0000-4000-8000-000000000001",
  auth_context_id: "00000000-0000-4000-8000-000000000002",
  participant_id: "00000000-0000-4000-8000-000000000003",
  binding_id: "00000000-0000-4000-8000-000000000004",
  binding_epoch: 1,
  auth_kind: "permanent",
});

const TEST_PRIMITIVES: RuntimePrimitives = {
  createChannel: () => ({ postMessage: () => undefined, close: () => undefined, onmessage: null }),
  requestLock: async (_name, _mode, callback) => callback(),
};

export function activateTestNamespace(namespace = TEST_NAMESPACE): void {
  installationRuntime.setPrimitivesForTests(TEST_PRIMITIVES);
  installationRuntime.activate(namespace);
}
