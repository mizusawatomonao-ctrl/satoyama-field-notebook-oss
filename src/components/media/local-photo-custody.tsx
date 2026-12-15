"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  cancelCustodyOperation,
  confirmCustodyExport,
  EXPORT_PRIVACY_WARNING,
  inventoryCustody,
  prepareCustodyExport,
  readCustodyExportFile,
  recordCustodyExportHandoff,
  recoverCustodyOperations,
  type VerifyBinding,
} from "@/lib/custody/protocol";
import { verifyExternalCustodyFiles, type RecoveredExport } from "@/lib/custody/external-files";

type Snapshot = {
  inventory: Awaited<ReturnType<typeof inventoryCustody>>;
  operations: RecoveredExport[];
  generation: number;
};

/** Export-only D adapter. There is deliberately no discard or switch capability. */
export function LocalPhotoCustody({
  namespace,
  verifyBinding,
  blocked,
  suspended,
  onActivity,
  onFrozen,
}: {
  namespace: ActiveNamespace;
  verifyBinding: VerifyBinding;
  blocked: boolean;
  suspended: boolean;
  onActivity: (busy: boolean) => void;
  onFrozen: (frozen: boolean, generation: number | null) => void;
}) {
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => installationRuntime.capture(namespace)?.generation ?? null,
    () => null,
  );
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [checked, setChecked] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const running = useRef(false);
  const sequence = useRef(0);
  const urls = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // A prepared operation ID survives an uncertain prepare in this screen. Reload
  // discovers the durable journal instead of automatically preparing another set.
  const preparation = useRef<string | null>(null);
  useEffect(() => {
    const invalidate = () => {
      sequence.current++;
    };
    const revoke = () => {
      for (const [url, timer] of urls.current) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      urls.current.clear();
    };
    const stop = installationRuntime.subscribe(() => {
      if (!installationRuntime.capture(namespace)) revoke();
    });
    return () => {
      invalidate();
      stop();
      revoke();
      onActivity(false);
    };
  }, [namespace, onActivity]);
  const token = () => {
    const current = installationRuntime.capture(namespace);
    if (!current) throw new Error("context_changed");
    return current;
  };
  const readSnapshot = async () => {
    const inventory = await inventoryCustody(namespace, token(), verifyBinding);
    const operations = await recoverCustodyOperations(namespace, token(), verifyBinding);
    return {
      inventory,
      operations: operations.filter((row) => row.kind === "export"),
      generation: token().generation,
    };
  };
  const run = async (action?: () => Promise<string | void>) => {
    if (running.current || blocked || suspended || generation === null) return;
    running.current = true;
    const request = ++sequence.current;
    setBusy(true);
    onActivity(true);
    setMessage("");
    setChecked({});
    try {
      const result = await action?.();
      if (sequence.current !== request) return;
      const fresh = await readSnapshot();
      if (sequence.current !== request || token().generation !== fresh.generation) return;
      setSnapshot(fresh);
      onFrozen(
        fresh.inventory.pending_operation_ids.length > 0 ||
          fresh.operations.some((row) => row.phase === "isolated") ||
          fresh.inventory.switch_completion_unknown,
        fresh.generation,
      );
      setMessage(
        result || "保全状況と中断記録を読み直しました。自動書出し・隔離は行っていません。",
      );
    } catch {
      if (sequence.current === request) {
        setSnapshot(null);
        onFrozen(true, null);
        setMessage(
          "処理結果を確認できません。容量・認証・保管状況と保存先を確認し、読み直してください。未確認の隔離は行いません。",
        );
      }
    } finally {
      if (sequence.current === request) {
        running.current = false;
        setBusy(false);
        onActivity(false);
      }
    }
  };
  const download = async (operationId: string, fileId: string) => {
    const file = await readCustodyExportFile(
      namespace,
      token(),
      verifyBinding,
      operationId,
      fileId,
    );
    if (!installationRuntime.isCurrent(file.handoff_token)) throw new Error("context_changed");
    const url = URL.createObjectURL(file.blob);
    const timer = setTimeout(() => {
      URL.revokeObjectURL(url);
      urls.current.delete(url);
    }, 30_000);
    urls.current.set(url, timer);
    let outcome: "requested" | "failed" = "failed";
    try {
      if (!installationRuntime.isCurrent(file.handoff_token)) throw new Error("context_changed");
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.filename;
      anchor.click();
      outcome = "requested";
    } finally {
      await recordCustodyExportHandoff(
        namespace,
        file.handoff_token,
        verifyBinding,
        operationId,
        fileId,
        file.attempt_id,
        outcome,
      );
    }
  };
  const visible =
    !suspended && generation !== null && generation === snapshot?.generation ? snapshot : null;
  const disabled = busy || blocked;
  if (suspended || generation === null)
    return <p role="status">本人の保全記録を安全に確認できるまで操作できません。</p>;
  return (
    <section aria-label="保全セットの退避と読取復旧" className="space-y-4 rounded border p-3">
      <h2>保全セットの退避と読取復旧</h2>
      <p>{EXPORT_PRIVACY_WARNING}</p>
      <p>
        IndexedDB内保存、書出し要求、保存先の本人確認、隔離は別の状態です。OS保存・サーバー同期を保証しません。
      </p>
      <p>中断後はまず記録を読み直してください。結果不明のダウンロードを自動再送しません。</p>
      <button type="button" disabled={disabled} onClick={() => void run()}>
        保全状況・中断記録を読み直す
      </button>
      {visible ? (
        <>
          <dl aria-label="現在の完全bindingのcustody状況">
            <dt>未解決の原本（未整理・写真のみ保管・関連付けを含む）</dt>
            <dd>{visible.inventory.unresolved_original_ids.length} 件</dd>
            <dt>draft未解決</dt>
            <dd>{visible.inventory.unresolved_draft_ids.length} 件</dd>
            <dt>Queue未解決</dt>
            <dd>{visible.inventory.unresolved_queue_ids.length} 件</dd>
            <dt>retention-only原本（保管継続のみ）</dt>
            <dd>{visible.inventory.retention_only_original_ids.length} 件</dd>
            <dt>保全操作未完了</dt>
            <dd>{visible.inventory.pending_operation_ids.length} 件</dd>
          </dl>
          <p>
            未整理と写真のみ保管、個別書出し未確認は写真一覧で確認できます。単に保管中の原本を未送信とは扱いません。
          </p>
          <button
            type="button"
            disabled={
              disabled ||
              visible.inventory.in_flight_or_unknown ||
              visible.inventory.pending_operation_ids.length > 0
            }
            onClick={() =>
              void run(async () => {
                preparation.current ??= crypto.randomUUID();
                await prepareCustodyExport(namespace, token(), verifyBinding, preparation.current);
                preparation.current = null;
              })
            }
          >
            manifestと必要ファイルの退避を準備
          </button>
          {visible.operations.map((row) => (
            <div key={row.operation_id} className="space-y-3 rounded border p-3">
              <p>保全操作 ID: {row.operation_id}</p>
              <p>
                {row.phase === "isolated"
                  ? "保存先は本人確認済み・隔離済み（アプリ内原本は保持）"
                  : row.phase === "cancelled"
                    ? "退避操作は取消済み・原本を保持"
                    : "退避準備済み・保存先は未確認"}
              </p>
              {row.inventory_changed ? (
                <p role="alert">
                  凍結した保管状況が変わっています。取り消して対象を確認し直してください。
                </p>
              ) : null}
              <ul>
                {row.files.map((file) => (
                  <li key={file.file_id} className="space-y-2">
                    <p>
                      {file.filename} · {file.size_bytes} バイト · SHA-256: {file.checksum_sha256}
                    </p>
                    <p>
                      {row.phase === "isolated"
                        ? "保存先は本人確認済み"
                        : file.handoff === "requested"
                          ? "書出し要求済み・保存先は未確認"
                          : file.handoff === "failed"
                            ? "書出し失敗・保存先は未確認"
                            : file.handoff === "unknown"
                              ? "書出し結果不明・保存先は未確認"
                              : "未書出し・保存先は未確認"}
                    </p>
                    {row.phase === "prepared" ? (
                      <>
                        <button
                          type="button"
                          disabled={disabled || row.inventory_changed}
                          onClick={() => void run(() => download(row.operation_id, file.file_id))}
                        >
                          {file.filename} を
                          {file.handoff === "not_requested" ? "書き出す" : "明示的に再書出し"}
                        </button>
                        <label>
                          <input
                            type="checkbox"
                            disabled={
                              disabled || row.inventory_changed || file.handoff !== "requested"
                            }
                            checked={(checked[row.operation_id] ?? []).includes(file.file_id)}
                            onChange={(event) => {
                              const value = event.currentTarget.checked;
                              setChecked((old) => ({
                                ...old,
                                [row.operation_id]: value
                                  ? [...(old[row.operation_id] ?? []), file.file_id]
                                  : (old[row.operation_id] ?? []).filter(
                                      (id) => id !== file.file_id,
                                    ),
                              }));
                            }}
                          />
                          保存先で {file.filename} を開き、内容を確認しました
                        </label>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
              {row.phase === "prepared" ? (
                <>
                  <p>
                    manifestを含む全必要ファイルを保存先で開いて確認してください。個別写真の本人確認・外部ファイル照合だけでは隔離しません。読み直し・再書出し後は再確認が必要です。
                  </p>
                  <button
                    type="button"
                    disabled={
                      disabled ||
                      row.inventory_changed ||
                      row.files.some(
                        (file) =>
                          file.handoff !== "requested" ||
                          !(checked[row.operation_id] ?? []).includes(file.file_id),
                      )
                    }
                    onClick={() => {
                      const ids = checked[row.operation_id] ?? [];
                      void run(async () => {
                        await confirmCustodyExport(
                          namespace,
                          token(),
                          verifyBinding,
                          row.operation_id,
                          { action: "I_CHECKED_DESTINATION_FILES", received_file_ids: ids },
                        );
                      });
                    }}
                  >
                    全必要ファイルの保存先確認を確定し、隔離する
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      void run(async () => {
                        await cancelCustodyOperation(
                          namespace,
                          token(),
                          verifyBinding,
                          row.operation_id,
                        );
                        preparation.current = null;
                      })
                    }
                  >
                    退避操作を取り消す・原本を保持
                  </button>
                </>
              ) : null}
              <ExternalFiles
                disabled={disabled}
                onCheck={(manifest, files) =>
                  void run(async () => {
                    // Reauthenticate and rediscover the exact operation; never trust cached UI.
                    const operations = await recoverCustodyOperations(
                      namespace,
                      token(),
                      verifyBinding,
                    );
                    const current = token();
                    const operation = operations.find(
                      (candidate) => candidate.operation_id === row.operation_id,
                    );
                    if (!operation) throw new Error("missing_journal");
                    const result = await verifyExternalCustodyFiles(
                      namespace,
                      operation,
                      manifest,
                      files,
                      () => {
                        if (!installationRuntime.isCurrent(current))
                          throw new Error("context_changed");
                      },
                    );
                    return `外部バックアップの ${result.matched_files} ファイルの形式・対象・サイズ・SHA-256が一致しました。再取込み・復元・隔離は行っていません。`;
                  })
                }
              />
            </div>
          ))}
        </>
      ) : (
        <p>保全状況と元の完全bindingのD journalを読み直すと、中断した退避を確認できます。</p>
      )}
      {message && (!snapshot || visible) ? <p role="status">{message}</p> : null}
      <p>この画面は原本を削除せず、ログアウト・アカウント移管・サーバー送信を行いません。</p>
    </section>
  );
}

function ExternalFiles({
  disabled,
  onCheck,
}: {
  disabled: boolean;
  onCheck: (manifest: File | null, files: File[]) => void;
}) {
  const [manifest, setManifest] = useState<File | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  return (
    <fieldset disabled={disabled} className="space-y-2">
      <legend>外部バックアップの読取専用照合</legend>
      <p>
        この操作のmanifestと全個別ファイルを選択してください。個別ファイル名はmanifest記載の名前を使用します。元のD
        journalがないセットは照合できません。内容を送信・ログ記録・再取込みしません。
      </p>
      <label>
        外部manifest
        <input
          type="file"
          accept=".json,application/json"
          onChange={(event) => setManifest(event.currentTarget.files?.[0] ?? null)}
        />
      </label>
      <label>
        外部の個別原本ファイル
        <input
          type="file"
          multiple
          onChange={(event) => setFiles(Array.from(event.currentTarget.files ?? []))}
        />
      </label>
      <button
        type="button"
        disabled={disabled || !manifest}
        onClick={() => onCheck(manifest, files)}
      >
        選択した外部ファイルを照合
      </button>
    </fieldset>
  );
}
