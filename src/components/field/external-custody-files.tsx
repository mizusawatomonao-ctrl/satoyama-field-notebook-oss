"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { installationRuntime } from "@/lib/installation/runtime";
import { buttonClass, inputClass, secondaryButtonClass } from "@/components/ui";
import { canShareFile, downloadFile } from "@/lib/media/original-custody/browser";

const subscribe = (notify: () => void) => installationRuntime.subscribe(notify);

/** Keep the native picker mounted during a same-binding refresh on return to the PWA. */
export function useCustodyBinding() {
  const { namespace, localNamespace, loading, error, retry } = useActiveNamespace();
  // The provider publishes a local namespace only while continuity is allowed.
  // It keeps the workspace mounted; only an active namespace enables actions.
  const owner = namespace ?? localNamespace;
  const generation = useSyncExternalStore(
    subscribe,
    () => (owner ? (installationRuntime.captureLocal(owner)?.generation ?? -1) : -1),
    () => -1,
  );
  return {
    owner:
      owner?.auth_kind === "permanent" && generation >= 0
        ? (installationRuntime.captureLocal(owner)?.namespace ?? null)
        : null,
    generation,
    active: !!namespace && !loading && !error && generation >= 0,
    loading,
    retry,
  };
}

export function formatCustodySize(bytes: number) {
  const units =
    bytes >= 1_000_000_000
      ? ([1_000_000_000, "GB"] as const)
      : bytes >= 1_000_000
        ? ([1_000_000, "MB"] as const)
        : bytes >= 1_000
          ? ([1_000, "kB"] as const)
          : ([1, "B"] as const);
  return `${(bytes / units[0]).toLocaleString("ja-JP", { maximumFractionDigits: 1 })} ${units[1]}`;
}

export function CustodyProgress({
  message,
  busy,
  onCancel,
}: {
  message: string;
  busy: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="status">{message || (busy ? "保全状況を確認中です。" : "")}</p>
      {busy && (
        <button type="button" className={secondaryButtonClass} onClick={onCancel}>
          中断
        </button>
      )}
    </div>
  );
}

export function ExternalReadback({
  disabled,
  location,
  onLocation,
  onFiles,
  onCancel,
  includeManifest = false,
}: {
  disabled: boolean;
  includeManifest?: boolean;
  location: string;
  onLocation: (value: string) => void;
  onFiles: (files: File[]) => void;
  onCancel: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = picker.current;
    input?.addEventListener("cancel", onCancel);
    return () => input?.removeEventListener("cancel", onCancel);
  }, [onCancel]);
  return (
    <fieldset disabled={disabled} className="space-y-2 rounded-lg border border-current/15 p-3">
      <legend className="px-1 font-medium">手元のファイルでバックアップを確認</legend>
      <label className="block">
        保存場所の名前
        <input
          className={inputClass}
          maxLength={80}
          placeholder="例　自分の写真フォルダー"
          value={location}
          onChange={(event) => onLocation(event.target.value)}
        />
      </label>
      <p className="text-sm">選ぶファイルがある写真アプリやフォルダーの名前を入力してください。</p>
      <label className="block">
        {includeManifest
          ? "保存先から写真・動画と確認用ファイルを選ぶ"
          : "手元の写真・動画をまとめて選ぶ"}
        <input
          ref={picker}
          type="file"
          multiple
          className="block w-full text-sm"
          disabled={!location.trim()}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length) onFiles(files);
          }}
        />
      </label>
      <p className="text-sm">
        ファイル名を変更していても、中身が同じ写真・動画を探せます。
        {includeManifest && " 保存した確認用ファイルも一緒に選んでください。"}
        写真アプリで変換されたファイルは一致しません。
      </p>
    </fieldset>
  );
}

export type HandoffResult = "download_requested" | "shared" | "failed" | "cancelled" | "unknown";

export function ExternalFileHandoff({
  file,
  disabled,
  current,
  onResult,
  onCancel,
  onShareStart,
  shareAllowed = true,
  externalProof = true,
}: {
  file: File;
  disabled?: boolean;
  shareAllowed?: boolean;
  externalProof?: boolean;
  current: () => boolean;
  onResult: (result: HandoffResult) => void;
  onCancel: () => void;
  onShareStart?: () => void;
}) {
  const active = useRef(false);
  const inFlight = useRef(false);
  const actions = useRef<HTMLDivElement>(null);
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    actions.current?.focus({ preventScroll: true });
    actions.current?.scrollIntoView({ block: "nearest" });
  }, [file]);

  async function share() {
    if (inFlight.current || !current()) return;
    inFlight.current = true;
    setSharing(true);
    onShareStart?.();
    try {
      // No asynchronous work before this call. This click supplies activation.
      await navigator.share({ files: [file] });
      if (active.current) onResult(current() ? "shared" : "unknown");
    } catch (error) {
      if (active.current)
        onResult(
          !current()
            ? "unknown"
            : error instanceof DOMException && error.name === "AbortError"
              ? "cancelled"
              : "failed",
        );
    } finally {
      inFlight.current = false;
      if (active.current) setSharing(false);
    }
  }

  return (
    <div
      ref={actions}
      role="group"
      aria-label="保存方法"
      tabIndex={-1}
      className="flex flex-wrap items-center gap-2 rounded-lg border p-3"
    >
      <p className="w-full break-all text-sm">{file.name}</p>
      <button
        type="button"
        className={buttonClass}
        disabled={disabled || sharing}
        onClick={() => {
          if (inFlight.current || !current()) return;
          try {
            downloadFile(file);
            onResult("download_requested");
          } catch {
            onResult("failed");
          }
        }}
      >
        ファイルとして保存
      </button>
      {shareAllowed && canShareFile(file) && (
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={disabled || sharing}
          onClick={() => void share()}
        >
          共有して保存先を選ぶ
        </button>
      )}
      <button type="button" className={secondaryButtonClass} disabled={sharing} onClick={onCancel}>
        閉じる
      </button>
      <p className="w-full text-sm">
        {externalProof
          ? "保存先から実ファイルを選び直して照合してください。"
          : "保存・共有後は保存先でファイルをご確認ください。"}
      </p>
    </div>
  );
}
