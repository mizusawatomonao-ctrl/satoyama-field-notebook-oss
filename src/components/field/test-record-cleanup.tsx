"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { MediaUnavailable } from "@/lib/media/native-v2/browser";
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
  ConfirmationVersion,
  DeleteCursor,
  DeleteJob,
  DeleteSummary,
} from "@/lib/test-delete/contract";
import { buttonClass, secondaryButtonClass } from "@/components/ui";
import { previewOnlyCompletion } from "./preview-only-completion";

const labels = {
  done: "完了",
  processing: "処理中（状態照合のみ）",
  attachments_done: "添付整理完了・観察本文の確認中",
  needs_check: "確認が必要",
};
const holdReasons = {
  existing_request: "受付済みです。依頼の状態を照合してください。",
  preview_only: "閲覧用画像だけが同期された観察は現在削除を保留しています。",
  original_retirement:
    "サーバー原本の整理に関する確認が必要です。写真や動画は添付として残っています。",
  migration_protected: "この観察に必要な保存条件を確認できません。",
  eligibility_unconfirmed: "本人の削除許可または記録の保護条件を確認できません。",
};
const identityUnavailable =
  "本人の確認が必要です。現在の本人認可を確認できません。ログインと通信状態を確認してください。";
const previewOnlyRemoval = "観察を通常の一覧から外します。本文・来歴・受領記録は残ります。";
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
function ObservationSummary({ item }: { item: CleanupItem }) {
  return (
    <>
      <span className="block break-words font-medium">{item.name}</span>
      <span className="block text-sm">{observedAt(item.observedAt)}</span>
      {item.locationLabel ? <span className="block text-sm">{item.locationLabel}</span> : null}
      {item.mediaCounts ? (
        <span className="block text-sm">
          写真 {item.mediaCounts.photos}件・動画 {item.mediaCounts.videos}件
        </span>
      ) : null}
    </>
  );
}

function ObservationDetailLink({ item }: { item: CleanupItem }) {
  return (
    <Link href={`/observations/${item.observationId}/edit`} className="text-accent underline">
      {item.name}の観察詳細
    </Link>
  );
}

export function CleanupJobStatus({ job, history = false }: { job: DeleteJob; history?: boolean }) {
  return (
    <>
      <p>
        {history ? (job.mediaId ? "削除を依頼した添付：" : "削除を依頼した観察：") : ""}
        {labels[job.status]}
        {history && job.status === "done" && job.checkedAt
          ? `（最終確認：${observedAt(job.checkedAt)}）`
          : ""}
      </p>
      {job.status === "done" && job.previewOnly ? (
        <p>{previewOnlyCompletion(job.mediaId)}</p>
      ) : null}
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
export function TestRecordCleanup({
  withAttachments = false,
  onIdentityLost,
  onDisposed,
}: {
  withAttachments?: boolean;
  onIdentityLost?: () => void;
  onDisposed?: () => void;
}) {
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
  return (
    <CleanupBody
      key={key}
      namespace={namespace}
      withAttachments={withAttachments}
      onIdentityLost={onIdentityLost}
      onDisposed={onDisposed}
    />
  );
}
function CleanupBody({
  namespace,
  withAttachments,
  onIdentityLost,
  onDisposed,
}: {
  namespace: ActiveNamespace;
  withAttachments: boolean;
  onIdentityLost?: () => void;
  onDisposed?: () => void;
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
    (DeleteSummary & {
      token: string;
      requestId: string;
      confirmationVersion?: ConfirmationVersion;
    })[]
  >([]);
  const [confirmed, setConfirmed] = useState(false);
  const [batchResults, setBatchResults] = useState<{ id: string; name: string; message: string }[]>(
    [],
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("一覧を確認しています。");
  const [jobsMessage, setJobsMessage] = useState("");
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
    setBatchResults([]);
    setNextCursor(null);
    setNextJobsCursor(null);
  }, []);
  const updateJobs = useCallback((changes: DeleteJob[], fromList = false) => {
    setJobs((previous) => {
      const byRequest = new Map(previous.map((job) => [job.requestId, job]));
      for (const job of changes) {
        const prior = byRequest.get(job.requestId);
        if (prior && (prior.observationId !== job.observationId || fromList)) continue;
        byRequest.set(job.requestId, job);
      }
      return [...byRequest.values()];
    });
  }, []);
  const inspect = useCallback(
    async (
      signal: AbortSignal,
      listed: DeleteJob[],
      includeLocal: boolean,
      cursor?: DeleteCursor,
    ) => {
      const checked = (job: DeleteJob) => {
        if (current(signal)) updateJobs([job]);
      };
      if (withAttachments)
        await inspectObservationReceipts(namespace, signal, listed, includeLocal, checked, cursor);
      else
        for (const job of await inspectReceipts(namespace, signal, listed, includeLocal))
          checked(job);
    },
    [current, namespace, updateJobs, withAttachments],
  );
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (withAttachments) {
        clearPrivateDisplay();
        setMessage("候補一覧を確認しています。");
        setJobsMessage("削除依頼を照合しています。");
        const fail = (error: unknown, stream: "observations" | "jobs") => {
          if (!current(signal)) return;
          if (error instanceof MediaUnavailable) {
            clearPrivateDisplay();
            setMessage(identityUnavailable);
            setJobsMessage("");
            setBusy(false);
            controller.current.abort();
            onIdentityLost?.();
          } else if (stream === "observations") {
            setMessage("候補一覧を取得できません。通信状態を確認してください。");
          } else {
            setJobs([]);
            setJobsMessage("削除依頼を照合できません。通信状態を確認してください。");
          }
        };
        const candidates = call(namespace, signal, { action: "list", stream: "observations" })
          .then((result) => {
            if (!current(signal)) return;
            if (result.status !== "listed") throw new Error("cleanup_list_unavailable");
            setItems(result.items);
            setNextCursor(result.nextCursor);
            setMessage("");
          })
          .catch((error: unknown) => fail(error, "observations"));
        const recovery = call(namespace, signal, { action: "list", stream: "jobs" })
          .then(async (result) => {
            if (!current(signal)) return;
            if (result.status !== "listed") throw new Error("cleanup_jobs_unavailable");
            setNextJobsCursor(result.nextJobsCursor);
            await inspect(signal, result.jobs, true);
            if (current(signal)) setJobsMessage("");
          })
          .catch((error: unknown) => fail(error, "jobs"));
        await Promise.all([candidates, recovery]);
        return;
      }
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
      setBatchResults([]);
      setMessage(
        result.items.length || result.jobs.length ? "" : "表示できる本人の記録はありません。",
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
    [namespace, current, call, inspect, clearPrivateDisplay, withAttachments, onIdentityLost],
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
      if (!withAttachments) updateJobs(result.jobs, true);
      setNextJobsCursor(result.nextJobsCursor);
      await inspect(signal, result.jobs, false, cursor);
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
    } catch (error) {
      if (current(signal)) {
        if (error instanceof MediaUnavailable || !withAttachments) {
          clearPrivateDisplay();
          setJobsMessage("");
          setMessage(identityUnavailable);
          if (error instanceof MediaUnavailable) onIdentityLost?.();
        } else {
          setPreviews([]);
          setConfirmed(false);
          setMessage("通信結果を確認できません。同じ依頼の状態を照合してください。");
        }
      }
    } finally {
      lock.current = false;
      if (current(signal)) setBusy(false);
    }
  }
  async function preview(signal: AbortSignal) {
    setBatchResults([]);
    const values = [];
    let held = 0;
    for (const { observationId } of selectedCandidates) {
      const requestId =
        receipts(namespace).find((r) => r.observationId === observationId && !r.mediaId)
          ?.requestId ?? crypto.randomUUID();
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
    const hasPreviewOnly = batch.some((target) => target.disposal?.previewOnly);
    const results = [];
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
      if (hasPreviewOnly) {
        results.push({
          id: target.observationId,
          name: target.name,
          message:
            status !== "done"
              ? labels[status]
              : target.disposal?.previewOnly
                ? previewOnlyCompletion()
                : "観察本文と対象の添付・修正履歴を削除しました。",
        });
      }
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
            ...(status === "done" && target.disposal?.previewOnly && { previewOnly: true }),
            ...("checkedAt" in result && result.checkedAt ? { checkedAt: result.checkedAt } : {}),
            ...("lastConfirmedAt" in result && result.lastConfirmedAt
              ? { lastConfirmedAt: result.lastConfirmedAt }
              : {}),
          },
        ]);
      setItems((previous) =>
        previous.flatMap((item) => {
          if (item.observationId !== target.observationId) return [item];
          if (status === "done") return [];
          return [{ ...item, eligible: result.status === "review_again" }];
        }),
      );
    }
    setPreviews([]);
    setConfirmed(false);
    setSelected([]);
    setBatchResults(results);
    if (done) onDisposed?.();
    setMessage(
      done === batch.length
        ? hasPreviewOnly
          ? "整理が完了しました。端末の原本と書き出しは残っています。"
          : "削除が完了しました。端末の原本と書き出しは残っています。"
        : done > 0
          ? "一部完了しました。残りは確認が必要です。完了済みの削除は取り消されません。"
          : review
            ? "記録や許可の状態が変わりました。一覧を読み直し、内容を再確認してください。"
            : "確認が必要です。削除を再送せず、状態を照合してください。",
    );
  }
  const requested = new Set(jobs.filter((job) => !job.mediaId).map((job) => job.observationId));
  const selectable = items.filter((item) => item.eligible && !requested.has(item.observationId));
  const held = items.filter((item) => !item.eligible && !requested.has(item.observationId));
  const selectedCandidates = selectable.filter((item) => selected.includes(item.observationId));
  const pendingJobs = jobs.filter((job) => job.status !== "done");
  const history = jobs.filter((job) => job.status === "done");
  const deletesObservation = previews.some((p) => !p.disposal?.previewOnly);
  const archivesObservation = previews.some((p) => p.disposal?.previewOnly);
  return (
    <section className="space-y-4">
      <p>検索結果の「この観察の整理を開く」または観察詳細で整理候補を変更できます。</p>
      <p role="status" aria-live="polite">
        {message}
      </p>
      {batchResults.length ? (
        <ul aria-label="観察ごとの整理結果">
          {batchResults.map((result) => (
            <li key={result.id}>
              {result.name} ／ {result.message}
            </li>
          ))}
        </ul>
      ) : null}
      {previews.length ? (
        <div
          ref={confirmation}
          tabIndex={-1}
          className="space-y-3 rounded border p-4"
          aria-label="削除内容の確認"
        >
          <h2 className="font-semibold">
            {archivesObservation ? "サーバーの観察を整理" : "サーバーの観察を削除"}
          </h2>
          <ul>
            {previews.map((p) => (
              <li key={p.observationId} className="my-3 space-y-1 break-words">
                {p.name} ／ {observedAt(p.observedAt)}
                {withAttachments ? (
                  <>
                    <p className="whitespace-pre-wrap">{p.notes || "本文メモなし"}</p>
                    <p>
                      写真 {p.attachments?.photos ?? 0}件・動画 {p.attachments?.videos ?? 0}件
                    </p>
                    {p.locationLabel ? <p>{p.locationLabel}</p> : null}
                    {p.disposal?.previewOnly ? (
                      <p>
                        写真プレビュー・動画ポスター {p.disposal.displays}件を整理します。
                        {previewOnlyRemoval}
                      </p>
                    ) : p.disposal ? (
                      <p>
                        サーバー原本 {p.disposal.originals}件、表示用画像 {p.disposal.displays}
                        件を削除します。
                        {p.disposal.retired
                          ? ` 原本を退役済みの添付 ${p.disposal.retired}件も整理します。`
                          : ""}
                        {p.disposal.migrationEvidence ? " 元の移行記録は残ります。" : ""}
                      </p>
                    ) : p.confirmationVersion === 2 ? (
                      <p>元の移行記録は残ります。</p>
                    ) : p.attachments ? (
                      <p>
                        サーバー原本と表示用画像（最大{p.attachments.derivatives}件）も削除します。
                      </p>
                    ) : null}
                  </>
                ) : null}
                {deletesObservation && archivesObservation && !p.disposal?.previewOnly ? (
                  <p>この観察の本文と本人の修正履歴を削除します。</p>
                ) : null}
              </li>
            ))}
          </ul>
          {!withAttachments ? (
            <p>
              写真・動画：0件／0バイト。アップロード予約・配信の依存履歴がないことを確認済みです。
            </p>
          ) : null}
          {archivesObservation ? (
            <p>整理した表示用画像や削除した記録は元に戻せません。</p>
          ) : (
            <p>
              選択した{previews.length}
              件のサーバー上の観察本文{withAttachments ? "・添付と専有派生画像" : ""}
              と本人の修正履歴を削除します。元に戻せません。
            </p>
          )}
          <p>端末Vault、写真アプリ、外部に保管した原本は残ります。</p>
          {withAttachments ? (
            <label className="block">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              {previews.some((p) => (p.confirmationVersion ?? 1) >= 2)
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
            {archivesObservation ? "確認した内容で整理する" : "確認した内容で削除する"}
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
          <h2 className="font-semibold">削除候補</h2>
          {selectable.length ? (
            <>
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={busy}
                onClick={() => setSelected(selectable.map((item) => item.observationId))}
              >
                表示中の削除候補をすべて選択
              </button>
              <ul className="space-y-3">
                {selectable.map((item) => (
                  <li key={item.observationId} className="space-y-1 rounded border p-3">
                    <label className="flex min-h-11 items-start gap-2 py-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        disabled={busy}
                        checked={selected.includes(item.observationId)}
                        onChange={(event) =>
                          setSelected((previous) =>
                            event.target.checked
                              ? [...previous, item.observationId]
                              : previous.filter((id) => id !== item.observationId),
                          )
                        }
                      />
                      <span>
                        <ObservationSummary item={item} />
                      </span>
                    </label>
                    <ObservationDetailLink item={item} />
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className={buttonClass}
                disabled={busy || !selectedCandidates.length}
                onClick={() => void work(preview)}
              >
                選択した{selectedCandidates.length}件の削除内容を確認
              </button>
            </>
          ) : (
            <p>表示中の記録には削除候補がありません。</p>
          )}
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
          {held.length ? (
            <details className="space-y-2 rounded border p-3">
              <summary className="cursor-pointer font-semibold">保留中の観察</summary>
              <ul className="space-y-3">
                {held.map((item) => (
                  <li key={item.observationId} className="space-y-1">
                    <p>
                      <ObservationSummary item={item} />
                    </p>
                    <p>{holdReasons[item.holdReason ?? "eligibility_unconfirmed"]}</p>
                    <ObservationDetailLink item={item} />
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {jobsMessage ? <p aria-live="polite">{jobsMessage}</p> : null}
          {pendingJobs.length ? (
            <section aria-label="処理中・確認が必要な削除" className="space-y-2 rounded border p-3">
              <h2 className="font-semibold">処理中・確認が必要な削除</h2>
              <ul className="space-y-3">
                {pendingJobs.map((job) => (
                  <li key={job.requestId}>
                    <CleanupJobStatus job={job} history />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {history.length || nextJobsCursor ? (
            <details className="space-y-2 rounded border p-3">
              <summary className="cursor-pointer font-semibold">削除履歴</summary>
              {history.length ? (
                <ul aria-label="削除依頼の履歴" className="space-y-3">
                  {history.map((job) => (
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
                  disabled={busy}
                  onClick={() => void work((signal) => loadMore("jobs", signal))}
                >
                  以前の削除依頼をさらに読み込む
                </button>
              ) : null}
            </details>
          ) : null}
        </>
      )}
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={busy}
        onClick={() => void work(load)}
      >
        一覧・依頼済みの状態を照合する
      </button>
    </section>
  );
}
