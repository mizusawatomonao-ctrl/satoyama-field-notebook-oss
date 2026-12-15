"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { CreatorSafeMediaEntry } from "@/lib/media/creator-safe-media-contract";
import {
  photoDeleteCall,
  confirmPhotoDelete,
  photoReceipts,
  type PhotoReceipt,
} from "@/lib/test-delete/photo-browser";
import type { PhotoDeleteResult } from "@/lib/test-delete/photo-contract";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { PhotoDeletePreview } from "./photo-delete-preview";

const button = "min-h-11 rounded-md border border-current/30 px-4 py-3 disabled:opacity-50";
export function PhotoDeletePanel({
  namespace,
  observationId,
  entries,
  generateThumbnail = false,
  onChange,
}: {
  namespace: ActiveNamespace;
  observationId: string;
  entries: CreatorSafeMediaEntry[];
  generateThumbnail?: boolean;
  onChange(mediaId: string): void;
}) {
  const [preview, setPreview] = useState<(PhotoReceipt & { token: string; name: string }) | null>(
    null,
  );
  const [jobs, setJobs] = useState<PhotoReceipt[]>([]);
  const [results, setResults] = useState<Record<string, PhotoDeleteResult>>({});
  const [busy, setBusy] = useState(false);
  const [photoVisible, setPhotoVisible] = useState(false);
  const [message, setMessage] = useState("");
  const imageProof = useRef<ContextToken | null>(null);
  const previewRef = useRef<typeof preview>(null);
  const imageCheck = useRef<AbortController | null>(null);
  const historyCheck = useRef<AbortController | null>(null);
  const changed = useRef(onChange);
  useEffect(() => {
    changed.current = onChange;
  }, [onChange]);
  const [previewRevision, setPreviewRevision] = useState(0);
  const verified = useCallback(
    async (token: ContextToken | null) => {
      imageCheck.current?.abort();
      imageProof.current = null;
      setPhotoVisible(false);
      const target = previewRef.current;
      if (!token || !target) return false;
      const controller = new AbortController();
      imageCheck.current = controller;
      try {
        // M4 original display appends owner delivery evidence. Refresh consent
        // after decoding, retaining the exact target/ID and all dependency checks.
        const fresh = await photoDeleteCall(namespace, controller.signal, {
          action: "photo_preview",
          observationId: target.observationId,
          mediaId: target.mediaId,
          requestId: target.requestId,
        });
        if (
          controller.signal.aborted ||
          previewRef.current !== target ||
          !installationRuntime.isCurrent(token)
        )
          return false;
        if (fresh.status === "preview" && fresh.mediaId === target.mediaId) {
          const next = { ...target, token: fresh.token, name: fresh.name };
          previewRef.current = next;
          setPreview(next);
          imageProof.current = token;
          setPhotoVisible(true);
          return true;
        }
        setResults((s) => ({ ...s, [target.mediaId]: fresh }));
        if (["done", "processing", "needs_check"].includes(fresh.status)) {
          changed.current(target.mediaId);
          setMessage(
            "削除依頼の状態を確認しました。キャンセルして履歴の同じ処理を確認してください。",
          );
        } else setMessage("本人認証または対象を確認できません。");
      } catch {
        if (!controller.signal.aborted)
          setMessage(
            "現在の対象を再確認できません。画像の取得を再試行するか、キャンセルしてください。",
          );
      }
      return false;
    },
    [namespace],
  );
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (preview) confirmation.current?.focus();
  }, [preview]);
  useEffect(() => {
    const controller = new AbortController();
    historyCheck.current = controller;
    void (async () => {
      try {
        const history = await photoDeleteCall(namespace, controller.signal, {
          action: "photo_history",
          observationId,
        });
        if (controller.signal.aborted || history.status !== "history") return;
        const listed = new Map(history.jobs.map((job) => [job.mediaId, { ...job, observationId }]));
        setJobs([...listed.values()]);
        const pending = new Map(listed);
        try {
          for (const hint of photoReceipts(namespace))
            if (hint.observationId === observationId && !pending.has(hint.mediaId))
              pending.set(hint.mediaId, hint);
        } catch {
          // A damaged local hint cannot hide currently authorized server history.
        }
        for (const job of pending.values()) {
          const result = await photoDeleteCall(namespace, controller.signal, {
            action: "photo_inspect",
            ...job,
          });
          if (controller.signal.aborted) return;
          if (result.status === "unavailable") {
            if (listed.has(job.mediaId)) throw new Error("photo_delete_unavailable");
            const current = await photoDeleteCall(namespace, controller.signal, {
              action: "photo_history",
              observationId,
            });
            if (controller.signal.aborted) return;
            if (current.status !== "history") throw new Error("photo_delete_unavailable");
            continue;
          }
          const verified = "requestId" in result && result.requestId === job.requestId;
          if (!listed.has(job.mediaId)) {
            if (!verified && result.status !== "not_registered") continue;
            setJobs((previous) => [...previous, job]);
          }
          setResults((s) => ({ ...s, [job.mediaId]: result }));
          if (verified) changed.current(job.mediaId);
        }
      } catch {
        if (!controller.signal.aborted) {
          setJobs([]);
          setResults({});
          setMessage("削除履歴を確認できません。再読み込みしてください。");
        }
      }
    })();
    return () => controller.abort();
  }, [namespace, observationId]);
  async function select(mediaId: string, saved?: PhotoReceipt) {
    historyCheck.current?.abort();
    verified(null);
    previewRef.current = null;
    setPreview(null);
    setBusy(true);
    setMessage("");
    try {
      const existing =
        saved ??
        photoReceipts(namespace).find(
          (r) => r.mediaId === mediaId && r.observationId === observationId,
        );
      const requestId = existing?.requestId ?? crypto.randomUUID();
      const result = await photoDeleteCall(namespace, new AbortController().signal, {
        action: "photo_preview",
        observationId,
        mediaId,
        requestId,
      });
      if (result.status === "preview") {
        const value = { observationId, mediaId, requestId, token: result.token, name: result.name };
        previewRef.current = value;
        setPreview(value);
        setPreviewRevision((value) => value + 1);
      } else {
        setResults((s) => ({ ...s, [mediaId]: result }));
        if (["done", "processing", "needs_check"].includes(result.status)) {
          onChange(mediaId);
          setMessage("同じ削除依頼の状態を確認しました。");
        } else setMessage("本人認証または対象を確認できません。");
      }
    } catch {
      setMessage("本人認証または対象を確認できません。");
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    if (
      !preview ||
      busy ||
      !photoVisible ||
      !imageProof.current ||
      !installationRuntime.isCurrent(imageProof.current)
    )
      return;
    const target = preview;
    previewRef.current = null;
    setBusy(true);
    setPreview(null);
    verified(null);
    try {
      const result = await confirmPhotoDelete(namespace, new AbortController().signal, target);
      if ("requestId" in result && result.requestId === target.requestId) {
        setJobs((all) => [
          ...all.filter((r) => r.mediaId !== target.mediaId),
          { observationId, mediaId: target.mediaId, requestId: target.requestId },
        ]);
        setResults((s) => ({ ...s, [target.mediaId]: result }));
        onChange(target.mediaId);
      } else if (result.status === "review_again") {
        setMessage("対象が変わりました。再読み込みしてもう一度確認してください。");
      } else {
        if (result.status === "unavailable") {
          setJobs([]);
          setResults({});
        }
        setMessage("削除依頼の状態を確認できません。再読み込みして照合してください。");
      }
    } catch {
      setJobs([]);
      setResults({});
      setMessage("削除依頼の状態を確認できません。再読み込みして照合してください。");
    } finally {
      setBusy(false);
    }
  }
  async function recheck(job: PhotoReceipt) {
    historyCheck.current?.abort();
    setBusy(true);
    setResults((s) => ({ ...s, [job.mediaId]: { status: "processing" } }));
    try {
      const result = await photoDeleteCall(namespace, new AbortController().signal, {
        action: "photo_inspect",
        ...job,
      });
      if (result.status === "unavailable") {
        setJobs([]);
        setResults({});
        setMessage("削除履歴を確認できません。ログイン状態を確認してください。");
        return;
      }
      setResults((s) => ({ ...s, [job.mediaId]: result }));
      if ("requestId" in result && result.requestId === job.requestId) onChange(job.mediaId);
    } catch {
      setJobs([]);
      setResults({});
      setMessage("削除履歴を確認できません。再読み込みしてください。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3" aria-label="サーバーの写真を整理">
      <h3>サーバーの写真を整理</h3>
      <p>本人試用の許可された調査の未採用写真を、1枚ずつ選べます。</p>
      {entries
        .filter(
          (e) =>
            e.media_type === "image" &&
            !jobs.some(
              (j) =>
                j.mediaId === e.media_asset_id && results[j.mediaId]?.status !== "not_registered",
            ),
        )
        .map((e, i) => (
          <button
            key={e.media_asset_id}
            className={button}
            disabled={busy}
            onClick={() => void select(e.media_asset_id)}
          >
            写真{i + 1}をサーバーから削除
          </button>
        ))}
      {preview ? (
        <div
          ref={confirmation}
          tabIndex={-1}
          role="dialog"
          aria-label="写真1枚のサーバー削除を確認"
          className="space-y-3 rounded border p-3"
        >
          <p>{preview.name}</p>
          <PhotoDeletePreview
            key={`${preview.mediaId}:${preview.requestId}:${previewRevision}`}
            namespace={namespace}
            observationId={observationId}
            mediaId={preview.mediaId}
            generateThumbnail={generateThumbnail}
            onVerified={verified}
          />
          <p className="break-all">対象写真: {preview.mediaId}</p>
          <p>この写真のサーバー原本と専有サムネイルを削除します。元に戻せません。</p>
          <p>
            観察本文・残した写真・端末原本・写真アプリ・書き出し先を保持します。内部バックアップや既に取得されたコピーの即時消去は含みません。
          </p>
          <button
            className={button}
            disabled={busy || !photoVisible}
            onClick={() => void confirm()}
          >
            この写真1枚の削除を確定
          </button>
          <button
            className={button}
            disabled={busy}
            onClick={() => {
              verified(null);
              previewRef.current = null;
              setPreview(null);
            }}
          >
            キャンセル
          </button>
        </div>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
      {jobs.length ? (
        <div className="space-y-3">
          <h4>写真の削除履歴</h4>
          {jobs.map((job) => {
            const result = results[job.mediaId];
            const text =
              result?.status === "done" && result.checkedAt
                ? `削除済み（最終確認日時: ${new Date(result.checkedAt).toLocaleString("ja-JP")}）`
                : result?.status === "not_registered"
                  ? "削除依頼は未登録"
                  : !result || result.status === "processing"
                    ? "確認中"
                    : "確認・再処理が必要";
            return (
              <div key={job.mediaId} className="space-y-2 rounded border p-3">
                <p className="break-all">対象写真: {job.mediaId}</p>
                <p role="status">{text}</p>
                <p className="break-all text-xs">処理ID: {job.requestId}</p>
                <button className={button} disabled={busy} onClick={() => void recheck(job)}>
                  同じ処理で再確認
                </button>
                {result?.status === "not_registered" || result?.status === "review_again" ? (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => void select(job.mediaId, job)}
                  >
                    同じ処理IDで確認し直す
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
