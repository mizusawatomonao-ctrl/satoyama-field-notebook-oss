import { describe, expect, it } from "vitest";
import type { QueueItem } from "./db";
import {
  backoffMs,
  categorize,
  isDue,
  markFailed,
  markRetryNow,
  markSynced,
  markSyncing,
  parentSatisfied,
} from "./state";
import { namespacedRecordId, namespaceColumns } from "./db";
import { TEST_NAMESPACE } from "./test-fixtures";

function item(partial: Partial<QueueItem> = {}): QueueItem {
  return {
    recorded_authz_version: 2,
    ...namespaceColumns(TEST_NAMESPACE),
    id: namespacedRecordId(TEST_NAMESPACE, "l1"),
    local_id: "l1",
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

describe("queue state machine", () => {
  it("pending → syncing → synced keeps the local id and records the server id", () => {
    const s = markSynced(markSyncing(item(), 10), "srv", 20);
    expect(s.state).toBe("synced");
    expect(s.server_id).toBe("srv");
    expect(s.local_id).toBe("l1");
  });

  it("failure keeps the item with error info and schedules a backoff", () => {
    const f = markFailed(item(), "NETWORK", "offline", 1000);
    expect(f.state).toBe("failed");
    expect(f.attempts).toBe(1);
    expect(f.last_error_category).toBe("NETWORK");
    expect(f.next_attempt_at).toBe(1000 + backoffMs(1));
    expect(isDue(f, 1000)).toBe(false);
    expect(isDue(f, 1000 + backoffMs(1))).toBe(true);
  });

  it("backoff grows and is capped", () => {
    expect(backoffMs(1)).toBe(2000);
    expect(backoffMs(2)).toBe(4000);
    expect(backoffMs(3)).toBe(8000);
    expect(backoffMs(30)).toBe(5 * 60 * 1000);
  });

  it("manual retry makes a failed item due immediately", () => {
    const f = markFailed(item(), "UNKNOWN", "x", 0);
    const r = markRetryNow(f, 50);
    expect(isDue(r, 50)).toBe(true);
    expect(r.attempts).toBe(1);
  });

  it("syncing and synced items are never due", () => {
    expect(isDue(item({ state: "syncing" }), Infinity)).toBe(false);
    expect(isDue(item({ state: "synced" }), Infinity)).toBe(false);
  });

  it("media waits for its parent observation unless attached to a server observation", () => {
    const media = item({ kind: "media", parent_local_id: "l1" });
    expect(parentSatisfied(media, "pending")).toBe(false);
    expect(parentSatisfied(media, "failed")).toBe(false);
    expect(parentSatisfied(media, "synced")).toBe(true);
    expect(parentSatisfied(item({ kind: "media", observation_server_id: "obs" }), null)).toBe(true);
    expect(parentSatisfied(item(), null)).toBe(true);
  });

  it("categorizes errors without leaking raw messages for unknown failures", () => {
    expect(categorize(new Error("TypeError: Failed to fetch")).category).toBe("NETWORK");
    expect(categorize(new Error("validation: 個体数が不正"))).toEqual({
      category: "VALIDATION",
      message: "個体数が不正",
    });
    expect(categorize(new Error("some internal postgres detail"))).toEqual({
      category: "UNKNOWN",
      message: "送信に失敗しました",
    });
  });
});
