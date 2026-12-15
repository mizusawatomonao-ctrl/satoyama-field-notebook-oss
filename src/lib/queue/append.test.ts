import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { getQueueDb as getQueueDbForNamespace, namespacedRecordId, type MediaPayload } from "./db";
import {
  enqueueObservationMedia as enqueueObservationMediaForNamespace,
  retryItem as retryItemForNamespace,
  runSync as runSyncForNamespace,
  getSyncSnapshot,
  onSyncProgress,
  recoverInterrupted as recoverInterruptedForNamespace,
  type EnqueueMediaFile,
} from "./sync";
import { activateTestNamespace, TEST_NAMESPACE } from "./test-fixtures";
import { prepareMediaUpload, confirmMediaUpload, syncObservation } from "../field/sync-actions";
import { uploadOriginal } from "../media/upload";
import { extractFromBuffer } from "../media/metadata/extract";
import { buildStoragePath } from "../media/validate";

vi.mock("@/lib/field/sync-actions", () => ({
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
}));
vi.mock("@/lib/media/upload", () => ({ uploadOriginal: vi.fn() }));
activateTestNamespace();
const getQueueDb = () => getQueueDbForNamespace(TEST_NAMESPACE);
const queueKey = (id: string) => namespacedRecordId(TEST_NAMESPACE, id);
const enqueueObservationMedia = (
  nextTarget: Parameters<typeof enqueueObservationMediaForNamespace>[1],
  files: Parameters<typeof enqueueObservationMediaForNamespace>[2],
  maxBytes: number,
) => enqueueObservationMediaForNamespace(TEST_NAMESPACE, nextTarget, files, maxBytes, 2);
const retryItem = (id: string) => retryItemForNamespace(TEST_NAMESPACE, id);
const runSync = () => runSyncForNamespace(TEST_NAMESPACE);
const recoverInterrupted = () => recoverInterruptedForNamespace(TEST_NAMESPACE);
const target = {
  observationId: "11111111-1111-4111-8111-111111111111",
  surveyId: "22222222-2222-4222-8222-222222222222",
  maxDisplayOrder: -1,
};
it("keeps the progress snapshot stable between notifications and unsubscribes cleanly", async () => {
  const initial = getSyncSnapshot();
  vi.spyOn(Date, "now").mockReturnValue(12345);
  expect(getSyncSnapshot()).toBe(initial);
  await enqueueObservationMedia(target, [file()], 100);
  vi.stubGlobal("navigator", { onLine: true });
  vi.mocked(prepareMediaUpload).mockResolvedValue({
    ok: false,
    category: "STORAGE",
    message: "synthetic failure",
  });
  const listener = vi.fn(() => {
    const snapshot = getSyncSnapshot();
    expect(getSyncSnapshot()).toBe(snapshot);
  });
  const unsubscribe = onSyncProgress(listener);
  await runSync();
  expect(listener).toHaveBeenCalled();
  expect(getSyncSnapshot()).toBeGreaterThan(initial);
  const stable = getSyncSnapshot();
  vi.mocked(Date.now).mockReturnValue(99999);
  expect(getSyncSnapshot()).toBe(stable);
  unsubscribe();
  listener.mockClear();
  await runSync();
  expect(listener).not.toHaveBeenCalled();
});
function file(mime = "image/jpeg"): EnqueueMediaFile {
  return {
    local_id: "never-reuse-import-id",
    blob: new Blob(["synthetic"], { type: mime }),
    mime,
    size: 9,
    name: "synthetic",
    lastModified: null,
    media_role: "original",
  };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it.each([false, true])(
  "coalesces active retries, including follow-up work=%s, without duplicate uploads",
  async (thirdScan) => {
    vi.stubGlobal("navigator", { onLine: true });
    const db = getQueueDb();
    const ids = await enqueueObservationMedia(target, [file(), file(), file()], 100);
    for (const id of ids.slice(1))
      await db.queue_items.update(queueKey(id), {
        state: "failed",
        next_attempt_at: Date.now() + 3600000,
      });
    const entered = [gate(), gate()];
    const releases = [gate(), gate()];
    const serverIds = ids.map(() => crypto.randomUUID());
    vi.mocked(prepareMediaUpload).mockImplementation(async (raw) => {
      const input = raw as { client_sync_id: string };
      const index = ids.indexOf(input.client_sync_id);
      if (index < 2) {
        entered[index].release();
        await releases[index].promise;
      }
      return {
        ok: true,
        id: serverIds[index],
        bucket: "media",
        storage_path: `${input.client_sync_id}.jpg`,
        uploaded: false,
      };
    });
    vi.mocked(uploadOriginal).mockResolvedValue(undefined);
    vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: "confirmed", uploaded: true });
    const active = runSync();
    await entered[0].promise;
    await recoverInterrupted();
    expect((await db.queue_items.get(queueKey(ids[0])))?.state).toBe("syncing");
    await retryItem(ids[1]);
    for (let i = 0; i < 5; i++) expect(runSync()).toBe(active);
    releases[0].release();
    await entered[1].promise;
    if (thirdScan) {
      await retryItem(ids[2]);
      for (let i = 0; i < 5; i++) expect(runSync()).toBe(active);
    }
    releases[1].release();
    await active;
    expect(uploadOriginal).toHaveBeenCalledTimes(thirdScan ? 3 : 2);
    expect(new Set(vi.mocked(uploadOriginal).mock.calls.map((call) => call[4].path)).size).toBe(
      thirdScan ? 3 : 2,
    );
    expect(await db.queue_items.count()).toBe(3);
    expect(await db.queue_items.get(queueKey(ids[1]))).toMatchObject({
      state: "synced",
      local_id: ids[1],
      server_id: serverIds[1],
    });
    const idleRun = runSync();
    expect(idleRun).not.toBe(active);
    await idleRun;
    expect(uploadOriginal).toHaveBeenCalledTimes(thirdScan ? 3 : 2);
  },
);

it("recovers interrupted items when this runtime is idle", async () => {
  const [id] = await enqueueObservationMedia(target, [file()], 100);
  await getQueueDb().queue_items.update(queueKey(id), { state: "syncing" });
  await recoverInterrupted();
  expect((await getQueueDb().queue_items.get(queueKey(id)))?.state).toBe("pending");
  expect(await (await getQueueDb().media_blobs.get(queueKey(id)))!.blob.text()).toBe("synthetic");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  await getQueueDb().queue_items.clear();
  await getQueueDb().media_blobs.clear();
});

it("enqueues originals for an empty saved observation with fresh identities and exact blobs, without an observation item", async () => {
  const files = [file(), file("video/mp4")];
  const ids = await enqueueObservationMedia(target, files, 100);
  expect(new Set(ids).size).toBe(2);
  const items = await getQueueDb().queue_items.bulkGet(ids.map(queueKey));
  for (const [index, item] of items.entries()) {
    expect(item).toMatchObject({
      local_id: ids[index],
      kind: "media",
      parent_local_id: null,
      observation_server_id: target.observationId,
      server_id: null,
      payload: { display_order: index, source_local_id: null, media_role: "original" },
    });
    expect(ids[index]).not.toBe(files[index].local_id);
    expect(await (await getQueueDb().media_blobs.get(queueKey(ids[index])))!.blob.text()).toBe(
      "synthetic",
    );
  }
  expect(await getQueueDb().queue_items.count()).toBe(2);
});

it("reserves orders after server and pending entries, including concurrent local appends with a stale snapshot", async () => {
  const first = await enqueueObservationMedia(
    { ...target, maxDisplayOrder: 7 },
    [file(), file()],
    100,
  );
  const before = await getQueueDb().queue_items.bulkGet(first.map(queueKey));
  const next = (
    await Promise.all([
      enqueueObservationMedia(target, [file()], 100),
      enqueueObservationMedia(target, [file()], 100),
    ])
  ).flat();
  const orders = (await getQueueDb().queue_items.bulkGet([...first, ...next].map(queueKey))).map(
    (i) => (i!.payload as MediaPayload).display_order,
  );
  expect(orders.slice(0, 2)).toEqual([8, 9]);
  expect(orders.slice(2).sort()).toEqual([10, 11]);
  expect(await getQueueDb().queue_items.bulkGet(first.map(queueKey))).toEqual(before);
  expect(await (await getQueueDb().media_blobs.get(queueKey(first[0])))!.blob.text()).toBe(
    "synthetic",
  );
});

it("rejects an entire batch at the order limit without writing items or blobs", async () => {
  await expect(
    enqueueObservationMedia({ ...target, maxDisplayOrder: 999 }, [file(), file()], 100),
  ).rejects.toThrow("上限");
  expect(await getQueueDb().queue_items.count()).toBe(0);
  expect(await getQueueDb().media_blobs.count()).toBe(0);
  const [id] = await enqueueObservationMedia({ ...target, maxDisplayOrder: 999 }, [file()], 100);
  expect(
    ((await getQueueDb().queue_items.get(queueKey(id)))!.payload as MediaPayload).display_order,
  ).toBe(1000);
});

it("rolls back queue items and blobs together if Blob persistence fails", async () => {
  vi.spyOn(getQueueDb().media_blobs, "add").mockRejectedValueOnce(new Error("synthetic quota"));
  await expect(enqueueObservationMedia(target, [file()], 100)).rejects.toThrow("synthetic quota");
  expect(await getQueueDb().queue_items.count()).toBe(0);
  expect(await getQueueDb().media_blobs.count()).toBe(0);
});

it("rejects evidence and invalid files without silently assigning lineage", async () => {
  await expect(
    enqueueObservationMedia(target, [{ ...file(), source_local_id: "old" }], 100),
  ).rejects.toThrow("原本");
  await expect(
    enqueueObservationMedia(target, [{ ...file(), media_role: "supporting_evidence" }], 100),
  ).rejects.toThrow("原本");
  await expect(enqueueObservationMedia(target, [file("text/plain")], 100)).rejects.toThrow("形式");
  expect(await getQueueDb().queue_items.count()).toBe(0);
});

it("retains appended bytes offline and after interruption; retry reuses client identity, object key and independent extraction", async () => {
  const extraction = await extractFromBuffer({
    buffer: new ArrayBuffer(0),
    filename: null,
    lastModified: null,
  });
  const [id] = await enqueueObservationMedia(
    target,
    [{ ...file(), extraction, captured_at: "2026-08-23T01:00:00Z", captured_at_source: "manual" }],
    100,
  );
  const before = await getQueueDb().queue_items.get(queueKey(id));
  vi.stubGlobal("navigator", { onLine: false });
  await runSync();
  expect(prepareMediaUpload).not.toHaveBeenCalled();
  expect(await getQueueDb().queue_items.get(queueKey(id))).toEqual(before);
  vi.stubGlobal("navigator", { onLine: true });
  const serverId = crypto.randomUUID();
  const path = buildStoragePath("synthetic-owner", target.observationId, id, "image/jpeg");
  vi.mocked(prepareMediaUpload).mockResolvedValue({
    ok: true,
    id: serverId,
    storage_path: path,
    bucket: "media",
    uploaded: false,
  });
  vi.mocked(uploadOriginal)
    .mockRejectedValueOnce(new Error("storage: synthetic interruption"))
    .mockResolvedValueOnce(undefined);
  vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: serverId, uploaded: true });
  await runSync();
  expect((await getQueueDb().queue_items.get(queueKey(id)))?.state).toBe("failed");
  expect(await (await getQueueDb().media_blobs.get(queueKey(id)))!.blob.text()).toBe("synthetic");
  await retryItem(id);
  await runSync();
  expect(await getQueueDb().queue_items.get(queueKey(id))).toMatchObject({
    local_id: id,
    server_id: serverId,
    state: "synced",
    payload: before!.payload,
  });
  expect(prepareMediaUpload).toHaveBeenCalledTimes(2);
  expect(vi.mocked(prepareMediaUpload).mock.calls[0]).toEqual(
    vi.mocked(prepareMediaUpload).mock.calls[1],
  );
  expect(prepareMediaUpload).toHaveBeenCalledWith(
    expect.objectContaining({
      client_sync_id: id,
      observation_id: target.observationId,
      source_media_asset_id: null,
      extraction,
      captured_at_source: "manual",
    }),
  );
  expect(vi.mocked(uploadOriginal).mock.calls.map((call) => call[4].path)).toEqual([path, path]);
  expect(syncObservation).not.toHaveBeenCalled();
  expect(await getQueueDb().media_blobs.get(queueKey(id))).toBeUndefined();
});
