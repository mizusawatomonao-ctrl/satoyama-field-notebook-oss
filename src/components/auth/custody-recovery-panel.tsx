"use client";

import { useState, useSyncExternalStore } from "react";
import { installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  cancelCustodyOperation,
  completeCustodySwitch,
  confirmCustodyDiscardIntent,
  confirmCustodyExport,
  DISCARD_LOSS_WARNING,
  EXPORT_PRIVACY_WARNING,
  prepareCustodyDiscard,
  prepareCustodyExport,
  purgeCustodyDiscard,
  readCustodyExportFile,
  recordCustodyExportHandoff,
  recoverCustodyOperations,
  type VerifyBinding,
} from "@/lib/custody/protocol";

/** Internal D surface only. No route or production screen imports this component.
 * E must provide visual original selection and pass its reviewed discard IDs.
 */
export const LOCAL_CUSTODY_UI_ENABLED = false;
type Operations = Awaited<ReturnType<typeof recoverCustodyOperations>>;

export function CustodyRecoveryPanel({
  namespace,
  verifyBinding,
  reviewedDiscardIds = [],
  finishSignOut,
}: {
  namespace: ActiveNamespace;
  verifyBinding: VerifyBinding;
  reviewedDiscardIds?: string[];
  finishSignOut: () => Promise<void>;
}) {
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => installationRuntime.capture(namespace)?.generation ?? null,
    () => null,
  );
  const [operations, setOperations] = useState<Operations>([]);
  const [checked, setChecked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [resultGeneration, setResultGeneration] = useState<number | null>(null);
  const token = () => installationRuntime.capture(namespace);
  const refresh = async () => {
    const rows = await recoverCustodyOperations(namespace, token(), verifyBinding);
    const current = token();
    if (!current) throw new Error("context_changed");
    setResultGeneration(current.generation);
    setOperations(rows);
    setChecked([]);
  };
  const run = async (action: () => Promise<unknown>, refreshAfter = true) => {
    setBusy(true);
    setMessage("");
    setChecked([]);
    try {
      await action();
      if (refreshAfter) await refresh();
    } catch {
      setOperations([]);
      setMessage(
        "処理結果を確かめられませんでした。ログイン状態と保存したファイルを確認し、復旧状況を読み直してください。",
      );
    } finally {
      setBusy(false);
    }
  };
  const download = async (id: string, fileId: string) => {
    const file = await readCustodyExportFile(namespace, token(), verifyBinding, id, fileId);
    if (!installationRuntime.isCurrent(file.handoff_token)) throw new Error("context_changed");
    const url = URL.createObjectURL(file.blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.filename;
      anchor.click();
      await recordCustodyExportHandoff(
        namespace,
        file.handoff_token,
        verifyBinding,
        id,
        fileId,
        file.attempt_id,
        "requested",
      );
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  };
  // Frozen, unresolved or foreign runtime never renders even cached filenames/counts.
  const rows = generation !== null && generation === resultGeneration ? operations : [];
  if (generation === null) return <p>端末内の保管状況を安全に確認できるまでお待ちください。</p>;
  return (
    <section aria-label="端末内の保管と復旧" className="space-y-4">
      <p>{EXPORT_PRIVACY_WARNING}</p>
      <p>
        書き出すだけでは保存完了になりません。保存先を開き、記録ファイルとすべての原本を確認してください。
      </p>
      <button disabled={busy || generation === null} onClick={() => void run(refresh)}>
        復旧状況を確認
      </button>
      <button
        disabled={busy || generation === null}
        onClick={() =>
          void run(() =>
            prepareCustodyExport(namespace, token(), verifyBinding, crypto.randomUUID()),
          )
        }
      >
        個別ファイルの書き出しを準備
      </button>
      {reviewedDiscardIds.length > 0 ? (
        <div>
          <p>{DISCARD_LOSS_WARNING}</p>
          <p>
            写真を見比べて選んだ {reviewedDiscardIds.length}{" "}
            件のアプリ内原本が対象です。ごみ箱の段階では容量は減りません。
          </p>
          <button
            disabled={busy || generation === null}
            onClick={() =>
              void run(() =>
                prepareCustodyDiscard(
                  namespace,
                  token(),
                  verifyBinding,
                  crypto.randomUUID(),
                  reviewedDiscardIds,
                ),
              )
            }
          >
            選んだ原本の破棄を準備
          </button>
        </div>
      ) : null}
      {rows.map((row) => (
        <div key={row.operation_id} className="space-y-2 rounded border p-3">
          {row.kind === "discard" && (row.phase === "prepared" || row.phase === "trash_marked") ? (
            <ul aria-label="破棄するアプリ内原本">
              {row.targets.map((target) => (
                <li key={target.local_original_id}>
                  {target.filename ?? "名前のない原本"} · {target.size_bytes} バイト
                  <small className="block">対象の原本 ID: {target.local_original_id}</small>
                </li>
              ))}
            </ul>
          ) : null}
          <p>
            {row.kind === "export" ? "書き出し" : "原本の破棄"}：
            {row.phase === "isolated"
              ? "外部保存は利用者確認済み・端末内で隔離済み"
              : row.phase === "purged"
                ? "アプリ内コピーを完全削除済み"
                : row.phase === "cancelled"
                  ? "取り消し済み"
                  : "利用者による確認待ち"}
          </p>
          {row.inventory_changed ? (
            <p role="alert">
              保管状況が変わったため、この操作は完了できません。取り消して、対象を確認し直してください。
            </p>
          ) : null}
          {row.kind === "export" && row.phase === "prepared" ? (
            <>
              {row.files.map((file) => (
                <div key={file.file_id}>
                  <button
                    disabled={busy || row.inventory_changed}
                    onClick={() => void run(() => download(row.operation_id, file.file_id))}
                  >
                    {file.filename} を書き出す
                  </button>
                  <p>
                    {file.handoff === "requested"
                      ? "書き出しを要求済み・保存先は未確認"
                      : file.handoff === "failed"
                        ? "書き出し失敗"
                        : file.handoff === "unknown"
                          ? "書き出し結果不明"
                          : "まだ書き出していません"}
                  </p>
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy || file.handoff !== "requested"}
                      checked={checked.includes(file.file_id)}
                      onChange={(event) =>
                        setChecked((ids) =>
                          event.target.checked
                            ? [...ids, file.file_id]
                            : ids.filter((id) => id !== file.file_id),
                        )
                      }
                    />
                    保存先でこのファイルを開き、内容を確認しました
                  </label>
                </div>
              ))}
              <button
                disabled={busy || row.inventory_changed || checked.length !== row.files.length}
                onClick={() =>
                  void run(() =>
                    confirmCustodyExport(namespace, token(), verifyBinding, row.operation_id, {
                      action: "I_CHECKED_DESTINATION_FILES",
                      received_file_ids: checked,
                    }),
                  )
                }
              >
                すべて受け取ったことを確認し、端末内で隔離する
              </button>
            </>
          ) : null}
          {row.kind === "discard" && row.phase === "prepared" ? (
            <>
              <p>{DISCARD_LOSS_WARNING}</p>
              <button
                disabled={busy || row.inventory_changed}
                onClick={() =>
                  void run(() =>
                    confirmCustodyDiscardIntent(
                      namespace,
                      token(),
                      verifyBinding,
                      row.operation_id,
                      "THESE_ORIGINALS_ARE_UNWANTED_AND_MAY_BE_THE_ONLY_COPY",
                    ),
                  )
                }
              >
                この写真自体は不要です。唯一のコピーかもしれないことを理解して、ごみ箱へ入れる
              </button>
            </>
          ) : null}
          {row.kind === "discard" && row.phase === "trash_marked" ? (
            <>
              <p>{DISCARD_LOSS_WARNING}</p>
              <p>選択した {row.original_ids.length} 件のアプリ内コピーだけを完全削除します。</p>
              <button
                disabled={busy || row.inventory_changed}
                onClick={() =>
                  void run(() =>
                    purgeCustodyDiscard(
                      namespace,
                      token(),
                      verifyBinding,
                      row.operation_id,
                      "PERMANENTLY_DELETE_THESE_APP_COPIES",
                    ),
                  )
                }
              >
                対象を再確認しました。復元できない完全削除を実行する
              </button>
            </>
          ) : null}
          {row.phase === "prepared" || row.phase === "trash_marked" ? (
            <button
              disabled={busy}
              onClick={() =>
                void run(() =>
                  cancelCustodyOperation(namespace, token(), verifyBinding, row.operation_id),
                )
              }
            >
              取り消す・原本を保持する
            </button>
          ) : null}
        </div>
      ))}
      <button
        disabled={busy || generation === null}
        onClick={() =>
          void run(
            () => completeCustodySwitch(namespace, token(), verifyBinding, finishSignOut),
            false,
          )
        }
      >
        保管状況を再確認してログアウト
      </button>
      {message ? <p role="alert">{message}</p> : null}
    </section>
  );
}
