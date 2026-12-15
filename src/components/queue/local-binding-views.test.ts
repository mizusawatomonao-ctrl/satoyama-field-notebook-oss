import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import {
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type QueueItem,
} from "@/lib/queue/db";
import { useFieldQueue } from "./use-field-queue";
import { SyncBadge } from "./sync-badge";
import { useObservationMediaQueueState } from "@/components/field/use-observation-media-queue-state";

const hooks = vi.hoisted(() => ({
  namespace: null as ActiveNamespace | null,
  result: undefined as unknown,
  query: undefined as undefined | (() => Promise<unknown>),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: () => undefined,
  useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => Promise<unknown>) => {
    hooks.query = query;
    return hooks.result;
  },
}));
vi.mock("@/components/installation/active-namespace-provider", () => ({
  useActiveNamespace: () => ({
    namespace: hooks.namespace,
    loading: !hooks.namespace,
    error: false,
  }),
}));
vi.mock("@/lib/queue/sync", () => ({
  runSync: vi.fn(),
  recoverInterrupted: vi.fn(),
  pruneSynced: vi.fn(),
  onSyncProgress: () => () => undefined,
}));

beforeEach(() => {
  installationRuntime.invalidate(TEST_NAMESPACE);
  activateTestNamespace();
  hooks.namespace = TEST_NAMESPACE;
  hooks.result = undefined;
});
afterEach(async () => {
  await getQueueDb(TEST_NAMESPACE).queue_items.clear();
});

const sentinel: QueueItem = {
  recorded_authz_version: 2,
  ...namespaceColumns(TEST_NAMESPACE),
  id: namespacedRecordId(TEST_NAMESPACE, "sentinel"),
  local_id: "sentinel",
  kind: "media",
  parent_local_id: null,
  survey_id: "survey",
  server_id: null,
  observation_server_id: "observation",
  state: "failed",
  disposition: "active",
  attempts: 0,
  next_attempt_at: 0,
  last_error_category: null,
  last_error_message: null,
  label: "synthetic private filename",
  payload: {} as QueueItem["payload"],
  created_at: 0,
  updated_at: 0,
};
// React hooks are mocked to exercise the production query/render boundary.
// eslint-disable-next-line react-hooks/rules-of-hooks
const field = () => useFieldQueue("survey");
// eslint-disable-next-line react-hooks/rules-of-hooks
const media = () => useObservationMediaQueueState("observation");

it.each([
  { binding_id: "00000000-0000-4000-8000-000000000104" },
  { binding_epoch: 2 },
  { auth_kind: "anonymous" as const },
  {
    participant_id: "00000000-0000-4000-8000-000000000103",
    auth_context_id: "00000000-0000-4000-8000-000000000102",
  },
])("does not render cached rows, filenames, media hints or counts under %j", (patch) => {
  const next = { ...TEST_NAMESPACE, ...patch };
  installationRuntime.activate(next);
  hooks.namespace = next;
  const staleKey = bindingKey(TEST_NAMESPACE);
  hooks.result = { key: staleKey, rows: [sentinel] };
  expect(field()).toEqual([]);
  expect(media()).toMatchObject({ hasQueuedMedia: false, hasFailedMedia: false });
  hooks.result = { key: staleKey, total: 1, failed: 1 };
  expect(SyncBadge()).toBeNull();
});

it("an unresolved refresh hides even a cached result of the same binding", () => {
  installationRuntime.beginRevalidation();
  hooks.namespace = null;
  hooks.result = { key: bindingKey(TEST_NAMESPACE), rows: [sentinel] };
  expect(field()).toEqual([]);
  expect(media()).toMatchObject({ hasQueuedMedia: false, hasFailedMedia: false });
  hooks.result = { key: bindingKey(TEST_NAMESPACE), total: 1, failed: 1 };
  expect(SyncBadge()).toBeNull();
});

it("publishes only a live current-binding query and rejects a late old read", async () => {
  await getQueueDb(TEST_NAMESPACE).queue_items.add(sentinel);
  field();
  const fieldQuery = hooks.query!;
  expect(await fieldQuery()).toMatchObject({ key: bindingKey(TEST_NAMESPACE), rows: [sentinel] });
  media();
  const mediaQuery = hooks.query!;
  expect(await mediaQuery()).toMatchObject({ key: bindingKey(TEST_NAMESPACE), rows: [sentinel] });
  SyncBadge();
  const countQuery = hooks.query!;
  expect(await countQuery()).toEqual({ key: bindingKey(TEST_NAMESPACE), total: 1, failed: 1 });
  const next = { ...TEST_NAMESPACE, binding_epoch: 2 };
  installationRuntime.activate(next);
  expect(await fieldQuery()).toEqual({ key: null, rows: [] });
  expect(await mediaQuery()).toEqual({ key: null, rows: [] });
  expect(await countQuery()).toEqual({ key: null, total: 0, failed: 0 });
});
