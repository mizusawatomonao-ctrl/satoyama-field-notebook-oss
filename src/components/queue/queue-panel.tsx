"use client";

import { useSyncExternalStore } from "react";
import {
  getUploadProgress,
  getSyncSnapshot,
  onSyncProgress,
  retryAllFailed,
  retryItem,
  runSync,
} from "@/lib/queue/sync";
import type { QueueItem } from "@/lib/queue/db";
import { useFieldQueue } from "./use-field-queue";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";

const STATE_LABEL: Record<QueueItem["state"], string> = {
  pending: "送信待ち",
  syncing: "送信中",
  failed: "失敗",
  synced: "送信済み",
};

function useProgressTick() {
  return useSyncExternalStore(onSyncProgress, getSyncSnapshot, () => 0);
}

/** Per-survey view of local (not yet synchronized) records. Never hides failures. */
export function QueuePanel({
  surveyId,
  observationId,
  serverMediaIds,
  readOnly = false,
}: {
  surveyId: string;
  observationId?: string;
  serverMediaIds?: string[];
  readOnly?: boolean;
}) {
  const items = useFieldQueue(surveyId, observationId, serverMediaIds);
  const { namespace } = useActiveNamespace();
  useProgressTick();
  const unsynced = items.filter(
    (i) => i.state !== "synced" && (!observationId || i.observation_server_id === observationId),
  );
  const failed = unsynced.filter(
    (i) => i.state === "failed" && i.last_error_category !== "READ_ONLY",
  );
  const hasHeld = unsynced.some(
    (i) => i.last_error_category === "READ_ONLY" || i.last_error_category === "TARGET_UNVERIFIED",
  );
  if (!namespace || unsynced.length === 0) return null;

  return (
    <section className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium">端末内の未送信データ（{unsynced.length} 件）</h2>
        {!readOnly ? (
          <div className="flex gap-2">
            {failed.length > 0 ? (
              <button
                type="button"
                onClick={() =>
                  void (
                    observationId
                      ? Promise.all(failed.map((i) => retryItem(namespace, i.local_id)))
                      : retryAllFailed(namespace)
                  ).then(() => runSync(namespace))
                }
                className="rounded-md border border-current/30 px-3 py-2 text-sm"
              >
                失敗を再送
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void runSync(namespace)}
              className="rounded-md border border-current/30 px-3 py-2 text-sm"
            >
              今すぐ送信
            </button>
          </div>
        ) : null}
      </div>
      <ul className="mt-2 divide-y divide-current/10">
        {unsynced.map((item) => {
          const progress = getUploadProgress(item.local_id);
          return (
            <li
              key={item.local_id}
              className="flex items-center justify-between gap-2 py-2 text-sm"
            >
              <span className="min-w-0">
                <span className="block truncate">
                  {item.kind === "media" ? "📎 " : ""}
                  {item.label}
                </span>
                {item.state === "failed" && item.last_error_message ? (
                  <span className="block text-xs text-red-700">
                    {item.last_error_category}: {item.last_error_message}
                  </span>
                ) : null}
                {item.state === "syncing" && progress !== undefined ? (
                  <span className="block text-xs opacity-70">{Math.round(progress * 100)}%</span>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="text-xs">
                  {item.last_error_category === "READ_ONLY" ||
                  item.last_error_category === "TARGET_UNVERIFIED"
                    ? "保留"
                    : STATE_LABEL[item.state]}
                </span>
                {item.state === "failed" &&
                item.last_error_category !== "READ_ONLY" &&
                !readOnly ? (
                  <button
                    type="button"
                    onClick={() =>
                      void retryItem(namespace, item.local_id).then(() => runSync(namespace))
                    }
                    className="rounded-md border border-current/30 px-2 py-1 text-xs"
                  >
                    {item.last_error_category === "TARGET_UNVERIFIED" ? "送信先を再確認" : "再送"}
                  </button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs opacity-70">
        {readOnly
          ? "未送信データはこの端末に保持されています。読み取り専用の間は編集操作を利用できません。"
          : hasHeld
            ? "参照専用・送信先を確認できない項目の自動送信は停止しています。未送信データは端末内に保持され、削除されません。"
            : "圏外でも保存されています。通信が回復すると自動で送信します。失敗した項目は削除されません。"}
      </p>
    </section>
  );
}
