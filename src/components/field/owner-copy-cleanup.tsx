"use client";

import { useEffect, useRef, useState } from "react";
import type { ActiveNamespace } from "@/lib/queue/db";
import { secondaryButtonClass, inputClass } from "@/components/ui";
import { installationRuntime } from "@/lib/installation/runtime";
import {
  ObservationDiscardController,
  type DiscardBatchRow,
  type DiscardPreview,
} from "@/lib/local-drafts/observation-discard";
import { discardOwnerAllowed, readDiscardScope } from "@/lib/local-drafts/discard-scope";

/** Mounted with a complete-binding/runtime key by the existing diagnostics. */
export function OwnerCopyCleanup({
  owner,
  onDeleted,
}: {
  owner: ActiveNamespace;
  onDeleted: (draftIds: string[]) => void;
}) {
  const [candidates, setCandidates] = useState<
    Awaited<ReturnType<ObservationDiscardController["candidates"]>>
  >([]);
  const [allowed, setAllowed] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [scopeChoice, setScopeChoice] = useState("selected");
  const [rows, setRows] = useState<DiscardBatchRow[]>([]);
  const [oldClosed, setOldClosed] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [final, setFinal] = useState(false);
  const [loaded, setLoaded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const running = useRef(false);
  const alive = useRef(true);
  const controller = () => new ObservationDiscardController(owner, window.sessionStorage);
  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        const admitted = await discardOwnerAllowed(owner);
        const values = admitted
          ? await new ObservationDiscardController(owner, window.sessionStorage).candidates()
          : [];
        if (alive.current) {
          setAllowed(admitted);
          setCandidates(values);
        }
      } catch {
        if (alive.current) setMessage("対象範囲を確認できません。停止しました。");
      }
    })();
    return () => {
      alive.current = false;
    };
  }, [owner]);
  const run = async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    const token = installationRuntime.capture(owner);
    try {
      if (!token) throw new Error();
      await work();
    } catch {
      if (alive.current && token && installationRuntime.isCurrent(token))
        setMessage("安全に確認できないため停止しました。再読取してください。");
    } finally {
      running.current = false;
      if (alive.current) setBusy(false);
    }
  };
  if (!allowed) return null;
  const ready = rows.filter((r) => r.status === "ready" && r.preview);
  const mediaCount = ready.reduce((n, r) => n + r.preview!.media.length, 0);
  const frozen = rows.length > 0;
  const canConfirm =
    ready.length > 0 && oldClosed && reviewed && loaded.length === mediaCount && !busy;
  return (
    <section className="space-y-3 rounded border p-3" aria-label="この端末のコピーを削除">
      <h3 className="font-semibold">この端末のコピーを削除</h3>
      <p>
        テスト用と指定した記録の端末内本文・写真・動画を整理します。サーバーの観察・写真・動画、書き出し済みファイルは保持します。現在のサーバー状態は未確認です。
      </p>
      <p>
        混在する調査では記録を自分で選んでください。日時や名称から自動選択しません。範囲全体の指定はテスト専用の場合だけ使ってください。
      </p>
      <label className="block">
        テスト範囲
        <select
          className={inputClass}
          aria-label="テスト範囲"
          value={scopeChoice}
          disabled={busy || frozen}
          onChange={(e) => setScopeChoice(e.target.value)}
        >
          <option value="selected">画面で選んだ記録だけ（混在する調査）</option>
          {[...new Set(candidates.map((r) => r.surveyId).filter(Boolean))].map((id) => (
            <option key={id} value={`survey:${id}`}>
              調査全体：{id}
            </option>
          ))}
          {[...new Set(candidates.map((r) => r.sessionId).filter(Boolean))].map((id) => (
            <option key={id} value={`session:${id}`}>
              セッション全体：{id}
            </option>
          ))}
          <option value="environment">この端末・現在のアカウントの環境全体</option>
        </select>
      </label>
      {scopeChoice !== "selected" ? (
        <button
          className={secondaryButtonClass}
          type="button"
          disabled={busy || frozen}
          onClick={() =>
            void run(async () => {
              const scope = readDiscardScope(owner);
              if (scopeChoice === "environment") scope.environment = true;
              else if (scopeChoice.startsWith("survey:"))
                scope.surveys = [...new Set([...scope.surveys, scopeChoice.slice(7)])];
              else if (scopeChoice.startsWith("session:"))
                scope.sessions = [...new Set([...scope.sessions, scopeChoice.slice(8)])];
              await controller().designate(scope);
              const values = await controller().candidates();
              if (alive.current) {
                setCandidates(values);
                setSelected([]);
                setMessage("範囲をテスト専用として保存しました。削除する記録を選択してください。");
              }
            })
          }
        >
          この範囲をテスト専用として指定
        </button>
      ) : null}
      <button
        className={secondaryButtonClass}
        type="button"
        disabled={busy || frozen || !candidates.some((r) => r.designated)}
        onClick={() => setSelected(candidates.filter((r) => r.designated).map((r) => r.draftId))}
      >
        指定済みテスト範囲の全件を選択
      </button>
      <div className="space-y-2" role="group" aria-label="テスト記録の選択">
        {candidates.map((r) => (
          <label key={r.draftId} className="block rounded border p-2">
            <input
              type="checkbox"
              disabled={busy || frozen}
              checked={selected.includes(r.draftId)}
              onChange={(e) => {
                const checked = e.target.checked;
                setSelected((prev) =>
                  checked ? [...prev, r.draftId] : prev.filter((id) => id !== r.draftId),
                );
              }}
            />{" "}
            {r.name} ／ {r.observedAt} ／{" "}
            {r.designated ? "テスト対象指定済み" : "個別選択でテスト対象に指定"}
          </label>
        ))}
      </div>
      {!frozen ? (
        <button
          className={secondaryButtonClass}
          type="button"
          disabled={busy || !selected.length}
          onClick={() =>
            void run(async () => {
              const scope = readDiscardScope(owner);
              const targets = candidates
                .filter((r) => selected.includes(r.draftId))
                .map(({ draftId, observationId }) => ({ draftId, observationId }));
              await controller().designate({
                ...scope,
                records: [
                  ...scope.records.filter((r) => !targets.some((t) => t.draftId === r.draftId)),
                  ...targets,
                ],
              });
              const values = await controller().previewBatch(targets);
              if (alive.current) {
                setRows(values);
                setLoaded([]);
                setOldClosed(false);
                setReviewed(false);
                setFinal(false);
              }
            })
          }
        >
          選択した{selected.length}件をテスト対象として削除を確認
        </button>
      ) : null}
      {frozen ? (
        <>
          <p>
            選択 {rows.length}件 ／ 削除候補 {ready.length}件 ／ 候補の写真・動画 {mediaCount}件
          </p>
          <p role="status">
            削除済み {rows.filter((r) => r.status === "deleted").length}件 ／ 停止{" "}
            {rows.filter((r) => r.status === "stopped").length}件 ／ 結果未確認{" "}
            {rows.filter((r) => r.status === "unknown").length}件
          </p>
          {rows.map((r) => (
            <article
              key={r.draftId}
              className="space-y-2 rounded border p-2"
              data-testid="discard-result"
            >
              <h4>
                削除プレビュー：
                {r.preview?.name ??
                  candidates.find((c) => c.draftId === r.draftId)?.name ??
                  "選択した記録"}
              </h4>
              <p>
                {r.preview?.observedAt} ／{" "}
                {r.status === "ready"
                  ? "確認待ち"
                  : r.status === "deleted"
                    ? "削除済み"
                    : r.status === "unknown"
                      ? "結果未確認・同じ操作を照合してください"
                      : "停止・この記録は削除未確定"}
              </p>
              {r.status === "ready" && r.preview ? (
                <>
                  <p className="whitespace-pre-wrap">{r.preview.notes}</p>
                  <p>
                    端末状態：{r.preview.state} ／ 本文同期：{r.preview.bodyState}
                  </p>
                  {r.preview.media.map((media) => (
                    <DiscardMedia
                      key={`${r.preview!.operationId}:${media.id}`}
                      media={media}
                      ready={(ok) => {
                        setLoaded((prev) =>
                          ok
                            ? [...new Set([...prev, media.id])]
                            : prev.filter((id) => id !== media.id),
                        );
                        if (!ok) {
                          setFinal(false);
                          setRows((prev) =>
                            prev.map((v) =>
                              v.draftId === r.draftId ? { ...v, status: "stopped" } : v,
                            ),
                          );
                          setLoaded((prev) =>
                            prev.filter((id) => !r.preview!.media.some((m) => m.id === id)),
                          );
                          setMessage(
                            "原本を表示できません。この記録だけ停止しました。内容を再確認してください。",
                          );
                        }
                      }}
                    />
                  ))}
                </>
              ) : null}
              {r.preview && r.status !== "ready" && r.status !== "deleted" ? (
                <button
                  className={secondaryButtonClass}
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const phase = await controller().reconcile(r.draftId, r.preview!.operationId);
                      if (alive.current) {
                        if (phase === "committed") onDeleted([r.draftId]);
                        setRows((prev) =>
                          prev.map((v) =>
                            v.draftId === r.draftId
                              ? { ...v, status: phase === "committed" ? "deleted" : "stopped" }
                              : v,
                          ),
                        );
                        setMessage(
                          phase === "committed"
                            ? "同じ削除操作の確定を読取照合しました。"
                            : phase === "prepared"
                              ? "同じ操作が準備済みです。対象を再読取し、再プレビューと明示確認で継続できます。"
                              : "この操作の準備記録はありません。対象を再読取してください。",
                        );
                      }
                    })
                  }
                >
                  同じ削除操作の状態を照合
                </button>
              ) : null}
            </article>
          ))}
          {ready.length ? (
            <>
              <p>
                端末内本文と専有原本を不可逆に削除します。唯一の写真・動画なら復元できません。OS写真アプリ・別ブラウザ・バックアップは対象外です。原本0件は他領域の不存在を意味しません。
              </p>
              <p>
                ID・原本SHA／size／MIME・選択／確定採用・削除意思と日時の最小来歴は端末に保持します。氏名・本文・GPS・EXIF・ファイル名・生バイトを削除履歴へ残しません。
              </p>
              <label className="block">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={oldClosed}
                  onChange={(e) => {
                    setOldClosed(e.target.checked);
                    setFinal(false);
                  }}
                />{" "}
                他のブラウザタブ・旧PWA画面を終了し、更新済みのこの画面と本人・対象を確認しました。旧処理の全面遮断は保証されないと理解しました。
              </label>
              <label className="block">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={reviewed}
                  onChange={(e) => {
                    setReviewed(e.target.checked);
                    setFinal(false);
                  }}
                />{" "}
                選択した対象と件数・原本を確認し、復元できない喪失を理解しました。
              </label>
              {!final ? (
                <button type="button" disabled={!canConfirm} onClick={() => setFinal(true)}>
                  内容を確認して最終確認へ
                </button>
              ) : (
                <div role="group" aria-label="不可逆削除の最終確認">
                  <p>候補{ready.length}件の端末内コピーを削除します。停止した記録は残します。</p>
                  <button
                    className={secondaryButtonClass}
                    type="button"
                    disabled={!canConfirm}
                    onClick={() =>
                      void run(async () => {
                        const result = await controller().discardBatch(rows, {
                          closedOldScreensAndUpdated: true,
                          reviewedTargetAndLoss: true,
                          irreversibleDelete: true,
                        });
                        // Publish the result before any further read can fail. Release Blob URLs.
                        if (alive.current) {
                          onDeleted(
                            result.filter((r) => r.status === "deleted").map((r) => r.draftId),
                          );
                          setRows(
                            result.map((r) => ({
                              ...r,
                              preview: r.preview ? { ...r.preview, media: [] } : undefined,
                            })),
                          );
                          setFinal(false);
                        }
                        const values = await controller().candidates();
                        if (alive.current) {
                          setCandidates(values);
                          setMessage(
                            "各記録の結果を確認してください。再読み込み後の非復活と他の記録も確認してください。最小来歴は保持します。",
                          );
                        }
                      })
                    }
                  >
                    選択した端末内コピーの削除を確定
                  </button>
                </div>
              )}
            </>
          ) : null}
          <button
            className={secondaryButtonClass}
            type="button"
            disabled={busy || rows.some((r) => r.status === "unknown")}
            onClick={() =>
              void run(async () => {
                const values = await controller().candidates();
                if (alive.current) {
                  setCandidates(values);
                  setRows([]);
                  setSelected([]);
                  setFinal(false);
                  setLoaded([]);
                }
              })
            }
          >
            対象を再読取・選び直す
          </button>
        </>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}

function DiscardMedia({
  media,
  ready,
}: {
  media: DiscardPreview["media"][number];
  ready: (ok: boolean) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const value = URL.createObjectURL(media.blob);
    const element = host.current?.querySelector("img, video") as
      HTMLImageElement | HTMLVideoElement | null;
    if (element) element.src = value;
    return () => URL.revokeObjectURL(value);
  }, [media.blob]);
  return (
    <div ref={host}>
      <p>
        {media.mime} ／ {media.size} bytes ／ SHA・size・MIME照合済み、送信履歴は整合検査済み
      </p>
      {media.mime.startsWith("video/") ? (
        <video
          controls
          preload="metadata"
          onLoadedMetadata={() => ready(true)}
          onError={() => {
            setFailed(true);
            ready(false);
          }}
        />
      ) : (
        // Native Blob URL: no optimizer, upload, conversion or remote request.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          alt="削除対象の端末原本"
          className="max-h-64"
          onLoad={() => ready(true)}
          onError={() => {
            setFailed(true);
            ready(false);
          }}
        />
      )}
      {failed ? <p role="alert">原本を表示できません。削除を停止してください。</p> : null}
    </div>
  );
}
