"use client";

import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { detectLegacyDatabase, getQueueDb, queueItemsForNamespace } from "@/lib/queue/db";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";

/** Global "unsynced N" indicator + service-worker registration. */
export function SyncBadge() {
  const [online, setOnline] = useState(true);
  const [legacy, setLegacy] = useState<"absent" | "present" | "unknown">("absent");
  const { namespace } = useActiveNamespace();
  const activeKey = namespace ? bindingKey(namespace) : null;
  const counts = useLiveQuery(async () => {
    const token = namespace && installationRuntime.capture(namespace);
    if (!namespace || !token) return { key: null, total: 0, failed: 0 };
    const db = getQueueDb(namespace);
    const items = (await queueItemsForNamespace(db, namespace)).filter(
      (item) => item.state !== "synced" && item.disposition === "active",
    );
    return {
      key: installationRuntime.isCurrent(token) ? activeKey : null,
      total: items.length,
      failed: items.filter((i) => i.state === "failed").length,
    };
  }, [activeKey]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    void detectLegacyDatabase().then(setLegacy);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  if (
    !namespace ||
    !counts ||
    counts.key !== activeKey ||
    (counts.total === 0 && online && legacy === "absent")
  )
    return null;
  return (
    <div
      role="status"
      className="mx-4 mb-4 rounded-md border border-amber-500/60 bg-amber-100 px-3 py-2 text-sm text-amber-900"
    >
      {!online ? "オフライン" : null}
      {!online && counts.total > 0 ? " ・ " : null}
      {counts.total > 0 ? `未送信 ${counts.total} 件` : null}
      {counts.failed > 0 ? `（失敗 ${counts.failed}）` : null}
      {legacy === "present"
        ? `${counts.total > 0 || !online ? " ・ " : ""}旧形式データは隔離中`
        : null}
      {legacy === "unknown"
        ? `${counts.total > 0 || !online ? " ・ " : ""}旧形式データの確認不可（隔離扱い）`
        : null}
    </div>
  );
}
