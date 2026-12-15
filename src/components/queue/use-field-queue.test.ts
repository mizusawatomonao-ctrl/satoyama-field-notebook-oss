import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getQueueDb as getQueueDbForNamespace,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type QueueItem,
} from "@/lib/queue/db";
import { useFieldQueue } from "./use-field-queue";

const hooks = vi.hoisted(() => ({
  effect: undefined as undefined | (() => () => void),
  notify: undefined as undefined | (() => void),
  router: { refresh: vi.fn() },
  run: vi.fn(async () => {}),
  namespace: {
    installation_id: "00000000-0000-4000-8000-000000000011",
    auth_context_id: "00000000-0000-4000-8000-000000000012",
    participant_id: "00000000-0000-4000-8000-000000000013",
    binding_id: "00000000-0000-4000-8000-000000000014",
    binding_epoch: 1,
    auth_kind: "permanent",
  } satisfies ActiveNamespace,
}));
vi.mock("react", () => ({
  useEffect: (effect: () => () => void) => {
    hooks.effect = effect;
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => hooks.router }));
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: () => [] }));
vi.mock("@/components/installation/active-namespace-provider", () => ({
  useActiveNamespace: () => ({ namespace: hooks.namespace, loading: false, error: false }),
}));
vi.mock("@/lib/queue/sync", () => ({
  runSync: hooks.run,
  recoverInterrupted: vi.fn(async () => {}),
  pruneSynced: vi.fn(async () => {}),
  onSyncProgress: (callback: () => void) => {
    hooks.notify = callback;
    return () => {
      hooks.notify = undefined;
    };
  },
}));
let cleanup: (() => void) | undefined;
let browser: EventTarget;
let doc: EventTarget;
const getQueueDb = () => getQueueDbForNamespace(hooks.namespace);
const queueKey = (id: string) => namespacedRecordId(hooks.namespace, id);
beforeEach(() => {
  browser = new EventTarget();
  doc = new EventTarget();
  vi.stubGlobal(
    "window",
    Object.assign(browser, { setInterval: vi.fn(() => 1), clearInterval: vi.fn() }),
  );
  vi.stubGlobal("document", Object.assign(doc, { visibilityState: "visible" }));
});
afterEach(async () => {
  cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  await getQueueDb().queue_items.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
async function complete(
  id: string,
  observationId: string,
  kind: "media" | "observation" = "media",
) {
  const item: QueueItem = {
    ...namespaceColumns(hooks.namespace),
    id: queueKey(id),
    local_id: id,
    kind,
    parent_local_id: null,
    survey_id: "survey",
    server_id: id,
    observation_server_id: observationId,
    state: "synced",
    disposition: "active",
    attempts: 1,
    next_attempt_at: 0,
    last_error_category: null,
    last_error_message: null,
    label: "synthetic",
    payload: {} as QueueItem["payload"],
    created_at: 0,
    updated_at: 0,
  };
  await getQueueDb().queue_items.put(item);
}
async function mount(observationId?: string, serverMediaIds: string[] = []) {
  // React hooks are mocked above to exercise the real effect and its cleanup.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useFieldQueue("survey", observationId, serverMediaIds);
  cleanup = hooks.effect!();
  await vi.waitFor(() => expect(hooks.run).toHaveBeenCalled());
}
async function settle() {
  // Allow the serialized IndexedDB refresh read to finish before negative assertions.
  await new Promise((resolve) => setTimeout(resolve, 40));
}
it("refreshes only for new media completions of the current observation", async () => {
  await complete("already-synced", "current");
  await mount("current", ["already-synced"]);
  hooks.notify!();
  await settle();
  expect(hooks.router.refresh).not.toHaveBeenCalled();
  await complete("other-media", "other");
  await complete("observation-row", "current", "observation");
  hooks.notify!();
  await settle();
  expect(hooks.router.refresh).not.toHaveBeenCalled();
  await complete("new-current", "current");
  hooks.notify!();
  await vi.waitFor(() => expect(hooks.router.refresh).toHaveBeenCalledTimes(1));
  hooks.notify!();
  hooks.notify!();
  await settle();
  expect(hooks.router.refresh).toHaveBeenCalledTimes(1);
});

it("reconciles completion during initialization against the server snapshot, then stops refreshing once represented", async () => {
  // This completion is already synced before the hook's first local read, but
  // was absent from the server response. It must not become an ignored baseline.
  await complete("during-init", "current");
  await mount("current", []);
  await vi.waitFor(() => expect(hooks.router.refresh).toHaveBeenCalledTimes(1));
  cleanup!();
  hooks.run.mockClear();
  await mount("current", ["during-init"]);
  hooks.notify!();
  await settle();
  expect(hooks.router.refresh).toHaveBeenCalledTimes(1);
});

it("processes a completion arriving while the first reconciliation read is in flight", async () => {
  const db = getQueueDb();
  const collection = db.queue_items.where("state").equals("synced");
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const collectionPrototype = Object.getPrototypeOf(collection) as typeof collection;
  vi.spyOn(collectionPrototype, "toArray").mockImplementationOnce(() => {
    started();
    return Dexie.Promise.resolve(blocked).then(() => []);
  });
  await mount("current");
  await entered;
  await complete("in-flight", "current");
  hooks.notify!();
  release();
  await vi.waitFor(() => expect(hooks.router.refresh).toHaveBeenCalledTimes(1));
});

it("a failed queue read does not poison subsequent reconciliation", async () => {
  await complete("not-rendered", "current");
  const read = vi.spyOn(getQueueDb().queue_items, "where").mockImplementationOnce(() => {
    throw new Error("synthetic read failure");
  });
  await mount("current");
  await settle();
  expect(hooks.router.refresh).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalled();
  hooks.notify!();
  await vi.waitFor(() => expect(hooks.router.refresh).toHaveBeenCalledTimes(1));
});
it("preserves unscoped survey completion refresh behavior", async () => {
  await mount();
  await complete("other", "other");
  hooks.notify!();
  await vi.waitFor(() => expect(hooks.router.refresh).toHaveBeenCalledTimes(1));
});
it("removes visibility/online listeners across unmount and remount and cancels queued refreshes", async () => {
  await mount("current");
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(hooks.run).toHaveBeenCalledTimes(2);
  hooks.notify!();
  cleanup!();
  cleanup = undefined;
  doc.dispatchEvent(new Event("visibilitychange"));
  browser.dispatchEvent(new Event("online"));
  expect(hooks.run).toHaveBeenCalledTimes(2);
  expect(window.clearInterval).toHaveBeenCalledWith(1);
  await settle();
  expect(hooks.router.refresh).not.toHaveBeenCalled();
  hooks.run.mockClear();
  await mount("current");
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(hooks.run).toHaveBeenCalledTimes(2);
});
