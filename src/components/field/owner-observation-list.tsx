"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Card, EmptyState, secondaryButtonClass } from "@/components/ui";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import {
  observationListPath,
  parseObservationList,
  type ObservationListRequest,
} from "@/lib/media/observation-list-contract";
import {
  syncedDerivativeCache,
  type ListCacheCandidate,
} from "@/lib/media/synced-derivative-cache";
import { getQueueDb, queueItemsForNamespace, type ActiveNamespace } from "@/lib/queue/db";
import { NativeMediaSummary, type ListMediaCheck } from "./native-media-summary";

type ListRow = { id: string; content: ReactNode };
type ListSnapshot = {
  token: ContextToken;
  rows: ListRow[];
  media: Map<string, string[]>;
};
type ListProps = {
  account: string;
  survey: string;
  rows: ListRow[];
  photoControls: ReactNode;
  showThumbnail: boolean;
  generateThumbnail: boolean;
};
type Confirmed = {
  rows: ListRow[];
  checks: Map<string, ListMediaCheck>;
  fences: Map<string, string>;
  blocked: Set<string>;
};

// Same-document navigation retains the last accepted list. A new document
// fetches observations again, including when the user chooses 再読み込み.
const snapshots = new Map<string, ListSnapshot>();
const pending = new WeakSet<ListSnapshot>();
if (typeof window !== "undefined") {
  installationRuntime.subscribe(() => {
    for (const [key, snapshot] of snapshots) {
      if (installationRuntime.isCurrent(snapshot.token) || pending.has(snapshot)) continue;
      pending.add(snapshot);
      void installationRuntime.waitForCurrent(snapshot.token).then((current) => {
        pending.delete(snapshot);
        if (!current && snapshots.get(key) === snapshot) snapshots.delete(key);
      });
    }
  });
}

export function OwnerObservationList(props: ListProps) {
  const pathname = usePathname();
  const { namespace, loading, error } = useActiveNamespace();
  const identity = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => {
      const token = namespace && installationRuntime.capture(namespace);
      return token && namespace?.auth_kind === "permanent"
        ? JSON.stringify([
            props.account,
            bindingKey(token.namespace),
            token.generation,
            props.survey,
          ])
        : "";
    },
    () => "",
  );
  const [restoring, setRestoring] = useState(false);
  useEffect(() => {
    const hide = (event: PageTransitionEvent) => {
      if (event.persisted) flushSync(() => setRestoring(true));
    };
    const show = () => setRestoring(false);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, []);
  if (pathname !== `/surveys/${props.survey}`) return null;
  if (!namespace || !identity || loading || error || restoring) {
    return (
      <ListCard photoControls={props.photoControls}>
        <p role="status">{error ? "観察一覧を確認できませんでした。" : "観察一覧を確認中"}</p>
      </ListCard>
    );
  }
  return <ConfirmedList key={identity} {...props} identity={identity} namespace={namespace} />;
}

function ListCard({
  count,
  photoControls,
  children,
}: {
  count?: number;
  photoControls: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card title={count === undefined ? "観察" : `観察（${count} 件）`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {photoControls}
        <button
          type="button"
          className={secondaryButtonClass}
          onClick={() => window.location.reload()}
        >
          再読み込み
        </button>
      </div>
      {children}
    </Card>
  );
}

function ConfirmedList({
  account,
  survey,
  rows,
  photoControls,
  showThumbnail,
  generateThumbnail,
  identity,
  namespace,
}: ListProps & { identity: string; namespace: ActiveNamespace }) {
  const [previous] = useState(() => snapshots.get(identity));
  const [initialRows] = useState(() => rows);
  const [localRows, setLocalRows] = useState<ListRow[]>([]);
  const [view, setView] = useState<Confirmed | "unavailable">();
  useEffect(() => {
    // Keep the survey's existing Queue-triggered refresh for records first
    // saved on this binding. Other newly seen server rows wait for explicit reload.
    const known = new Set((previous?.rows ?? initialRows).map((row) => row.id));
    const added = rows.filter((row) => !known.has(row.id));
    const token = installationRuntime.capture(namespace);
    if (!added.length || !token) return;
    let active = true;
    void queueItemsForNamespace(getQueueDb(namespace), namespace)
      .then((items) => {
        if (!active || !installationRuntime.isCurrent(token)) return;
        const synced = new Set(
          items
            .filter(
              (item) =>
                item.kind === "observation" &&
                item.state === "synced" &&
                item.disposition === "active" &&
                item.survey_id === survey,
            )
            .map((item) => item.server_id),
        );
        setLocalRows((prior) => {
          const seen = new Set(prior.map((row) => row.id));
          const additions = added.filter((row) => synced.has(row.id) && !seen.has(row.id));
          return additions.length ? [...additions, ...prior] : prior;
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [initialRows, namespace, previous, rows, survey]);

  useEffect(() => {
    const controller = new AbortController();
    void withNativeMediaContext(namespace, controller.signal, async (context) => {
      const latest = snapshots.get(identity) ?? previous;
      const known = [
        ...localRows.filter((row) => !latest?.media.has(row.id)),
        ...(latest?.rows ?? initialRows),
      ];
      const ids = known.map((row) => row.id);
      const fences = new Map(
        ids.map((id) => [id, syncedDerivativeCache.observationSnapshot(namespace, id)]),
      );
      const [headers, candidates] = await Promise.all([
        context.bearerHeaders(account),
        showThumbnail
          ? syncedDerivativeCache.listCandidates(context, new Set(ids))
          : new Map<string, ListCacheCandidate>(),
      ]);
      const input: ObservationListRequest = {
        survey,
        binding: [
          namespace.installation_id,
          namespace.auth_context_id,
          namespace.participant_id,
          namespace.binding_id,
          namespace.binding_epoch,
          "permanent",
        ],
        rows: ids.map((id) => ({ id, media: latest?.media.get(id) ?? null })),
        candidates: Object.fromEntries(
          [...candidates].map(([id, candidate]) => [id, candidate.value]),
        ),
        images: showThumbnail,
      };
      const response = await fetch(observationListPath, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(input),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]),
      });
      if (!response.ok) throw new Error("observation_list_unavailable");
      const result = parseObservationList(await response.json(), input);
      context.assertCurrent();
      if (!result) throw new Error("observation_list_unavailable");
      const blocked = await syncedDerivativeCache.fencedObservations(namespace, ids);
      const checks = new Map<string, ListMediaCheck>();
      const media = new Map<string, string[]>();
      for (const row of result) {
        const representative =
          row.entries.find((entry) => entry.media_type === "image") ?? row.entries[0];
        const match =
          row.decision === "match" && representative
            ? candidates.get(representative.media_asset_id)
            : undefined;
        checks.set(row.id, { row, match, account });
        media.set(
          row.id,
          row.entries.map((entry) => entry.media_asset_id),
        );
      }
      const removed = new Set(
        ids.filter(
          (id) =>
            !media.has(id) ||
            latest?.media.get(id)?.some((asset) => !media.get(id)?.includes(asset)),
        ),
      );
      for (const [id, candidate] of candidates)
        if (!media.get(candidate.value.observation)?.includes(id))
          removed.add(candidate.value.observation);
      for (const id of removed) {
        context.assertCurrent();
        await syncedDerivativeCache.reconcileObservation(namespace, id, media.get(id) ?? []);
      }
      context.assertCurrent();
      const confirmed = known.filter((row) => checks.has(row.id));
      snapshots.delete(identity);
      snapshots.set(identity, { token: context.token, rows: confirmed, media });
      if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
      setView({ rows: confirmed, checks, fences, blocked });
    }).catch(() => {
      if (!controller.signal.aborted) setView("unavailable");
    });
    return () => controller.abort();
  }, [account, identity, initialRows, localRows, namespace, previous, showThumbnail, survey]);

  const confirmed = view && view !== "unavailable" ? view : null;
  return (
    <ListCard count={confirmed?.rows.length} photoControls={photoControls}>
      {confirmed ? (
        confirmed.rows.length ? (
          <ul className="divide-y divide-current/10">
            {confirmed.rows.map((row) => (
              <ObservationItem
                key={row.id}
                row={row}
                namespace={namespace}
                blocked={confirmed.blocked.has(row.id)}
                fence={confirmed.fences.get(row.id)}
                check={confirmed.checks.get(row.id)!}
                showThumbnail={showThumbnail}
                generateThumbnail={generateThumbnail}
              />
            ))}
          </ul>
        ) : (
          <EmptyState>表示できる観察はありません。</EmptyState>
        )
      ) : (
        <p role="status">
          {view === "unavailable" ? "観察一覧を確認できませんでした。" : "観察一覧を確認中"}
        </p>
      )}
    </ListCard>
  );
}

function ObservationItem({
  row,
  namespace,
  blocked,
  fence,
  check,
  showThumbnail,
  generateThumbnail,
}: {
  row: ListRow;
  namespace: ActiveNamespace;
  blocked: boolean;
  fence?: string;
  check: ListMediaCheck;
  showThumbnail: boolean;
  generateThumbnail: boolean;
}) {
  const current = useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => syncedDerivativeCache.observationSnapshot(namespace, row.id),
    () => "",
  );
  if (blocked || current !== fence) return null;
  return (
    <li className="py-3">
      <Link
        href={`/observations/${row.id}/edit`}
        prefetch={false}
        className="flex items-start gap-3"
      >
        <NativeMediaSummary
          observationId={row.id}
          deliveryEnabled
          showThumbnail={showThumbnail}
          generateThumbnail={generateThumbnail}
          listCheck={check}
        />
        {row.content}
      </Link>
    </li>
  );
}
