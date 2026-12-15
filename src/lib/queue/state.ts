import type { ErrorCategory, QueueItem, QueueState } from "./db";

/** Pure state-transition helpers for the Field Queue (unit-tested). */

export const MAX_BACKOFF_MS = 5 * 60 * 1000;

export function backoffMs(attempts: number): number {
  // 2s, 4s, 8s … capped at 5 min; the user can always force a retry.
  return Math.min(MAX_BACKOFF_MS, 2000 * 2 ** Math.max(0, attempts - 1));
}

export function isDue(
  item: Pick<QueueItem, "state" | "disposition" | "next_attempt_at" | "last_error_category">,
  now: number,
): boolean {
  return (
    item.disposition === "active" &&
    item.last_error_category !== "READ_ONLY" &&
    item.last_error_category !== "TARGET_UNVERIFIED" &&
    (item.state === "pending" || item.state === "failed") &&
    item.next_attempt_at <= now
  );
}

export function markSyncing(item: QueueItem, now: number): QueueItem {
  return { ...item, state: "syncing", updated_at: now };
}

export function markSynced(item: QueueItem, serverId: string, now: number): QueueItem {
  if (item.disposition !== "active") throw new Error("queue_not_dispatchable");
  return {
    ...item,
    state: "synced",
    server_id: serverId,
    last_error_category: null,
    last_error_message: null,
    updated_at: now,
  };
}

export function markFailed(
  item: QueueItem,
  category: ErrorCategory,
  message: string,
  now: number,
): QueueItem {
  const attempts = item.attempts + 1;
  return {
    ...item,
    state: "failed",
    attempts,
    next_attempt_at: now + backoffMs(attempts),
    last_error_category: category,
    last_error_message: message,
    updated_at: now,
  };
}

/** Manual retry: eligible immediately, attempts preserved for diagnostics. */
export function markRetryNow(item: QueueItem, now: number): QueueItem {
  if (item.last_error_category === "READ_ONLY") return item;
  return {
    ...item,
    last_error_category: null,
    state: "pending",
    next_attempt_at: now,
    updated_at: now,
  };
}

/** A media item may only sync once its parent observation is synced. */
export function parentSatisfied(item: QueueItem, parentState: QueueState | null): boolean {
  if (item.kind !== "media") return true;
  if (item.observation_server_id) return true;
  return parentState === "synced";
}

export function categorize(error: unknown): { category: ErrorCategory; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { category: "NETWORK", message: "オフラインです" };
  }
  if (
    lower.includes("failed to fetch") ||
    lower.includes("network") ||
    lower.includes("load failed")
  ) {
    return { category: "NETWORK", message: "通信に失敗しました" };
  }
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("jwt")) {
    return { category: "AUTHENTICATION", message: "ログインが必要です" };
  }
  if (lower.startsWith("validation:")) {
    return { category: "VALIDATION", message: message.slice("validation:".length).trim() };
  }
  if (lower.startsWith("storage:")) {
    return { category: "STORAGE", message: message.slice("storage:".length).trim() };
  }
  if (lower.startsWith("media_unsupported:")) {
    return {
      category: "MEDIA_UNSUPPORTED",
      message: message.slice("media_unsupported:".length).trim(),
    };
  }
  return { category: "UNKNOWN", message: "送信に失敗しました" };
}
