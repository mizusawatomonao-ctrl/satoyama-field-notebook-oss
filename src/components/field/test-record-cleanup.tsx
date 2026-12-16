"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  confirmOwnerDelete,
  inspectReceipts,
  ownerDeleteCall,
  readReceipts,
  observationDeleteCall,
  confirmObservationDelete,
  readObservationReceipts,
  inspectObservationReceipts,
} from "@/lib/test-delete/browser";
import type {
  CleanupItem,
  DeleteCursor,
  DeleteJob,
  DeleteSummary,
} from "@/lib/test-delete/contract";
import { buttonClass, secondaryButtonClass } from "@/components/ui";

const labels = {
  done: "完了",
  processing: "処理中（状態照合のみ）",
  attachments_done: "添付整理完了・観察本文の確認中",
  needs_check: "確認が必要",
};
const holdReasons = {
  existing_request: "受付済みです。依頼の状態を照合してください。",
  preview_only: "閲覧用画像だけが同期された観察は現在削除を保留しています。",
  original_retirement: "サーバー原本を退役中または退役済みの観察は現在削除を保留しています。",
  migration_protected: "移行・保存の保護がある観察は現在削除を保留しています。",
  eligibility_unconfirmed: "本人の削除許可または記録の保護条件を確認できません。",
};
const identityUnavailable =
  "本人の確認が必要です。現在の本人認可を確認できません。ログインと通信状態を確認してください。";
function observedAt(value: string | null) {
  return value
    ? new Intl.DateTimeFormat("ja-JP", {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(new Date(value))
    : "日時未入力";
}
function CleanupJobStatus({ job, history = false }: { job: DeleteJob; history?: boolean }) {
  return (
    <>
      <p>
        {history ? "削除を依頼した観察：" : ""}
        {labels[job.status]}
        {history && job.status === "done" && job.checkedAt
          ? `（最終確認：${observedAt(job.checkedAt)}）`
          : ""}
      </p>
      {job.status === "done" && job.checkedAt ? (
        history ? null : (
          <p>最終確認 {observedAt(job.checkedAt)}</p>
        )
      ) : job.lastConfirmedAt ? (
        <p>前回の照合で完了を確認済み（{observedAt(job.lastConfirmedAt)}）</p>
      ) : null}
    </>
  );
}
export function TestRecordCleanup({ withAttachments = false }: { withAttachments?: boolean }) {
  const { namespace } = useActiveNamespace();
  const key = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => {
      const token = namespace && installationRuntime.capture(namespace);
      return token ? `${bindingKey(token.namespace)}:${token.generation}` : "";
    },
    () => "",
  );
  if (!namespace || namespace.auth_kind !== "permanent" || !key)
    return (
      <p role="status">本人の認証と端末の状態を確認しています。ログイン状態を確認してください。</p>
    );
  return <CleanupBody key={key} namespace={namespace} withAttachments={withAttachments} />;
}
function CleanupBody({
  namespace,
  withAttachments,
}: {
  namespace: ActiveNamespace;
  withAttachments: boolean;
}) {
  const call = withAttachments ? observationDeleteCall : ownerDeleteCall;
  const receipts = withAttachments ? readObservationReceipts : readReceipts;
  const confirmDelete = withAttachments ? confirmObservationDelete : confirmOwnerDelete;
  const [items, setItems] = useState<CleanupItem[]>([]);
  const [jobs, setJobs] = useState<DeleteJob[]>([]);
  const [nextCursor, setNextCursor] = useState<DeleteCursor | null>(null);
  const [nextJobsCursor, setNextJobsCursor] = useState<DeleteCursor | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [previews, setPreviews] = useState<
    (DeleteSummary & { token: string; requestId: string; confirmationVersion?: 1 | 2 })[]
  >([]);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("一覧を確認しています。");
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (previews.length) confirmation.current?.focus();
  }, [previews]);
  const lock = useRef(false);
  const controller = useRef(new AbortController());
  const token = useRef(installationRuntime.capture(namespace)).current;
  const current = useCallback(
    (signal: AbortSignal) =>
      token !== null &&
      installationRuntime.isCurrent(token) &&
      signal === controller.current.signal &&
      !signal.aborted,
    [token],
  );
  const clearPrivateDisplay = useCallback(() => {
    setItems([]);
    setJobs([]);
    setSelected([]);
    setPreviews([]);
    setConfirmed(false);
    setNextCursor(null);
    setNextJobsCursor(null);
  }, []);
  const updateJobs = useCallback((changes: DeleteJob[], fromList = false) => {
    setJobs((previous) => {
      const byRequest = new Map(previous.map((job) => [job.requestId, job]));
      for (const job of changes) {
        const prior = byRequest.get(job.requestId);
        if (prior && (prior.observationId !== job.observationId || fromList)) continue;
        const lastConfirmedAt = job.lastConfirmedAt ?? prior?.lastConfirmedAt;
        byRequest.set(job.requestId, { ...job, ...(lastConfirmedAt && { lastConfirmedAt }) });
      }
      return [...byRequest.values()];
    });
  }, []);
  const inspect = useCallback(
    async (signal: AbortSignal, listed: DeleteJob[], includeLocal: boolean) => {
      const checked = (job: DeleteJob) => {
        if (current(signal)) updateJobs([job]);
      };
      if (withAttachments)
        await inspectObservationReceipts(namespace, signal, listed, includeLocal, checked);
      else
        for (const job of await inspectReceipts(namespace, signal, listed, includeLocal))
          checked(job);
    },
    [current, namespace, updateJobs, withAttachments],
  );
  const load = useCallback(
    async (signal: AbortSignal) => {
      const result = await call(namespace, signal, { action: "list" }).catch(() => null);
      if (!current(signal)) return;
      if (result?.status !== "listed") {
        clearPrivateDisplay();
        setMessage("現在一覧を確認できません。認証・通信状態を確認してください。");
        return;
      }
      setItems([...new Map(result.items.map((item) => [item.observationId, item])).values()]);
      setJobs([...new Map(result.jobs.map((job) => [job.requestId, job])).values()]);
      setNextCursor(result.nextCursor);
      setNextJobsCursor(result.nextJobsCursor);
      setSelected([]);
      setPreviews([]);
      setConfirmed(false);
      setMessage(
        result.items.length || result.jobs.length
          ? "対象を選び、削除内容を確認してください。"
          : "表示できる本人の記録はありません。",
      );
      try {
        await inspect(signal, result.jobs, true);
      } catch {
        if (current(signal)) {
          clearPrivateDisplay();
          setMessage(identityUnavailable);
        }
      }
    },
    [namespace, current, call, inspect, clearPrivateDisplay],
  );
  useEffect(() => {
    controller.current = new AbortController();
    const abort = controller.current;
    void load(abort.signal);
    return () => controller.current.abort();
  }, [load]);
  async function loadMore(stream: "observations" | "jobs", signal: AbortSignal) {
    const cursor = stream === "observations" ? nextCursor : nextJobsCursor;
    if (!cursor) return;
    const result = await call(namespace, signal, {
      action: "list",
      stream,
      cursor,
    });
    if (!current(signal)) return;
    if (result.status !== "listed") throw new Error();
    if (stream === "observations") {
      setItems((previous) => [
        ...new Map([...previous, ...result.items].map((i) => [i.observationId, i])).values(),
      ]);
      setNextCursor(result.nextCursor);
    } else {
      updateJobs(result.jobs, true);
      setNextJobsCursor(result.nextJobsCursor);
      await inspect(signal, result.jobs, false);
      if (!current(signal)) return;
    }
    setMessage("さらに読み込みました。削除許可は確認時に再評価します。");
  }
  async function work(action: (signal: AbortSignal) => Promise<void>) {
    if (lock.current || !current(controller.current.signal)) return;
    controller.current.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    lock.current = true;
    setBusy(true);
    try {
      await action(signal);
    } catch {
      if (current(signal)) {
        clearPrivateDisplay();
        setMessage(identityUnavailable);
      }
    } finally {
      lock.current = false;
      if (current(signal)) setBusy(false);
    }
  }
  async function preview(signal: AbortSignal) {
    const values = [];
    let held = 0;
    for (const { observationId } of selectedCandidates) {
      const requestId =
        receipts(namespace).find((r) => r.observationId === observationId)?.requestId ??
        crypto.randomUUID();
      const result = await call(namespace, signal, {
        action: "preview",
        observationId,
        requestId,
      });
      if (!current(signal)) return;
      if (result.status === "unavailable") throw new Error("test_delete_unavailable");
      if (result.status !== "preview") {
        held++;
        continue;
      }
      values.push({
        ...result.summary,
        requestId,
        token: result.token,
        confirmationVersion: result.confirmationVersion,
      });
    }
    setPreviews(values);
    setConfirmed(false);
    setMessage(
      held
        ? `${held}件は状態を確認できないため保留しました。確認できた${values.length}件の削除内容を確認してください。`
        : "削除内容を確認してください。",
    );
  }
  async function confirm(signal: AbortSignal) {
    if (withAttachments && !confirmed) return;
    const batch = [...previews];
    let done = 0;
    let review = false;
    for (const target of batch) {
      const result = await confirmDelete(namespace, signal, target);
      if (!current(signal)) return;
      if (result.status === "unavailable") {
        clearPrivateDisplay();
        setMessage(identityUnavailable);
        return;
      }
      const status =
        result.status === "done" ||
        result.status === "processing" ||
        result.status === "attachments_done"
          ? result.status
          : "needs_check";
      if (result.status === "done") done++;
      if (result.status === "review_again") review = true;
      const requestId = "requestId" in result ? result.requestId : undefined;
      if (
        requestId ||
        result.status === "done" ||
        (!withAttachments && result.status === "processing")
      )
        updateJobs([
          {
            observationId: target.observationId,
            requestId: requestId ?? target.requestId,
            status,
            ...("checkedAt" in result && result.checkedAt ? { checkedAt: result.checkedAt } : {}),
            ...("lastConfirmedAt" in result && result.lastConfirmedAt
              ? { lastConfirmedAt: result.lastConfirmedAt }
              : {}),
          },
        ]);
      setItems((previous) =>
        previous.map((item) =>
          item.observationId === target.observationId
            ? { ...item, eligible: result.status === "review_again" }
            : item,
        ),
      );
    }
    setPreviews([]);
    setConfirmed(false);
    setSelected([]);
    setMessage(
      done === batch.length
        ? "削除が完了しました。端末の原本と書き出しは残っています。"
        : done > 0
          ? "一部完了しました。残りは確認が必要です。完了済みの削除は取り消されません。"
          : review
            ? "記録や許可の状態が変わりました。一覧を読み直し、内容を再確認してください。"
            : "確認が必要です。削除を再送せず、状態を照合してください。",
    );
  }
  const primaryJob = new Map<string, DeleteJob>();
  for (const job of jobs)
    if (!primaryJob.has(job.observationId)) primaryJob.set(job.observationId, job);
  const selectable = items.filter((item) => item.eligible && !primaryJob.has(item.observationId));
  const selectedCandidates = selectable.filter((item) => selected.includes(item.observationId));
  const visibleRequests = new Set(
    (previews.length ? [] : items).map(
      ({ observationId }) => primaryJob.get(observationId)?.requestId,
    ),
  );
  return (
    <section className="space-y-4">
      <p>観察詳細で指定した整理候補と、事前に範囲を確認した調査の観察を表示します。</p>
      <p>
        {withAttachments
          ? "選択した観察の本文・専有の写真と動画・派生画像をまとめて削除します。帰属や保護を確認できない記録は保留します。"
          : "この一覧の観察一式削除は、写真・動画・アップロード予約履歴のない記録が対象です。"}
        端末の撮影原本・写真アプリ・書き出し済みファイルは保持します。
      </p>
      <p role="status" aria-live="polite">
        {message}
      </p>
      {previews.length ? (
        <div
          ref={confirmation}
          tabIndex={-1}
          className="space-y-3 rounded border p-4"
          aria-label="削除内容の確認"
        >
          <h2 className="font-semibold">
            {withAttachments ? "サーバーの観察を削除" : "サーバーのテスト記録を削除"}
          </h2>
          <ul>
            {previews.map((p) => (
              <li key={p.observationId} className="my-3 space-y-1 break-words">
                {p.name} ／ {observedAt(p.observedAt)}
                {withAttachments ? (
                  <>
                    <p className="whitespace-pre-wrap">{p.notes || "本文メモなし"}</p>
                    <p>
                      写真 {p.attachments?.photos ?? 0}件・動画 {p.attachments?.videos ?? 0}件 ／
                      原本 {p.attachments?.bytes ?? 0}バイト
                    </p>
                    {p.locationLabel ? <p>{p.locationLabel}</p> : null}
                    {p.confirmationVersion === 2 ? (
                      <p>移行時・現在とも写真と動画は0件です。元の移行記録は保持します。</p>
                    ) : (
                      <p>
                        専有の縮小画像・動画代表画像は最大{p.attachments?.derivatives ?? 0}
                        件、本人修正履歴 {p.attachments?.history ?? 0}件、サーバー受領記録{" "}
                        {(p.attachments?.photos ?? 0) + (p.attachments?.videos ?? 0)}
                        件、本人配信記録 {p.attachments?.delivery ?? 0}件も削除範囲です。
                      </p>
                    )}
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          {!withAttachments ? (
            <p>
              写真・動画：0件／0バイト。アップロード予約・配信の依存履歴がないことを確認済みです。
            </p>
          ) : null}
          <p>
            選択した{previews.length}
            件のサーバー上の観察本文{withAttachments ? "・添付と専有派生画像" : ""}
            と、その本人による修正履歴を削除します。元に戻せません。端末の原本・写真・書き出しは残ります。
          </p>
          <p>端末Vault、写真アプリ、外部に保管した原本は残ります。</p>
          {withAttachments ? (
            <label className="block">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              {previews.some((p) => p.confirmationVersion === 2)
                ? "選んだ観察の研究・調査・団体・外部利用は私が管理しています。科学・報告採用、共有、外部受領、未解決の団体保管責任はありません。将来の採用・外部提供の前に観察画面で削除を停止し、処理中は採用・外部提供を始めません。"
                : "選んだ観察は科学的に採用されておらず、共有や報告などの外部利用もありません。"}
            </label>
          ) : null}
          <button
            type="button"
            className={buttonClass}
            disabled={busy || (withAttachments && !confirmed)}
            onClick={() => void work(confirm)}
          >
            確認した内容で削除する
          </button>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy}
            onClick={() => setPreviews([])}
          >
            戻る
          </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy || !selectable.length}
            onClick={() => setSelected(selectable.map((i) => i.observationId))}
          >
            表示中の削除候補をすべて選択
          </button>
          <ul className="space-y-3">
            {items.map((item) => {
              const job = primaryJob.get(item.observationId);
              return (
                <li key={item.observationId} className="rounded border p-3">
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy || !item.eligible || !!job}
                      checked={selected.includes(item.observationId)}
                      onChange={(event) =>
                        setSelected((previous) =>
                          event.target.checked
                            ? [...previous, item.observationId]
                            : previous.filter((id) => id !== item.observationId),
                        )
                      }
                    />
                    {item.name} ／ {observedAt(item.observedAt)}
                  </label>
                  {job ? (
                    <CleanupJobStatus job={job} />
                  ) : (
                    <p>
                      {item.eligible
                        ? item.marked
                          ? "整理候補"
                          : "削除候補"
                        : holdReasons[item.holdReason ?? "eligibility_unconfirmed"]}
                    </p>
                  )}
                  {!job ? (
                    <Link
                      href={`/observations/${item.observationId}/edit`}
                      className="text-accent underline"
                    >
                      {item.name}の観察詳細
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {nextCursor ? (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy}
              onClick={() => void work((signal) => loadMore("observations", signal))}
            >
              さらに読み込む
            </button>
          ) : null}
          <button
            type="button"
            className={buttonClass}
            disabled={busy || !selectedCandidates.length}
            onClick={() => void work(preview)}
          >
            選択した{selectedCandidates.length}件の削除内容を確認
          </button>
        </>
      )}
      {jobs.some((job) => !visibleRequests.has(job.requestId)) ? (
        <ul aria-label="削除依頼の履歴" className="space-y-3">
          {jobs
            .filter((job) => !visibleRequests.has(job.requestId))
            .map((job) => (
              <li key={job.requestId}>
                <CleanupJobStatus job={job} history />
              </li>
            ))}
        </ul>
      ) : null}
      {nextJobsCursor ? (
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={busy || !!previews.length}
          onClick={() => void work((signal) => loadMore("jobs", signal))}
        >
          以前の削除依頼をさらに読み込む
        </button>
      ) : null}
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={busy}
        onClick={() => void work(load)}
      >
        一覧・依頼済みの状態を照合する
      </button>
      <p className="text-sm">
        {withAttachments
          ? "完了は今回照合した管理対象DBとStorageの不在を示します。履歴を開くと同じ処理で再確認します。"
          : ""}
        処理中・確認が必要な依頼は自動再送しません。旧Queueの再同期が拒否されても、端末の原本を消さずに保全してください。
      </p>
    </section>
  );
}
