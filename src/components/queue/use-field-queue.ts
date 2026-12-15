"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useLiveQuery } from "dexie-react-hooks";
import { getQueueDb, queueItemsForNamespace, type QueueItem } from "@/lib/queue/db";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { onSyncProgress, pruneSynced, recoverInterrupted, runSync } from "@/lib/queue/sync";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";

/** Live queue items (optionally for one survey) + automatic sync triggers. */
export function useFieldQueue(
  surveyId?: string,
  observationId?: string,
  serverMediaIds: string[] = [],
): QueueItem[] {
  const router = useRouter();
  const { namespace } = useActiveNamespace();
  const activeNamespaceKey = namespace ? bindingKey(namespace) : null;
  const serverMediaKey = JSON.stringify([...serverMediaIds].sort());
  const items = useLiveQuery(async () => {
    if (!namespace) return { key: null, rows: [] };
    const token = installationRuntime.capture(namespace);
    if (!token) return { key: null, rows: [] };
    const db = getQueueDb(namespace);
    const scoped = (await queueItemsForNamespace(db, namespace)).filter(
      (item) => item.disposition === "active",
    );
    const all = surveyId ? scoped.filter((item) => item.survey_id === surveyId) : scoped;
    return {
      key: installationRuntime.isCurrent(token) ? activeNamespaceKey : null,
      rows: all.sort((a, b) => b.created_at - a.created_at),
    };
  }, [surveyId, activeNamespaceKey]);

  useEffect(() => {
    let cancelled = false;
    if (!namespace) return;
    let syncedSeen = 0;
    const represented = new Set<string>(JSON.parse(serverMediaKey));
    const refreshRequested = new Set<string>();
    const readObservationSynced = () =>
      queueItemsForNamespace(getQueueDb(namespace), namespace).then((items) =>
        items.filter(
          (item) =>
            item.state === "synced" &&
            item.kind === "media" &&
            item.observation_server_id === observationId,
        ),
      );
    const kick = () => {
      void runSync(namespace);
    };
    let refreshes = Promise.resolve();
    const scheduleRefresh = () => {
      // Reconcile against server identities, including on mount. A completion
      // before/during subscription setup cannot be absorbed into a local baseline.
      refreshes = refreshes
        .then(async () => {
          if (cancelled) return;
          if (observationId) {
            const rows = await readObservationSynced();
            if (cancelled) return;
            const missing = rows.filter(
              (i) =>
                i.server_id && !represented.has(i.server_id) && !refreshRequested.has(i.server_id),
            );
            if (missing.length) {
              router.refresh();
              for (const item of missing) refreshRequested.add(item.server_id!);
            }
          } else {
            // Preserve the existing survey-page refresh behavior.
            const n = (await queueItemsForNamespace(getQueueDb(namespace), namespace)).filter(
              (item) => item.state === "synced",
            ).length;
            if (cancelled) return;
            if (n !== syncedSeen) {
              syncedSeen = n;
              router.refresh();
            }
          }
        })
        .catch(() => {
          /* No sensitive logging; the next notification can retry the read. */
        });
    };
    const unsubscribe = onSyncProgress(scheduleRefresh);
    if (observationId) scheduleRefresh();
    void (async () => {
      try {
        await recoverInterrupted(namespace);
        await pruneSynced(namespace);
        if (!cancelled) kick();
      } catch {
        /* Later online/visibility/timer triggers remain available. */
      }
    })();
    window.addEventListener("online", kick);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") kick();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const interval = window.setInterval(kick, 30_000);
    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener("online", kick);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(interval);
    };
  }, [router, observationId, serverMediaKey, activeNamespaceKey, namespace]);

  // Dexie may retain the previous query result until the new one resolves.
  // Never render that previous account/binding's labels or counts.
  return namespace && items?.key === activeNamespaceKey ? items.rows : [];
}
