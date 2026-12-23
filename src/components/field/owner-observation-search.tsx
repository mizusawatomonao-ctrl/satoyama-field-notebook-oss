"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { secondaryButtonClass } from "@/components/ui";
import {
  observationSearchPage,
  type ObservationSearchInput,
  type ObservationSearchPage,
} from "@/lib/field/owner-observation-search-contract";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { MediaUnavailable, withNativeMediaContext } from "@/lib/media/native-v2/browser";
import type { ActiveNamespace } from "@/lib/queue/db";
import { formatInstant } from "@/lib/time/zoned";
import { ObservationDeletePanel } from "./observation-delete-panel";
import { TestRecordCleanup } from "./test-record-cleanup";

type Filters = {
  from: string;
  through: string;
  unnamed: boolean;
  withoutAttachments: boolean;
  surveyId?: string;
};
type Cursor = ObservationSearchInput["cursor"];
type Position = { filters: Filters; cursors: Cursor[] };
const initial = { from: "", through: "", unnamed: false, withoutAttachments: false };
let returnPosition: { key: string; position: Position; scroll: number } | undefined;

function surveyName(row: ObservationSearchPage["rows"][number]) {
  return [
    row.surveyLabel,
    formatInstant(row.surveyStartedAt, row.surveyTimeZone),
    row.surveyId.slice(0, 8),
  ]
    .filter(Boolean)
    .join(" ・ ");
}

export function OwnerObservationSearch({ withAttachments }: { withAttachments: boolean }) {
  const { namespace, loading } = useActiveNamespace();
  const binding = namespace ? bindingKey(namespace) : "";
  const key = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => {
      const token = namespace && installationRuntime.capture(namespace);
      return token ? `${bindingKey(token.namespace)}:${token.generation}` : "";
    },
    () => "",
  );
  useEffect(() => {
    if (!loading && returnPosition && returnPosition.key !== binding) returnPosition = undefined;
  }, [binding, loading]);
  if (namespace?.auth_kind !== "permanent" || !key)
    return <p role="status">本人の認証と端末の状態を確認しています。</p>;
  return (
    <SearchBody
      key={key}
      binding={binding}
      namespace={namespace}
      withAttachments={withAttachments}
    />
  );
}

function SearchBody({
  binding,
  namespace,
  withAttachments,
}: {
  binding: string;
  namespace: ActiveNamespace;
  withAttachments: boolean;
}) {
  const [restored] = useState(() => (returnPosition?.key === binding ? returnPosition : undefined));
  const [position, setPosition] = useState<Position>(
    restored?.position ?? { filters: initial, cursors: [undefined] },
  );
  const [draft, setDraft] = useState(position.filters);
  const [page, setPage] = useState<ObservationSearchPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [cleanupRevision, setCleanupRevision] = useState(0);
  const [selected, setSelected] = useState<ObservationSearchPage["rows"][number] | null>(null);

  const [identityLost, setIdentityLost] = useState(false);
  const forgetPrivateSearch = useCallback(() => {
    returnPosition = undefined;
    setDraft(initial);
    setPage(null);
    setSelected(null);
    setIdentityLost(true);
    setLoading(false);
    setError("本人または端末の認可を確認できません。");
  }, []);

  useEffect(() => {
    if (identityLost) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { filters, cursors } = position;
    let frame = 0;
    async function load() {
      try {
        const result = await withNativeMediaContext(namespace, signal, async (context) => {
          const input: ObservationSearchInput = {
            action: "observation_search",
            surveyId: filters.surveyId,
            from: filters.from ? new Date(filters.from).toISOString() : undefined,
            through: filters.through ? new Date(filters.through).toISOString() : undefined,
            unnamed: filters.unnamed,
            ...(filters.withoutAttachments && { withoutAttachments: true }),
            cursor: cursors.at(-1),
          };
          const response = await fetch("/api/test-delete", {
            method: "POST",
            cache: "no-store",
            redirect: "error",
            headers: { ...(await context.bearerHeaders()), "Content-Type": "application/json" },
            body: JSON.stringify(input),
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]),
          });
          context.assertCurrent();
          if (response.status === 401 || response.status === 403) throw new MediaUnavailable();
          if (!response.ok) throw new Error("search_unavailable");
          return observationSearchPage.parse(await response.json());
        });
        if (signal.aborted) return;
        setPage(result);
        if (restored && returnPosition === restored) {
          returnPosition = undefined;
          frame = requestAnimationFrame(() => window.scrollTo(0, restored.scroll));
        }
      } catch (failure) {
        if (signal.aborted) return;
        setPage(null);
        setSelected(null);
        if (failure instanceof MediaUnavailable) {
          forgetPrivateSearch();
        } else {
          setError("検索結果を取得できません。通信状態を確認して再試行してください。");
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
    };
  }, [position, attempt, namespace, restored, identityLost, forgetPrivateSearch]);

  function prepareSearch() {
    setLoading(true);
    setError("");
    setPage(null);
  }
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft.from && draft.through && draft.from > draft.through) {
      setError("終了日時は開始日時以降に設定してください。");
      return;
    }
    prepareSearch();
    setIdentityLost(false);
    setSelected(null);
    setPosition({ filters: draft, cursors: [undefined] });
  }
  function move(cursors: Cursor[]) {
    prepareSearch();
    setSelected(null);
    setPosition({ ...position, cursors });
  }
  function savePosition() {
    returnPosition = { key: binding, position, scroll: window.scrollY };
  }
  const surveys = new Map(page?.rows.map((row) => [row.surveyId, surveyName(row)]));
  if (draft.surveyId && !surveys.has(draft.surveyId)) {
    surveys.set(draft.surveyId, `調査 ${draft.surveyId.slice(0, 8)}`);
  }

  return (
    <>
      <section className="space-y-4" aria-labelledby="own-observation-search">
        <h2 id="own-observation-search" className="font-semibold">
          自分の観察を探す
        </h2>
        <form onSubmit={search} className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1">
              観察日時の開始
              <input
                className="min-w-0 rounded border p-2"
                type="datetime-local"
                value={draft.from}
                onChange={(e) => setDraft({ ...draft, from: e.target.value })}
              />
            </label>
            <label className="grid gap-1">
              観察日時の終了
              <input
                className="min-w-0 rounded border p-2"
                type="datetime-local"
                value={draft.through}
                onChange={(e) => setDraft({ ...draft, through: e.target.value })}
              />
            </label>
          </div>
          <label className="grid min-w-0 gap-1">
            調査（表示した記録から選択）
            <select
              className="w-full rounded border p-2"
              value={draft.surveyId ?? ""}
              onChange={(e) => setDraft({ ...draft, surveyId: e.target.value || undefined })}
            >
              <option value="">すべての調査</option>
              {[...surveys].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <input
              type="checkbox"
              checked={draft.unnamed}
              onChange={(e) => setDraft({ ...draft, unnamed: e.target.checked })}
            />{" "}
            名前未入力のみ
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft.withoutAttachments}
              onChange={(e) => setDraft({ ...draft, withoutAttachments: e.target.checked })}
            />
            添付なしのみ
          </label>
          <button type="submit" className={secondaryButtonClass} disabled={loading}>
            検索する
          </button>
        </form>
        <p aria-live="polite">
          {loading ? "検索中" : error || (!page?.rows.length ? "該当する観察はありません。" : "")}
        </p>
        {page?.rows.length ? (
          <ul className="space-y-2">
            {page.rows.map((row) => (
              <li key={row.id} className="space-y-1 rounded border p-3 [overflow-wrap:anywhere]">
                <Link
                  href={`/observations/${row.id}/edit`}
                  prefetch={false}
                  onClick={savePosition}
                  className="block font-semibold text-accent underline"
                >
                  {row.name ?? "名前未入力の観察"}
                </Link>
                <p>
                  {formatInstant(row.observedAt, row.surveyTimeZone)} ／ {surveyName(row)}
                </p>
                {row.attachmentState ? (
                  <p className="text-sm">
                    {row.attachmentState === "history_only" ? "添付なし・履歴あり" : "添付なし"}
                  </p>
                ) : null}
                {row.note ? <p className="whitespace-pre-wrap text-sm">{row.note}</p> : null}
                {withAttachments ? (
                  <button
                    type="button"
                    className={secondaryButtonClass}
                    aria-expanded={selected?.id === row.id}
                    onClick={() => setSelected(selected?.id === row.id ? null : row)}
                  >
                    {selected?.id === row.id ? "整理を閉じる" : "この観察の整理を開く"}
                  </button>
                ) : null}
                {selected?.id === row.id ? (
                  <ObservationDeletePanel
                    observationId={row.id}
                    surveyId={row.surveyId}
                    timeZone={row.surveyTimeZone}
                    embedded
                    onCandidateChanged={() => setCleanupRevision((value) => value + 1)}
                    onDisposed={() => {
                      prepareSearch();
                      setSelected(null);
                      setAttempt((value) => value + 1);
                      setCleanupRevision((value) => value + 1);
                    }}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {position.cursors.length > 1 ? (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={loading}
              onClick={() => move(position.cursors.slice(0, -1))}
            >
              前のページ
            </button>
          ) : null}
          {page?.next ? (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={loading}
              onClick={() => move([...position.cursors, page.next ?? undefined])}
            >
              次のページ
            </button>
          ) : null}
        </div>
      </section>
      {!identityLost ? (
        <TestRecordCleanup
          key={cleanupRevision}
          withAttachments={withAttachments}
          onIdentityLost={forgetPrivateSearch}
          onDisposed={() => {
            prepareSearch();
            setSelected(null);
            setAttempt((value) => value + 1);
          }}
        />
      ) : null}
    </>
  );
}
