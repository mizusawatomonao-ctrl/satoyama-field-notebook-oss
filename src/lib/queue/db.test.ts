import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { FieldQueueDb, namespacedRecordId, namespaceColumns, type QueueItem } from "./db";
import { isDue, markFailed, markRetryNow, markSynced, markSyncing } from "./state";
import { TEST_NAMESPACE } from "./test-fixtures";

function item(local_id: string, partial: Partial<QueueItem> = {}): QueueItem {
  return {
    recorded_authz_version: 2,
    ...namespaceColumns(TEST_NAMESPACE),
    id: namespacedRecordId(TEST_NAMESPACE, local_id),
    local_id,
    kind: "observation",
    parent_local_id: null,
    survey_id: "s",
    server_id: null,
    observation_server_id: null,
    state: "pending",
    disposition: "active",
    attempts: 0,
    next_attempt_at: 0,
    last_error_category: null,
    last_error_message: null,
    label: "x",
    payload: {} as QueueItem["payload"],
    created_at: 0,
    updated_at: 0,
    ...partial,
  };
}

describe("FieldQueueDb", () => {
  it("persists items and blobs durably keyed by local_id", async () => {
    const db = new FieldQueueDb("test-persist");
    await db.queue_items.add(item("a"));
    await db.media_blobs.add({
      ...namespaceColumns(TEST_NAMESPACE),
      id: namespacedRecordId(TEST_NAMESPACE, "m"),
      local_id: "m",
      blob: new Blob(["x"], { type: "image/jpeg" }),
      mime: "image/jpeg",
      size: 1,
    });
    expect((await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "a")))?.state).toBe(
      "pending",
    );
    expect((await db.media_blobs.get(namespacedRecordId(TEST_NAMESPACE, "m")))?.size).toBe(1);
    await db.delete();
  });

  it("the same local_id can never be enqueued twice (primary key)", async () => {
    const db = new FieldQueueDb("test-dup");
    await db.queue_items.add(item("a"));
    await expect(db.queue_items.add(item("a"))).rejects.toThrow();
    expect(await db.queue_items.count()).toBe(1);
    await db.delete();
  });

  it("claiming is atomic: a second concurrent claim of the same item sees it as not due", async () => {
    const db = new FieldQueueDb("test-claim");
    await db.queue_items.add(item("a"));
    const claim = () =>
      db.transaction("rw", db.queue_items, async () => {
        const fresh = await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "a"));
        if (!fresh || !isDue(fresh, 1)) return false;
        await db.queue_items.put(markSyncing(fresh, 1));
        return true;
      });
    const results = await Promise.all([claim(), claim()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await db.delete();
  });

  it("failed items are kept with their error and become due after retry", async () => {
    const db = new FieldQueueDb("test-failed");
    await db.queue_items.add(item("a"));
    const failed = markFailed(
      (await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "a")))!,
      "NETWORK",
      "offline",
      100,
    );
    await db.queue_items.put(failed);
    expect((await db.queue_items.toArray()).filter((row) => row.state === "failed")).toHaveLength(
      1,
    );
    await db.queue_items.put(markRetryNow(failed, 200));
    const due = (await db.queue_items.toArray()).filter((i) => isDue(i, 200));
    expect(due.map((i) => i.local_id)).toEqual(["a"]);
    await db.delete();
  });

  it("synced items keep their server id and are excluded from due items", async () => {
    const db = new FieldQueueDb("test-synced");
    await db.queue_items.add(item("a"));
    await db.queue_items.put(
      markSynced((await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "a")))!, "srv-1", 5),
    );
    const all = await db.queue_items.toArray();
    expect(all[0].server_id).toBe("srv-1");
    expect(all.filter((i) => isDue(i, Infinity))).toEqual([]);
    await db.delete();
  });
});
