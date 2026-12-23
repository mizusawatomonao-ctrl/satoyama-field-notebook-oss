"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { Card, buttonClass, secondaryButtonClass } from "@/components/ui";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  confirmObservationDelete,
  observationDeleteCall,
  readObservationReceipts,
  type DeleteReceipt,
} from "@/lib/test-delete/browser";
import type { DeleteOutput } from "@/lib/test-delete/contract";
import { formatInstant } from "@/lib/time/zoned";
import { previewOnlyCompletion } from "./preview-only-completion";

type Target = {
  observationId: string;
  surveyId: string;
  timeZone: string;
  mediaId?: string;
  onDisposed?: () => void;
  onCandidateChanged?: () => void;
  embedded?: boolean;
};
type Preview = Extract<DeleteOutput, { status: "preview" }>;
type State =
  | { kind: "ready"; message?: string }
  | { kind: "preview"; value: Preview; receipt: DeleteReceipt }
  | {
      kind: "pending";
      receipt: DeleteReceipt;
      message: string;
      identityUnknown?: boolean;
      lastConfirmedAt?: string;
    }
  | { kind: "done"; checkedAt?: string; previewOnly?: true };

export function ObservationDeletePanel(props: Target) {
  const { namespace } = useActiveNamespace();
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => {
      const token = namespace && installationRuntime.capture(namespace);
      return token ? `${bindingKey(token.namespace)}:${token.generation}` : "";
    },
    () => "",
  );
  if (namespace?.auth_kind !== "permanent" || !generation) return null;
  return (
    <DeletePanel
      key={`${props.mediaId ?? props.observationId}:${generation}`}
      namespace={namespace}
      {...props}
    />
  );
}

function DeletePanel({
  namespace,
  observationId,
  surveyId,
  timeZone,
  mediaId,
  onDisposed,
  onCandidateChanged,
  embedded,
}: Target & { namespace: ActiveNamespace }) {
  const [state, setState] = useState<State>({ kind: "ready" });
  const [busy, setBusy] = useState(false);
  const [candidate, setCandidate] = useState<boolean | null>(null);
  const [stopAvailable, setStopAvailable] = useState(false);
  const [candidateBusy, setCandidateBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const candidateCall = useRef<AbortController | null>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const receiptToReuse = useRef<DeleteReceipt | null>(null);

  useEffect(() => {
    if (mediaId) return;
    const controller = new AbortController();
    const token = installationRuntime.capture(namespace);
    const current = () =>
      token && installationRuntime.isCurrent(token) && !controller.signal.aborted;
    void observationDeleteCall(namespace, controller.signal, { action: "candidate", observationId })
      .then((result) => {
        if (current() && result.status === "candidate") {
          setCandidate(result.marked);
          setStopAvailable(result.stopAvailable === true);
        }
      })
      .catch(() => {});
    return () => {
      controller.abort();
      inFlight.current?.abort();
      candidateCall.current?.abort();
    };
  }, [mediaId, namespace, observationId]);
  useEffect(() => () => inFlight.current?.abort(), []);
  useEffect(() => {
    if (state.kind === "preview") confirmation.current?.focus();
  }, [state.kind]);

  function showStatus(result: DeleteOutput, receipt: DeleteReceipt) {
    if (result.status === "done") {
      setState({ kind: "done", checkedAt: result.checkedAt, previewOnly: result.previewOnly });
      onDisposed?.();
    } else if (result.status === "unavailable") {
      setCandidate(null);
      setState({
        kind: "pending",
        receipt,
        identityUnknown: true,
        message: "本人の確認が必要です。ログインと通信状態を確認してください。",
      });
    } else if (result.status === "not_registered" || result.status === "review_again") {
      receiptToReuse.current = receipt;
      setState({ kind: "ready", message: "内容をもう一度確認してから削除できます。" });
    } else {
      setState({
        kind: "pending",
        receipt:
          "requestId" in result && result.requestId
            ? { ...receipt, requestId: result.requestId }
            : receipt,
        lastConfirmedAt: "lastConfirmedAt" in result ? result.lastConfirmedAt : undefined,
        message:
          result.status === "processing"
            ? "削除を処理中です。依頼の状態を照合できます。"
            : result.status === "attachments_done"
              ? "添付の整理が完了しました。観察本文を確認しています。"
              : "削除結果の確認が必要です。同じ依頼の状態を照合してください。",
      });
    }
  }

  async function markCandidate() {
    const token = installationRuntime.capture(namespace);
    if (!token || candidate === null || candidateCall.current) return;
    const controller = new AbortController();
    candidateCall.current = controller;
    const current = () => !controller.signal.aborted && installationRuntime.isCurrent(token);
    setCandidateBusy(true);
    try {
      const result = await observationDeleteCall(namespace, controller.signal, {
        action: "candidate",
        observationId,
        marked: !candidate,
      });
      if (current()) {
        setCandidate(result.status === "candidate" ? result.marked : null);
        if (result.status === "candidate") onCandidateChanged?.();
        else setStopAvailable(false);
      }
    } catch {
      if (current()) {
        setCandidate(null);
        setStopAvailable(false);
      }
    } finally {
      candidateCall.current = null;
      if (current()) setCandidateBusy(false);
    }
  }

  async function act() {
    const token = installationRuntime.capture(namespace);
    if (!token || inFlight.current || state.kind === "done") return;
    const controller = new AbortController();
    inFlight.current = controller;
    const signal = controller.signal;
    const current = () => !signal.aborted && installationRuntime.isCurrent(token);
    setBusy(true);
    let submitted = state.kind === "preview" || state.kind === "pending" ? state.receipt : null;
    try {
      if (state.kind === "preview") {
        if (!confirmed) return;
        const result = await confirmObservationDelete(namespace, signal, {
          ...state.receipt,
          token: state.value.token,
          confirmationVersion: state.value.confirmationVersion,
        });
        if (current()) showStatus(result, state.receipt);
        return;
      }
      const stored = readObservationReceipts(namespace).find(
        (r) => r.observationId === observationId && r.mediaId === mediaId,
      );
      submitted = stored ?? submitted;
      if (state.kind === "pending" && submitted) {
        const result = await observationDeleteCall(namespace, signal, {
          action: "inspect",
          ...submitted,
        });
        if (!current()) return;
        showStatus(result, submitted);
        return;
      }
      const receipt = submitted ??
        receiptToReuse.current ?? {
          observationId,
          requestId: crypto.randomUUID(),
          ...(mediaId && { mediaId }),
        };
      const result = await observationDeleteCall(namespace, signal, {
        action: "preview",
        ...receipt,
      });
      if (!current()) return;
      if (
        result.status === "preview" &&
        result.summary.observationId === observationId &&
        result.summary.attachments
      ) {
        receiptToReuse.current = receipt;
        setConfirmed(false);
        setState({ kind: "preview", receipt, value: result });
      } else if (("requestId" in result && result.requestId) || result.status === "unavailable") {
        showStatus(result, receipt);
      } else {
        setState({ kind: "ready", message: "この観察を削除できるか確認できませんでした。" });
      }
    } catch {
      if (!current()) return;
      if (submitted) showStatus({ status: "unavailable" }, submitted);
      else setState({ kind: "ready", message: "削除内容の取得に失敗しました。" });
    } finally {
      inFlight.current = null;
      if (current()) setBusy(false);
    }
  }

  const summary = state.kind === "preview" ? state.value.summary : null;
  const attachments = summary?.attachments;
  const migrated = state.kind === "preview" && state.value.confirmationVersion === 2;
  const extendedConsent = state.kind === "preview" && (state.value.confirmationVersion ?? 1) >= 2;
  const completion =
    state.kind === "done" && state.previewOnly
      ? previewOnlyCompletion(mediaId)
      : "削除が完了しました。";

  async function stopDisposal() {
    const token = installationRuntime.capture(namespace);
    if (!token || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    const current = () => !controller.signal.aborted && installationRuntime.isCurrent(token);
    try {
      const result = await observationDeleteCall(namespace, controller.signal, {
        action: "stop",
        observationId,
      });
      if (current()) {
        setConfirmed(false);
        setStopAvailable(false);
        if (result.status !== "stopped") setCandidate(null);
        setState({
          kind: "ready",
          message:
            result.status === "stopped" ? "削除を停止しました。" : "停止を確認できませんでした。",
        });
      }
    } catch {
      if (current()) {
        setConfirmed(false);
        setStopAvailable(false);
        setCandidate(null);
        setState({ kind: "ready", message: "停止を確認できませんでした。" });
      }
    } finally {
      inFlight.current = null;
      if (current()) setBusy(false);
    }
  }

  return (
    <Card title={mediaId ? "添付の整理" : "観察を整理"}>
      <div className="space-y-3">
        {state.kind === "ready" && !mediaId ? (
          <div className="space-y-2">
            {candidate === null ? (
              <p>整理候補の状態を確認できません。</p>
            ) : (
              <button
                type="button"
                disabled={candidateBusy || busy}
                className={secondaryButtonClass}
                onClick={() => void markCandidate()}
              >
                {candidate ? "整理候補から外す" : "整理候補にする"}
              </button>
            )}
            {candidate ? (
              <p role="status">整理候補に指定済みです。解除しても受付済みの削除依頼は続きます。</p>
            ) : null}
            {!embedded ? (
              <Link
                href="/my/test-records"
                prefetch={false}
                className="block text-accent underline"
              >
                観察記録の整理を開く
              </Link>
            ) : null}
          </div>
        ) : null}
        <p role="status" aria-live="polite">
          {busy
            ? "削除の状態を確認しています。"
            : state.kind === "done"
              ? `${completion}${state.checkedAt ? ` 最終確認 ${formatInstant(state.checkedAt, timeZone)}` : ""}`
              : state.kind !== "preview"
                ? state.message
                : "削除する内容を確認してください。"}
        </p>
        {state.kind === "pending" && state.lastConfirmedAt ? (
          <p>前回の照合で完了を確認済み（{formatInstant(state.lastConfirmedAt, timeZone)}）</p>
        ) : null}
        {summary ? (
          <div
            ref={confirmation}
            tabIndex={-1}
            aria-label={mediaId ? "添付の削除内容を確認" : "観察一式の削除内容を確認"}
            role="region"
            className="space-y-3 rounded border p-4"
          >
            <p className="break-words font-semibold">
              {summary.name} ・{" "}
              {summary.observedAt ? formatInstant(summary.observedAt, timeZone) : "日時未入力"}
            </p>
            {summary.notes ? (
              <p className="whitespace-pre-wrap break-words">{summary.notes}</p>
            ) : null}
            {summary.locationLabel ? <p>{summary.locationLabel}</p> : null}
            {summary.disposal?.previewOnly ? (
              <p>
                写真プレビュー {attachments?.photos ?? 0}件と動画ポスター {attachments?.videos ?? 0}
                件を整理します。
              </p>
            ) : summary.disposal ? (
              <p>
                写真 {attachments?.photos ?? 0}件・動画 {attachments?.videos ?? 0}件。 サーバー原本{" "}
                {summary.disposal.originals}件、表示用画像 {summary.disposal.displays}
                件を削除します。
                {summary.disposal.retired
                  ? ` 原本を退役済みの添付 ${summary.disposal.retired}件も整理します。`
                  : ""}
                {summary.disposal.migrationEvidence ? " 元の移行記録は残ります。" : ""}
              </p>
            ) : migrated ? (
              <p>写真・動画は0件です。元の移行記録は残ります。</p>
            ) : attachments ? (
              <p>
                専有の写真 {attachments.photos}件・動画 {attachments.videos}
                件と、サーバー原本・縮小画像・動画の代表画像（表示用画像は最大
                {attachments.derivatives}件）を削除します。
              </p>
            ) : null}
            <p>
              {mediaId
                ? summary.disposal?.previewOnly
                  ? "観察本文・ほかの添付・来歴・受領記録は残ります。"
                  : "観察本文とほかの添付は残ります。"
                : summary.disposal?.previewOnly
                  ? "観察を通常の一覧から外します。本文・来歴・受領記録は残ります。"
                  : "観察本文と本人の修正履歴も削除します。"}
              削除は元に戻せません。
            </p>
            <p>端末Vault、写真アプリ、外部に保管した原本は残ります。</p>
            <label className="block">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />{" "}
              {extendedConsent
                ? "この観察の研究・調査・団体・外部利用は私が管理しています。科学・報告採用、共有、外部受領、未解決の団体保管責任はありません。将来の採用・外部提供の前に削除を停止し、処理中は採用・外部提供を始めません。"
                : "この観察は科学的に採用されておらず、共有や報告などの外部利用もありません。"}
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={buttonClass}
                disabled={busy || !confirmed}
                onClick={() => void act()}
              >
                確認した内容で削除する
              </button>
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={busy}
                onClick={() => setState({ kind: "ready" })}
              >
                キャンセル
              </button>
            </div>
          </div>
        ) : state.kind === "done" ? (
          !mediaId && !embedded ? (
            <Link href={`/surveys/${surveyId}`} prefetch={false} className={secondaryButtonClass}>
              調査一覧に戻る
            </Link>
          ) : null
        ) : (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy}
            onClick={() => void act()}
          >
            {state.kind === "pending"
              ? "削除の状態を照合"
              : mediaId
                ? "この添付を削除"
                : embedded
                  ? "削除内容を確認"
                  : "この観察を削除"}
          </button>
        )}
        {(stopAvailable || migrated) &&
        state.kind !== "done" &&
        !(state.kind === "pending" && state.identityUnknown) ? (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy || candidateBusy}
            onClick={() => void stopDisposal()}
          >
            この観察の削除を停止
          </button>
        ) : null}
        {state.kind === "pending" && !state.identityUnknown ? (
          <Link href="/my/test-records" className="block text-accent underline">
            削除依頼の履歴を開く
          </Link>
        ) : null}
      </div>
    </Card>
  );
}
