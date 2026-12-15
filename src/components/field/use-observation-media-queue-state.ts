"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { getQueueDb, queueItemsForNamespace } from "@/lib/queue/db";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";

export function useObservationMediaQueueState(observationId: string) {
  const { namespace } = useActiveNamespace();
  const activeNamespaceKey = namespace ? bindingKey(namespace) : null;
  const items = useLiveQuery(async () => {
    const token = namespace && installationRuntime.capture(namespace);
    if (!namespace || !token) return { key: null, rows: [] };
    const rows = (await queueItemsForNamespace(getQueueDb(namespace), namespace)).filter(
      (item) =>
        item.disposition === "active" &&
        item.kind === "media" &&
        item.observation_server_id === observationId &&
        item.state !== "synced",
    );
    return { key: installationRuntime.isCurrent(token) ? activeNamespaceKey : null, rows };
  }, [observationId, activeNamespaceKey]);

  const current = namespace && items?.key === activeNamespaceKey ? items.rows : undefined;
  return {
    loading: Boolean(namespace) && current === undefined,
    hasQueuedMedia: Boolean(current?.length),
    hasFailedMedia: Boolean(current?.some((item) => item.state === "failed")),
  };
}
