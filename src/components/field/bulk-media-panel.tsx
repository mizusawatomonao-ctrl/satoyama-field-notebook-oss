"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { bindingKey, installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  assertBulkCurrent,
  canBulkSend,
  canBulkSendUnsent,
  exportBulkOriginals,
  listBulkRecords,
  sendBulkMedia,
  type BulkRecord,
  type BulkTarget,
} from "@/lib/local-drafts/bulk-media";
import { mediaSyncLabel } from "@/lib/local-drafts/split-sync";
import { ownerPreviewEnabled } from "@/lib/media/owner-preview/contract";
import {
  chooseExportDirectory,
  createExportWriter,
  type DirectoryPickerWindow,
} from "@/lib/original-vault/export-directory";
import { buttonClass, secondaryButtonClass } from "@/components/ui";

const subscribeConnection = (notify: () => void) => {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
  };
};
export function BulkMediaPanel({ owner }: { owner: ActiveNamespace }) {
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => installationRuntime.capture(owner)?.generation ?? -1,
    () => -1,
  );
  if (generation < 0 || owner.auth_kind !== "permanent") return null;
  return (
    <Workspace
      key={`${bindingKey(owner)}:${generation}`}
      owner={owner}
      token={installationRuntime.capture(owner)!}
    />
  );
}
function Workspace({ owner, token }: { owner: ActiveNamespace; token: ContextToken }) {
  const [opened, setOpened] = useState(false);
  const [records, setRecords] = useState<BulkRecord[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState<BulkTarget[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [resumeExpired, setResumeExpired] = useState(false);
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState("");
  const controller = useRef<AbortController | null>(null);
  const manifestUrl = useRef<string | null>(null);
  const online = useSyncExternalStore(
    subscribeConnection,
    () => navigator.onLine,
    () => true,
  );
  const available =
    typeof window !== "undefined" &&
    typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function";
  useEffect(
    () => () => {
      controller.current?.abort();
      if (manifestUrl.current) URL.revokeObjectURL(manifestUrl.current);
    },
    [],
  );
  const load = async () => {
    const rows = await listBulkRecords(owner, token);
    assertBulkCurrent(owner, token);
    setRecords(rows);
    return rows;
  };
  const read = async () => {
    if (controller.current) return;
    const job = new AbortController();
    controller.current = job;
    setBusy(true);
    setMessage("");
    setProgress("");
    try {
      await load();
      setOpened(true);
    } catch {
      if (installationRuntime.isCurrent(token)) {
        setRecords([]);
        setSelected([]);
        setConfirmation(null);
        setMessage(
          "保存記録・原本の整合性を確認できません。一括操作を保留します。既存の原本は変更していません。",
        );
      }
    } finally {
      controller.current = null;
      if (installationRuntime.isCurrent(token)) setBusy(false);
    }
  };
  const allTargets = records.flatMap((record) => record.media.map((media) => ({ record, media })));
  const exportable = allTargets.filter(
    ({ record, media }) => !record.purgedOriginalIds?.includes(media.local_original_id),
  );
  const eligible = allTargets.filter(({ record, media }) => canBulkSend(record, media));
  const targets = eligible.filter(({ media }) => selected.includes(media.link_operation_id));
  const bytes = targets.reduce((sum, t) => sum + t.media.original.size_bytes, 0);
  const send = async () => {
    if (controller.current || !confirmation?.length || !online) return;
    const selection = confirmation;
    setConfirmation(null);
    const job = new AbortController();
    controller.current = job;
    setBusy(true);
    setMessage("");
    setProgress(`正式登録確認：0 / ${selection.length}件`);
    try {
      let deleted = 0;
      const complete = await sendBulkMedia(
        owner,
        token,
        selection,
        job.signal,
        (n, count) => {
          deleted = count;
          setProgress(`${count ? "同期結果の確認" : "正式登録確認"}：${n} / ${selection.length}件`);
        },
        undefined,
        resumeExpired,
      );
      assertBulkCurrent(owner, token);
      setMessage(
        complete
          ? deleted
            ? `同期を終了した写真が${deleted}件あります。各写真の登録結果を確認してください。端末内原本は保持しています。`
            : ownerPreviewEnabled()
              ? "選択した各項目の照合が完了しました。端末に原本を保持しています。"
              : "選択した原本の正式登録を確認しました。端末内原本は保持しています。"
          : "結果不明・要確認の原本で一括同期を停止しました。後続は送信していません。未送信だけを選択して別の観察を進めるか、中断した原本を選んで同じ操作を再照合してください。",
      );
    } catch {
      if (installationRuntime.isCurrent(token))
        setMessage(
          "一括同期は中断・要確認です。原本と既存操作は保持しています。一覧を読み直し、同じ対象を選択して再照合してください。",
        );
    } finally {
      try {
        if (installationRuntime.isCurrent(token)) await load();
      } catch {
        if (installationRuntime.isCurrent(token)) {
          setRecords([]);
          setMessage(
            "同期結果を読み取れません。成功とは扱わず、記録と原本を保持しています。一覧を読み直してください。",
          );
        }
      }
      controller.current = null;
      setResumeExpired(false);
      if (installationRuntime.isCurrent(token)) setBusy(false);
    }
  };
  const exportAll = async () => {
    if (controller.current || !exportable.length) return;
    const job = new AbortController();
    controller.current = job;
    setBusy(true);
    setMessage("");
    setProgress(`書込終了：0 / ${exportable.length}件（保存先の本人確認前）`);
    try {
      // Keep the picker in this user activation, before reading any database/blob.
      const directory = await chooseExportDirectory();
      const check = () => assertBulkCurrent(owner, token, job.signal.aborted);
      check();
      const write = await createExportWriter(directory, check);
      await exportBulkOriginals(owner, token, allTargets, job.signal, write, (n) =>
        setProgress(`書込終了：${n} / ${exportable.length}件（保存先の本人確認前）`),
      );
      check();
      setMessage(
        "選択フォルダへの書込終了を確認しました。保存先で原本とmanifestを開いて確認してください。端末外保全完了・ログアウト可能とは扱いません。",
      );
    } catch {
      if (installationRuntime.isCurrent(token))
        setMessage(
          "書き出しは中止・失敗・結果未確認です。保存済み原本は保持しています。作成されたフォルダのmanifestで未確認対象を確認してください。自動再実行はしません。",
        );
    } finally {
      controller.current = null;
      if (installationRuntime.isCurrent(token)) setBusy(false);
    }
  };
  const saveFallbackManifest = () => {
    assertBulkCurrent(owner, token);
    if (manifestUrl.current) URL.revokeObjectURL(manifestUrl.current);
    const blob = new Blob(
      [
        JSON.stringify(
          {
            version: 1,
            external_preservation: "not_confirmed",
            mode: "individual_export_required",
            observations: records.map((r) => ({
              observation_local_id: r.observationLocalId,
              draft_id: r.draftId,
              media: r.media.map((m) => ({
                link_operation_id: m.link_operation_id,
                local_original_id: m.local_original_id,
                display_order: m.display_order,
                receipt: m.original,
                ...(r.purgedOriginalIds?.includes(m.local_original_id) && {
                  local_binary: "external_custody",
                }),
              })),
            })),
          },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    );
    manifestUrl.current = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = manifestUrl.current;
    anchor.download = `satoyama-manifest-${crypto.randomUUID()}.json`;
    anchor.click();
    setMessage(
      "manifestのダウンロードを要求しました。原本は下の観察別操作で個別に保存し、保存先で確認してください。",
    );
  };
  return (
    <section className="space-y-3 rounded border p-3" data-testid="bulk-media-panel">
      <h3 className="font-semibold">複数観察の原本書き出し・写真と動画の同期</h3>
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={busy || !!confirmation}
        onClick={() => void read()}
      >
        {opened ? "一括操作の一覧を読み直す" : "一括操作の対象を確認する"}
      </button>
      {opened ? (
        <>
          <p>
            この端末・現在の本人情報の確定済み観察：{records.length}件 ／ 原本：{allTargets.length}
            件。
          </p>
          <p className="text-sm">
            原本とmanifestには写真内容・EXIF/GPS等の機密情報が含まれます。保存先の公開範囲を確認してください。原本は変換せず、1件ずつ照合・保存します。書き出しは同期・保全退避・ログアウトとは別です。
          </p>
          {available ? (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy || !!confirmation || !exportable.length}
              onClick={() => void exportAll()}
            >
              全原本とmanifestをフォルダに書き出す
            </button>
          ) : (
            <>
              <p>
                このブラウザはフォルダへの一括保存に対応していません。巨大ZIPや未確認の連続ダウンロードは行いません。manifestを保存し、下の観察別「この原本を書き出す」で個別保存してください。
              </p>
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={busy || !!confirmation}
                onClick={saveFallbackManifest}
              >
                個別書き出し用manifestを保存する
              </button>
            </>
          )}
          <p>
            接続：{online ? "オンライン（権限は送信時に再確認）" : "オフライン"}
            。Wi-Fi・充電を推奨します。本文未同期の観察は対象外です。本文同期後は一覧を読み直してください。
          </p>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy || !!confirmation}
            onClick={() =>
              setSelected(
                allTargets
                  .filter(({ record, media }) => canBulkSendUnsent(record, media))
                  .map((t) => t.media.link_operation_id),
              )
            }
          >
            未送信の原本だけを選択
          </button>
          <p className="text-sm">
            中断・結果不明の原本は個別に選ぶと同じ操作を再照合します。期限切れで原本の正式登録を確認できない場合は送信を保留します。未送信だけの選択では既存の結果不明操作を変更しません。
          </p>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy || !!confirmation}
            onClick={() => setSelected(eligible.map((t) => t.media.link_operation_id))}
          >
            同期可能な原本をすべて選択
          </button>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy || !!confirmation}
            onClick={() => setSelected([])}
          >
            選択を解除
          </button>
          <div
            className="max-h-96 space-y-2 overflow-y-auto"
            role="region"
            aria-label="同期対象の観察一覧"
            tabIndex={0}
          >
            {records.map((record, index) => (
              <fieldset
                key={record.draftId}
                disabled={busy || !!confirmation}
                className="rounded border p-2"
                data-testid="bulk-observation"
              >
                <legend>
                  観察{index + 1}：{record.name} ／ {record.observedAt.replace("T", " ")}
                </legend>
                <p>
                  本文：
                  {record.bodyState === "synced"
                    ? "本文同期済み"
                    : record.bodyState === "refused" || record.bodyState === "uncertain"
                      ? "要確認"
                      : "同期待ち"}{" "}
                  ／ 正式登録済み：{record.media.filter((m) => m.state === "finalized").length}件
                </p>
                {record.media.map((media) => (
                  <label
                    className="flex min-h-11 items-center gap-2 break-all"
                    key={media.link_operation_id}
                  >
                    <input
                      type="checkbox"
                      checked={
                        canBulkSend(record, media) && selected.includes(media.link_operation_id)
                      }
                      disabled={!canBulkSend(record, media)}
                      onChange={(e) =>
                        setSelected((ids) =>
                          e.target.checked
                            ? [...ids, media.link_operation_id]
                            : ids.filter((id) => id !== media.link_operation_id),
                        )
                      }
                    />
                    <span>
                      {media.original.mime_type.startsWith("video/") ? "▶ 動画" : "写真"}{" "}
                      {media.display_order + 1}. {media.original.original_filename || "原本"} ／{" "}
                      {(media.original.size_bytes / 1024 / 1024).toFixed(2)}MiB ／{" "}
                      {media.original_check === "failed"
                        ? "原本照合失敗・同期保留"
                        : mediaSyncLabel(media)}
                      {record.purgedOriginalIds?.includes(media.local_original_id) &&
                        " ／ 端末コピー整理済み"}
                    </span>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
          <p>
            選択：{targets.length}件 ／ 合計 {(bytes / 1024 / 1024).toFixed(2)}MiB
          </p>
          <button
            type="button"
            className={buttonClass}
            disabled={busy || !online || !targets.length || !!confirmation}
            onClick={() => {
              setResumeExpired(false);
              setConfirmation(targets);
            }}
          >
            選択した写真・動画を一括同期する
          </button>
          {confirmation ? (
            <section
              role="alertdialog"
              aria-label="複数観察のMedia同期確認"
              className="space-y-2 rounded border p-3"
            >
              {ownerPreviewEnabled() ? (
                <p>
                  選択した{confirmation.length}
                  件の写真の縮小画像・動画の代表静止画を本人だけに送信します。EXIF・GPSを除去します。目安は1枚300KB、合計上限は
                  {confirmation.length * 768}
                  KiBです。原本は端末に保持し、旧原本操作は照合のみ行います。
                </p>
              ) : (
                <>
                  <p>
                    {new Set(confirmation.map((t) => t.record.draftId)).size}観察の選択原本
                    {confirmation.length}件、合計
                    {(
                      confirmation.reduce((sum, t) => sum + t.media.original.size_bytes, 0) /
                      1024 /
                      1024
                    ).toFixed(2)}
                    MiBを順次送信します。結果不明で全体を止め、再開時は同じ操作を照合します。未選択原本は送りません。
                  </p>
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={resumeExpired}
                      onChange={(e) => setResumeExpired(e.target.checked)}
                    />
                    期限切れ・原本不在の場合、同じ原本を同じ保存先へ再アップロードする
                  </label>
                  <p className="text-sm">
                    本人・現在権限と原本を再確認し、最長15分の再開許可が得られた場合だけ再送します。照合不明なら停止します。
                  </p>
                </>
              )}
              <button
                type="button"
                className={buttonClass}
                disabled={busy || !online}
                onClick={() => void send()}
              >
                確認した対象の一括同期を開始
              </button>
              <button
                type="button"
                className={secondaryButtonClass}
                onClick={() => setConfirmation(null)}
              >
                中止
              </button>
            </section>
          ) : null}
        </>
      ) : null}
      {busy ? (
        <button
          type="button"
          className={secondaryButtonClass}
          onClick={() => controller.current?.abort()}
        >
          一括操作を停止する
        </button>
      ) : null}
      {progress ? <p role="status">{progress}</p> : null}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
