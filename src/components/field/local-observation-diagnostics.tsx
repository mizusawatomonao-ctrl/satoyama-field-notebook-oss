"use client";

import { useState, useSyncExternalStore } from "react";
import { ObservationDiscardController } from "@/lib/local-drafts/observation-discard";
import { OwnerCopyCleanup } from "./owner-copy-cleanup";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { secondaryButtonClass } from "@/components/ui";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import {
  readLocalObservationDiagnostics,
  type LocalObservationDiagnostics,
} from "@/lib/local-drafts/local-observation-diagnostics";

const SOURCE = {
  vlf: "v2 / VLF・端末DBとVault",
  draft: "旧ローカルdraft・端末DB",
  r3_active: "旧R3・このタブの保存操作",
  r3_held: "旧R3・このタブの保留journal",
};

export function LocalObservationDiagnosticsPanel() {
  const { namespace } = useActiveNamespace();
  const runtimeKey = useSyncExternalStore(
    (changed) => installationRuntime.subscribe(changed),
    () => {
      const token = namespace && installationRuntime.capture(namespace);
      return token ? `${bindingKey(namespace!)}:${token.generation}` : null;
    },
    () => null,
  );
  const [snapshot, setSnapshot] = useState<{
    key: string;
    value: LocalObservationDiagnostics;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [operations, setOperations] = useState<{
    key: string;
    rows: Awaited<ReturnType<ObservationDiscardController["operations"]>>;
  } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (!namespace || namespace.auth_kind !== "permanent" || !runtimeKey) return null;
  const current = snapshot?.key === runtimeKey ? snapshot : null;
  const value = current?.value;
  const read = async () => {
    if (busy) return;
    setBusy(true);
    setSnapshot(null);
    setFailed(null);
    try {
      let storage: Storage | null = null;
      try {
        storage = window.sessionStorage;
      } catch {
        /* Fixed, local-only diagnostic below. */
      }
      const value = await readLocalObservationDiagnostics(namespace, storage);
      const rows = storage
        ? await new ObservationDiscardController(namespace, storage).operations()
        : [];
      setOperations({ key: runtimeKey, rows });
      setSnapshot({ key: runtimeKey, value });
    } catch {
      setFailed(runtimeKey);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="rounded border p-3" data-testid="local-observation-diagnostics">
      <summary>この端末の観察の保存元を確認</summary>
      <p className="my-2 text-sm">
        現在本人の記録をこの画面だけに表示します。保存元の読取は送信・削除・外部ログへの出力を行いません。本人限定の削除受付では対象と件数をまとめて確認します。
      </p>
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={busy}
        onClick={() => void read()}
      >
        {busy ? "確認中…" : "保存元と状態を読み取る"}
      </button>
      {failed === runtimeKey ? (
        <p role="alert">保存元を読み取れません。本人確認と保管状況を再確認してください。</p>
      ) : null}
      {value ? (
        <div className="mt-3 space-y-3" aria-live="polite">
          <p className="text-sm">
            表示は読取時点の記録です。サーバーの現在状態、原本のSHA・専有性、削除可能性は未確認です。
          </p>
          <p className="text-sm">
            旧R3はこのタブだけを確認します。他のブラウザタブ・ホーム画面アプリは別々に確認してください。journalに原本バイトは保存されません。
          </p>
          <p className="text-sm">
            旧Queueは完全bindingを持つjournal／commitと対応する行だけ表示します。対応のない旧Queue・別binding・Vaultだけの原本はこの一覧の対象外です。一覧にないことは不存在の証明ではありません。
          </p>
          {value.sessionStorage === "unavailable" ? (
            <p role="alert">このタブの旧R3保存元は読取不能です。未保存とは判定できません。</p>
          ) : null}
          {value.issues.length ? (
            <p role="alert">読み取れない記録があります。削除せず保管状況を確認してください。</p>
          ) : null}
          {value.records.length === 0 ? <p>今回読み取れた範囲に観察はありません。</p> : null}
          <OwnerCopyCleanup
            key={runtimeKey}
            owner={namespace}
            onDeleted={(draftIds) => {
              setSnapshot((previous) =>
                previous?.key === runtimeKey
                  ? {
                      ...previous,
                      value: {
                        ...previous.value,
                        records: previous.value.records.filter(
                          (r) => !r.draftId || !draftIds.includes(r.draftId),
                        ),
                      },
                    }
                  : previous,
              );
            }}
          />
          {operations?.key === runtimeKey
            ? operations.rows.map((row) => (
                <p key={row.operationId}>
                  削除operation：{row.operationId} ／{" "}
                  {row.phase === "committed"
                    ? "確定を読取照合済み・最小来歴保持"
                    : "準備済み・原本削除未確定、対象を再プレビューして同じ操作を確認"}
                </p>
              ))
            : null}
          {value.records.map((record) => (
            <article
              data-testid="local-observation-record"
              className="space-y-1 break-all rounded border p-2 text-sm"
              key={`${record.source}:${record.draftId ?? record.localId}`}
            >
              <h3 className="font-semibold">{record.name || "名称不明／名称情報なし"}</h3>
              <p>保存元：{SOURCE[record.source]}</p>
              {record.observedAt ? <p>観察日時：{record.observedAt}</p> : null}
              <p>端末ID：{record.localId}</p>
              {record.draftId ? <p>draft ID：{record.draftId}</p> : null}
              <p>
                端末状態：{record.localState} ／ 本文同期の保存情報：{record.bodyState}
              </p>
              <p>記録済みサーバーID：{record.serverId ?? "未確認"}</p>
              <p>
                関連原本：{record.media.length}件 ／ D保全操作：
                {record.custodyPending ? "未完了あり" : "この記録への未完了参照は検出なし"}
              </p>
              {record.media.map((media, index) => (
                <p key={`${media.localId}:${index}`}>
                  原本ID：{media.localId} ／ {media.state} ／ Blob：
                  {media.localCopyPurged
                    ? "外部保全後に整理済み"
                    : media.blobPresent === null
                      ? "journalでは判定不可"
                      : media.blobPresent
                        ? "キーあり・バイト未検証"
                        : "キーなし・要確認"}{" "}
                  ／ 送信履歴：{media.history ? "証拠あり・照合必要" : "この保存情報では検出なし"}
                </p>
              ))}
              {record.queue.map((q) => (
                <p key={q.localId}>
                  対応Queue：{q.localId} ／ {q.state}・{q.disposition} ／ 旧Blobキー：
                  {q.blobPresent ? "あり" : "なし"}
                </p>
              ))}
            </article>
          ))}
          <p role="status">
            削除受付は本人・端末・対象を限定した配信設定と安全検査が成立した場合だけ表示されます。
          </p>
        </div>
      ) : null}
    </details>
  );
}
