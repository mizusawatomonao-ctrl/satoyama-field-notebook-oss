import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FieldQueueDb,
  LEGACY_DB_NAME,
  detectLegacyDatabase,
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  queueItemsForNamespace,
  type ActiveNamespace,
  type QueueItem,
} from "./db";
import { pruneSynced, recoverInterrupted, retryItem, runSync } from "./sync";
import { syncObservation } from "@/lib/field/sync-actions";
import { activateTestNamespace, TEST_NAMESPACE } from "./test-fixtures";
import { installationRuntime } from "@/lib/installation/runtime";
import { deferred } from "@/lib/installation/test-coordination";

vi.mock("@/lib/field/sync-actions", () => ({
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
}));

const OTHER_NAMESPACE: ActiveNamespace = Object.freeze({
  ...TEST_NAMESPACE,
  auth_context_id: "00000000-0000-4000-8000-000000000102",
  participant_id: "00000000-0000-4000-8000-000000000103",
  binding_id: "00000000-0000-4000-8000-000000000104",
});

function item(
  namespace: ActiveNamespace,
  localId: string,
  patch: Partial<QueueItem> = {},
): QueueItem {
  return {
    recorded_authz_version: 2,
    ...namespaceColumns(namespace),
    id: namespacedRecordId(namespace, localId),
    local_id: localId,
    kind: "observation",
    parent_local_id: null,
    survey_id: "same-survey-id",
    server_id: null,
    observation_server_id: null,
    state: "pending",
    disposition: "active",
    attempts: 0,
    next_attempt_at: 0,
    last_error_category: null,
    last_error_message: null,
    label: namespace.participant_id,
    payload: { survey_id: "same-survey-id" } as QueueItem["payload"],
    created_at: 0,
    updated_at: 0,
    ...patch,
  };
}

beforeEach(() => {
  activateTestNamespace(TEST_NAMESPACE);
  vi.stubGlobal("navigator", { onLine: true });
  vi.mocked(syncObservation).mockResolvedValue({
    ok: true,
    id: "server-observation",
    created: true,
  });
});

afterEach(async () => {
  const db = getQueueDb(TEST_NAMESPACE);
  await db.transaction(
    "rw",
    db.queue_items,
    db.media_blobs,
    db.tus_resume,
    db.switch_journals,
    async () => {
      await Promise.all([
        db.queue_items.clear(),
        db.media_blobs.clear(),
        db.tus_resume.clear(),
        db.switch_journals.clear(),
      ]);
    },
  );
  await Dexie.delete(LEGACY_DB_NAME);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("installation IndexedDB namespaces", () => {
  it.each([
    { binding_id: "00000000-0000-4000-8000-000000000104" },
    { binding_epoch: 2 },
    { auth_kind: "anonymous" as const },
  ])("rejects stale dispatch and late server results after %j", async (patch) => {
    const db = getQueueDb(TEST_NAMESPACE);
    await db.queue_items.add(item(TEST_NAMESPACE, "old-operation"));
    const response = deferred<Awaited<ReturnType<typeof syncObservation>>>();
    vi.mocked(syncObservation).mockReturnValueOnce(response.promise);
    const pending = runSync(TEST_NAMESPACE);
    await vi.waitFor(() => expect(syncObservation).toHaveBeenCalledOnce());
    installationRuntime.activate({ ...TEST_NAMESPACE, ...patch });
    response.resolve({ ok: true, id: "server-observation", created: true });
    await pending;
    expect(
      (await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "old-operation")))?.state,
    ).toBe("syncing");
    await runSync(TEST_NAMESPACE);
    expect(syncObservation).toHaveBeenCalledOnce();
  });

  it("a same-binding refresh waits without stranding or redispatching an in-flight Queue row", async () => {
    const db = getQueueDb(TEST_NAMESPACE);
    await db.queue_items.add(item(TEST_NAMESPACE, "stable-operation"));
    const response = deferred<Awaited<ReturnType<typeof syncObservation>>>();
    vi.mocked(syncObservation).mockReturnValueOnce(response.promise);
    const pending = runSync(TEST_NAMESPACE);
    await vi.waitFor(() => expect(syncObservation).toHaveBeenCalledOnce());
    const ticket = installationRuntime.beginRevalidation();
    response.resolve({ ok: true, id: "server-observation", created: true });
    await Promise.resolve();
    await installationRuntime.revalidate(ticket, TEST_NAMESPACE.installation_id, async () => ({
      ...TEST_NAMESPACE,
    }));
    await pending;
    expect(
      (await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "stable-operation")))?.state,
    ).toBe("synced");
    expect(syncObservation).toHaveBeenCalledOnce();
  });
  it("isolates duplicate local and Survey IDs, counts, rows and blobs", async () => {
    const db = getQueueDb(TEST_NAMESPACE);
    expect(getQueueDb(OTHER_NAMESPACE)).toBe(db);
    await db.queue_items.bulkAdd([
      item(TEST_NAMESPACE, "duplicate"),
      item(OTHER_NAMESPACE, "duplicate"),
    ]);
    await db.media_blobs.bulkAdd([
      {
        ...namespaceColumns(TEST_NAMESPACE),
        id: namespacedRecordId(TEST_NAMESPACE, "duplicate"),
        local_id: "duplicate",
        blob: new Blob(["A"]),
        mime: "image/jpeg",
        size: 1,
      },
      {
        ...namespaceColumns(OTHER_NAMESPACE),
        id: namespacedRecordId(OTHER_NAMESPACE, "duplicate"),
        local_id: "duplicate",
        blob: new Blob(["B"]),
        mime: "image/jpeg",
        size: 1,
      },
    ]);

    const a = await queueItemsForNamespace(db, TEST_NAMESPACE);
    const b = await queueItemsForNamespace(db, OTHER_NAMESPACE);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].label).toBe(TEST_NAMESPACE.participant_id);
    expect(b[0].label).toBe(OTHER_NAMESPACE.participant_id);
    expect(
      await (await db.media_blobs.get(
        namespacedRecordId(TEST_NAMESPACE, "duplicate"),
      ))!.blob.text(),
    ).toBe("A");
    expect(
      await (await db.media_blobs.get(
        namespacedRecordId(OTHER_NAMESPACE, "duplicate"),
      ))!.blob.text(),
    ).toBe("B");
  });

  it("scopes retry, interrupted recovery and pruning", async () => {
    const db = getQueueDb(TEST_NAMESPACE);
    await db.queue_items.bulkAdd([
      item(TEST_NAMESPACE, "failed", { state: "failed", next_attempt_at: 999 }),
      item(OTHER_NAMESPACE, "failed", { state: "failed", next_attempt_at: 999 }),
      item(TEST_NAMESPACE, "stuck", { state: "syncing" }),
      item(OTHER_NAMESPACE, "stuck", { state: "syncing" }),
      item(TEST_NAMESPACE, "old", { state: "synced", server_id: "a", updated_at: 0 }),
      item(OTHER_NAMESPACE, "old", { state: "synced", server_id: "b", updated_at: 0 }),
    ]);
    await retryItem(TEST_NAMESPACE, "failed");
    await recoverInterrupted(TEST_NAMESPACE);
    await pruneSynced(TEST_NAMESPACE, 1);

    expect((await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "failed")))?.state).toBe(
      "pending",
    );
    expect((await db.queue_items.get(namespacedRecordId(OTHER_NAMESPACE, "failed")))?.state).toBe(
      "failed",
    );
    expect((await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "stuck")))?.state).toBe(
      "pending",
    );
    expect((await db.queue_items.get(namespacedRecordId(OTHER_NAMESPACE, "stuck")))?.state).toBe(
      "syncing",
    );
    expect(await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "old"))).toBeUndefined();
    expect(await db.queue_items.get(namespacedRecordId(OTHER_NAMESPACE, "old"))).toBeDefined();
  });

  it("dispatches only the explicitly active namespace", async () => {
    const db = getQueueDb(TEST_NAMESPACE);
    await db.queue_items.bulkAdd([item(TEST_NAMESPACE, "a"), item(OTHER_NAMESPACE, "b")]);
    await runSync(TEST_NAMESPACE);
    expect(syncObservation).toHaveBeenCalledTimes(1);
    expect(syncObservation).toHaveBeenCalledWith(expect.objectContaining({ client_sync_id: "a" }));
    expect((await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "a")))?.state).toBe(
      "synced",
    );
    expect((await db.queue_items.get(namespacedRecordId(OTHER_NAMESPACE, "b")))?.state).toBe(
      "pending",
    );
  });

  it("detects but never adopts or dispatches the fixed legacy database", async () => {
    const legacy = new FieldQueueDb(LEGACY_DB_NAME);
    await legacy.open();
    legacy.close();
    expect(await detectLegacyDatabase()).toBe("present");
    await runSync(TEST_NAMESPACE);
    expect(syncObservation).not.toHaveBeenCalled();
  });
});
