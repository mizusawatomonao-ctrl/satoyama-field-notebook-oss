"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ownerPreviewEnabled } from "@/lib/media/owner-preview/contract";
import { installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  getCapturedSync,
  changeCapturedSync,
  originalProof,
} from "@/lib/local-drafts/split-sync-store";
import { SplitSync, mediaSyncLabel } from "@/lib/local-drafts/split-sync";
import type { CapturedSync, CapturedMediaSync } from "@/lib/local-drafts/split-sync-types";
import { getLocalOriginal } from "@/lib/original-vault/vault";
import { checkExternalBytes } from "@/lib/media/original-custody/browser";
import { custodyHistoryIdentity, readCustodyHistory } from "@/lib/media/original-custody/history";
import { getPhotoState, journalPhotoExport } from "@/lib/local-drafts/store";
import type { DraftOriginalLink } from "@/lib/local-drafts/types";
import { buttonClass, secondaryButtonClass } from "@/components/ui";
import { VaultMediaPreview } from "./vault-media-preview";
const subscribeConnection = (notify: () => void) => {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
  };
};

export function SplitSyncPanel({
  owner,
  draftId,
  links,
}: {
  owner: ActiveNamespace;
  draftId: string;
  links: DraftOriginalLink[];
}) {
  const [sync, setSync] = useState<CapturedSync | null>(null);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const online = useSyncExternalStore(
    subscribeConnection,
    () => navigator.onLine,
    () => true,
  );
  const [confirm, setConfirm] = useState(false);
  const [resumeExpired, setResumeExpired] = useState(false);
  const [selected, setSelected] = useState<string[]>(
    ownerPreviewEnabled()
      ? []
      : links.filter((l) => l.detached_at === null).map((l) => l.link_operation_id),
  );
  const [error, setError] = useState("");
  const [matched, setMatched] = useState<string[]>([]);
  const [readbackIssues, setReadbackIssues] = useState<string[]>([]);
  const [copies, setCopies] = useState<Record<string, boolean>>({});
  const [copyAttempts, setCopyAttempts] = useState<Record<string, string>>({});
  const service = useRef<SplitSync | null>(null);
  const exportUrl = useRef<string | null>(null);
  const lock = useRef(false);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const retryBody = useRef<() => Promise<void>>(async () => {});
  // Committed links are immutable. Recovery refreshes replace their array, not
  // their contents; that must not cancel a preceding observation's dispatch.
  const linkSnapshot = JSON.stringify(links);
  const dispatchGeneration = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => installationRuntime.capture(owner)?.generation ?? -1,
    () => -1,
  );
  useEffect(() => {
    const token = installationRuntime.capture(owner);
    if (!token) return;
    let live = true;
    const committedLinks: DraftOriginalLink[] = JSON.parse(linkSnapshot);
    const engine = new SplitSync(owner);
    service.current = engine;
    const read = async () => {
      const result = await getCapturedSync(owner, token, draftId);
      const localSync = result.sync ?? (await changeCapturedSync(owner, token, draftId, () => {}));
      const external: Record<string, boolean> = {};
      const pending: Record<string, string> = {};
      for (const link of committedLinks.filter((l) => l.detached_at === null)) {
        const state = await getPhotoState(owner, link.local_original_id);
        external[link.link_operation_id] = state.export_attempts.some(
          (a) => a.user_confirmed_at !== null,
        );
        const attempt = state.export_attempts.find(
          (a) => a.handoff === "requested" && a.user_confirmed_at === null,
        );
        if (attempt) pending[link.link_operation_id] = attempt.operation_id;
      }
      if (live && installationRuntime.isCurrent(token)) {
        const history = readCustodyHistory(owner, "vault");
        const checks = localSync.media.map(({ link_operation_id, original }) => ({
          link: link_operation_id,
          evidence: history.get(
            custodyHistoryIdentity(
              original.local_id,
              original.checksum_sha256,
              original.size_bytes,
            ),
          ),
        }));
        setMatched(checks.filter(({ evidence }) => !!evidence?.matchedAt).map(({ link }) => link));
        setReadbackIssues(
          checks
            .filter(({ evidence }) => evidence && evidence.outcome !== "match")
            .map(({ link }) => link),
        );
        setSync(localSync);
        setCopies(external);
        setCopyAttempts(pending);
      }
      return localSync;
    };
    const load = async () => {
      try {
        return await read();
      } catch (failure) {
        if (live && installationRuntime.isCurrent(token)) {
          setSync(null);
          setConfirm(false);
          setError(
            "端末の保存状況を確認できません。原本の再確認・書出しを試してください。同期を保留します。",
          );
        }
        throw failure;
      }
    };
    refresh.current = async () => {
      await load();
    };
    const tick = async (force = false) => {
      if (lock.current) return;
      lock.current = true;
      if (live) setBusy(true);
      try {
        const current = await load();
        if (
          navigator.onLine &&
          current?.body_state !== "synced" &&
          (force || current?.body_state !== "refused")
        ) {
          await engine.syncBody(draftId);
          await load();
        }
      } catch {
        if (live && installationRuntime.isCurrent(token))
          setError(
            "同期・保存状況は要確認です。保存済みの記録を削除せず、原本の再確認・書出しを試してください。",
          );
        try {
          await load();
        } catch {
          /* The read already removed stale success labels. */
        }
      } finally {
        lock.current = false;
        if (live) setBusy(false);
      }
    };
    retryBody.current = () => tick(true);
    const connected = () => {
      void tick(true);
    };
    void tick(true);
    const timer = setInterval(() => void tick(), 30_000);
    window.addEventListener("online", connected);
    window.addEventListener("offline", connected);
    return () => {
      live = false;
      engine.dispose();
      if (exportUrl.current) URL.revokeObjectURL(exportUrl.current);
      exportUrl.current = null;
      service.current = null;
      clearInterval(timer);
      window.removeEventListener("online", connected);
      window.removeEventListener("offline", connected);
    };
  }, [owner, draftId, linkSnapshot, dispatchGeneration]);
  const candidates =
    sync?.media.filter((m) => !["finalized", "preview_finalized", "deleted"].includes(m.state)) ??
    [];
  const targets = candidates.filter((m) => selected.includes(m.link_operation_id));
  const size = targets.reduce((sum, m) => sum + m.original.size_bytes, 0);
  const exportOriginal = async (media: CapturedMediaSync) => {
    if (lock.current) return;
    const token = installationRuntime.capture(owner);
    if (!token) return;
    lock.current = true;
    setBusy(true);
    try {
      const operation = crypto.randomUUID();
      await journalPhotoExport(owner, media.local_original_id, operation, "prepare");
      const saved = await getLocalOriginal(owner, media.local_original_id);
      if (
        !saved ||
        JSON.stringify(originalProof(saved.original)) !== JSON.stringify(media.original) ||
        (await checkExternalBytes(
          saved.blob,
          media.original.size_bytes,
          media.original.checksum_sha256,
          () => {
            if (!installationRuntime.isCurrent(token)) throw new Error();
          },
        )) !== "match" ||
        !installationRuntime.isCurrent(token)
      )
        throw new Error();
      if (exportUrl.current) URL.revokeObjectURL(exportUrl.current);
      const url = URL.createObjectURL(saved.blob);
      exportUrl.current = url;
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = media.original.original_filename || "original";
      anchor.click();
      await journalPhotoExport(owner, media.local_original_id, operation, "requested");
      if (installationRuntime.isCurrent(token))
        setError(
          "書出しを要求しました。保存先で原本を開き、保存を確認してください。端末外への保存完了は未確認です。",
        );
      await refresh.current();
    } catch {
      if (installationRuntime.isCurrent(token)) {
        setSync(null);
        setError(
          "原本の照合・書出しを確認できません。同期を保留し、保存状況を再確認してください。",
        );
      }
    } finally {
      lock.current = false;
      if (installationRuntime.isCurrent(token)) setBusy(false);
    }
  };
  const send = async () => {
    if (lock.current || !service.current || !targets.length) return;
    lock.current = true;
    setBusy(true);
    setSending(true);
    setError("");
    setConfirm(false);
    const token = installationRuntime.capture(owner);
    try {
      await service.current.sendMedia(
        draftId,
        targets.map((m) => m.link_operation_id),
        resumeExpired,
      );
    } catch {
      if (token && installationRuntime.isCurrent(token))
        setError("送信失敗・結果不明です。同じ操作と原本の保管状況を再確認してください。");
    } finally {
      try {
        await refresh.current();
      } catch {}
      lock.current = false;
      if (token && installationRuntime.isCurrent(token)) {
        setBusy(false);
        setSending(false);
        setResumeExpired(false);
      }
    }
  };
  const body =
    sync?.body_state === "synced"
      ? "本文同期済み"
      : busy
        ? "同期中"
        : sync?.body_state === "refused" || sync?.body_state === "uncertain"
          ? "要確認"
          : "同期待ち";
  const unverified =
    sync?.media.filter(
      (media) => media.state !== "deleted" && !matched.includes(media.link_operation_id),
    ).length ?? 0;
  const hold = sync?.media.some(
    (media) =>
      media.original_check === "failed" ||
      media.state === "refused" ||
      media.state.endsWith("uncertain"),
  );
  const important =
    !sync ||
    sync.body_state !== "synced" ||
    candidates.length > 0 ||
    unverified > 0 ||
    readbackIssues.length > 0 ||
    hold ||
    !!error;
  return (
    <section className="my-3 space-y-2 border-t pt-3" data-testid="split-sync-panel">
      <p role="status">観察：端末保存済み ／ 本文：{body}</p>
      {sync?.body_state === "refused" ? (
        <p>
          サーバー登録済みの内容と一致しないため同期を保留しました。端末の記録は変更していません。
        </p>
      ) : null}
      {sync?.body_state === "uncertain" ? (
        <p>
          サーバーの受領結果は未確認です。本人認証・投稿権限・Sessionの受付状態を再確認し、同じ観察IDで再照合します。
        </p>
      ) : null}
      {unverified > 0 && <p>外部保全未確認 {unverified}件。原本の書き出しを利用できます。</p>}
      {readbackIssues.length > 0 && (
        <p role="alert">
          前回の外部ファイル照合で不一致・読取失敗があった原本 {readbackIssues.length}
          件。保存先の実ファイルを再確認してください。
        </p>
      )}
      {hold && (
        <p role="alert">原本または同期結果を確認してください。詳細に救済書き出しがあります。</p>
      )}
      {error ? <p role="alert">{error}</p> : null}
      <details open={important} className="space-y-2">
        <summary className="cursor-pointer">
          原本の保全・同期
          {!important && matched.length > 0 ? " ／ 過去の外部SHA照合あり・保存先は要再確認" : ""}
        </summary>
        <p className="text-sm">
          接続：{online ? "オンライン（権限は別途確認）" : "オフライン"}。Wi-Fiと充電を推奨します。
        </p>
        <ul className="space-y-2">
          {sync?.media.map((m) => (
            <li key={m.link_operation_id} className="rounded border p-2">
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  checked={m.state !== "finalized" && selected.includes(m.link_operation_id)}
                  disabled={busy || !candidates.includes(m)}
                  onChange={(e) =>
                    setSelected((ids) =>
                      e.target.checked
                        ? [...ids, m.link_operation_id]
                        : ids.filter((id) => id !== m.link_operation_id),
                    )
                  }
                />
                <VaultMediaPreview
                  owner={owner}
                  original={m.original}
                  enabled={m.original_check !== "failed"}
                />
                <span className="break-all">
                  {m.display_order + 1}. {m.original.original_filename || "原本"}（
                  {(m.original.size_bytes / 1024 / 1024).toFixed(2)}MiB）
                </span>
              </label>
              <p>
                原本：
                {m.original_check === "failed"
                  ? "保管状況は要確認（同期保留）"
                  : "アプリ内に保管済み"}{" "}
                ／ 写真・動画：
                {sending && targets.some((t) => t.link_operation_id === m.link_operation_id)
                  ? "送信準備・送信中"
                  : mediaSyncLabel(m)}
              </p>
              {m.consented_at !== null ? (
                <p className="text-xs">本人が送信を開始した記録あり</p>
              ) : null}
              <p>
                端末外原本：
                {matched.includes(m.link_operation_id)
                  ? "過去に外部SHA照合済み・現在の保存先は要再確認"
                  : copies[m.link_operation_id]
                    ? "本人が保存を確認済み（実ファイル照合未確認）"
                    : "端末外保存未確認"}
              </p>
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={busy}
                onClick={() => void exportOriginal(m)}
              >
                この原本を書き出す
              </button>
              {!copies[m.link_operation_id] && copyAttempts[m.link_operation_id] ? (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={busy}
                  onClick={async () => {
                    try {
                      await journalPhotoExport(
                        owner,
                        m.local_original_id,
                        copyAttempts[m.link_operation_id],
                        "user_confirmed",
                      );
                      await refresh.current();
                    } catch {
                      setError("保存確認を記録できませんでした。再確認してください。");
                    }
                  }}
                >
                  書出し先で原本の保存を確認した
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        <p>
          正式登録済み：{sync?.media.filter((m) => m.state === "finalized").length ?? 0}件 ／
          正式登録未確認：
          {candidates.length}件。 選択：{targets.length}件 ／ 合計 {(size / 1024 / 1024).toFixed(2)}
          MiB
        </p>
        {sync?.observation_server_id ? (
          <Link
            href={`/observations/${sync.observation_server_id}/edit`}
            prefetch={false}
            className={secondaryButtonClass}
          >
            サーバーの観察・写真・動画を見る
          </Link>
        ) : null}
        {candidates.length ? (
          <button
            type="button"
            className={buttonClass}
            disabled={busy || !online || sync?.body_state !== "synced" || !targets.length}
            onClick={() => {
              setResumeExpired(false);
              setConfirm(true);
            }}
          >
            写真・動画を同期する
          </button>
        ) : null}
        {confirm ? (
          <section
            role="alertdialog"
            aria-label="写真・動画の同期確認"
            className="rounded border p-3"
          >
            {ownerPreviewEnabled() ? (
              <p>
                選択した{targets.length}
                件を確認します。写真は縮小画像、動画は代表静止画を本人だけに送信します。EXIF・GPSを除去し、目安は1枚300KB、合計上限は
                {targets.length * 768}KiBです。原本は端末に保持します。旧原本操作は照合のみです。
              </p>
            ) : (
              <>
                <p>
                  この観察の選択した{targets.length}件、合計{(size / 1024 / 1024).toFixed(2)}
                  MiBをサーバーに送信します。中断した原本は同じ操作を再照合し、サーバーで未受領と確認された場合に再送します。Wi-Fi・充電は推奨です。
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
              {ownerPreviewEnabled() ? "選択したプレビューを同期" : "選択した原本の同期を開始"}
            </button>
            <button
              type="button"
              className={secondaryButtonClass}
              onClick={() => setConfirm(false)}
            >
              中止
            </button>
          </section>
        ) : null}
        {sync?.body_state !== "synced" ? (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy || !online}
            onClick={() => void retryBody.current()}
          >
            本文の同期を再確認
          </button>
        ) : null}
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={busy}
          onClick={() => void refresh.current().catch(() => setError("保存状況を確認できません。"))}
        >
          同期・端末外保存の状況を読み直す
        </button>
      </details>
    </section>
  );
}
