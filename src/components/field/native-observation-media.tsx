"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import { ALLOWED_MIME_TYPES, IMAGE_MIME_TYPES, VIDEO_MIME_TYPES } from "@/lib/media/validate";
import { getObservationMediaCreatorSafe } from "@/lib/media/creator-safe-media-query";
import { syncedDerivativeCache } from "@/lib/media/synced-derivative-cache";
import type { CreatorSafeMediaEntry } from "@/lib/media/creator-safe-media-contract";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import {
  NativeMediaOperation,
  type MediaPhase,
  type OperationState,
} from "@/lib/media/native-v2/operation";
import { NativeMediaThumbnail } from "./native-media-summary";
import { formatInstant } from "@/lib/time/zoned";
import { finalizedDisplayCache } from "@/lib/media/finalized-display-cache";
import { authorizedLocalDisplay } from "@/lib/media/authorized-local-display";

import { OriginalFilePicker } from "./original-file-picker";
import { PhotoDeletePanel } from "./photo-delete-panel";
import { OwnerObservationGallery } from "./owner-observation-gallery";
import { ownerPreviewEnabled } from "@/lib/media/owner-preview/contract";
import { OwnerPreviewAttachment } from "./owner-preview-attachment";
import { OwnerPreviews } from "./owner-previews";

const labels: Record<MediaPhase, string> = {
  selected: "選択済み",
  validating: "検証中",
  reserving: "予約中",
  uploading: "アップロード中",
  reconciling: "サーバー照合中",
  finalized: "正式保存済み",
  deleted: "この写真のサーバー同期は終了しています",
  uncertain: "結果不明・再照合可能",
  unavailable: "拒否・利用不可",
};
const button = "min-h-11 rounded-md border border-current/30 px-4 py-3 disabled:opacity-50";
type Props = {
  observationId: string;
  timeZone: string;
  uploadEnabled: boolean;
  deliveryEnabled: boolean;
  showThumbnails?: boolean;
  photoDeleteEnabled?: boolean;
  retiredAttachmentDeleteEnabled?: boolean;
  previewDisposalSurvey?: string;
  generateThumbnail?: boolean;
  ownerMedia?: { account: string; survey: string };
};

export function NativeObservationMedia(props: Props) {
  const { namespace, loading, error } = useActiveNamespace();
  // The provider deliberately publishes null during every revalidation. Keep
  // the old keyed component mounted but inaccessible so a same-binding refresh
  // cannot discard its File. A newly verified different binding changes the key
  // and disposes the old component; retained context never authorizes access.
  const [retained, setRetained] = useState(namespace);
  if (namespace && (!retained || !sameBinding(namespace, retained))) setRetained(namespace);
  const bound = namespace ?? retained;
  const generation = useSyncExternalStore(
    (listener) => installationRuntime.subscribe(listener),
    () => (namespace ? (installationRuntime.capture(namespace)?.generation ?? -1) : -1),
    () => -1,
  );
  if (!bound || bound.auth_kind !== "permanent") return <p>本人認証を確認できません。</p>;
  return (
    <BoundMedia
      key={`${bindingKey(bound)}:${props.observationId}`}
      {...props}
      namespace={bound}
      active={!!namespace && !loading && !error && generation !== -1}
    />
  );
}

function BoundMedia({
  observationId,
  timeZone,
  uploadEnabled,
  deliveryEnabled,
  showThumbnails = false,
  photoDeleteEnabled = false,
  generateThumbnail = false,
  retiredAttachmentDeleteEnabled = false,
  previewDisposalSurvey,
  namespace: initialNamespace,
  active,
  ownerMedia,
}: Props & {
  namespace: ActiveNamespace;
  active: boolean;
}) {
  // The keyed parent remounts on every full-binding change. Same-binding
  // provider refreshes must retain the File and the pending operation.
  const [namespace] = useState(initialNamespace);
  const router = useRouter();
  const [state, setState] = useState<OperationState>({ phase: "selected" });
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [retiredRevision, setRetiredRevision] = useState(0);
  const retiredOriginals = useRef<{ file: File; url: string }[]>([]);
  const [retiredDownloads, setRetiredDownloads] = useState<{ file: File; url: string }[]>([]);
  useEffect(
    () => () => {
      for (const item of retiredOriginals.current) URL.revokeObjectURL(item.url);
    },
    [],
  );
  const [media, setMedia] = useState<CreatorSafeMediaEntry[] | null | undefined>();
  const [view, setView] = useState<{
    id: string;
    url: string;
    local?: boolean;
    cacheRevision?: number;
  } | null>(null);
  const cacheRevision = useSyncExternalStore(
    finalizedDisplayCache.subscribe,
    finalizedDisplayCache.snapshot,
    () => 0,
  );
  const [viewMessage, setViewMessage] = useState("");
  const operation = useRef<NativeMediaOperation | null>(null);
  const controller = useRef<AbortController | null>(null);
  const actionLock = useRef(false);
  const reading = useRef(false);
  const [readingFile, setReadingFile] = useState(false);
  const intakeToken = installationRuntime.capture(namespace);
  const pickerActivity = (active: boolean) => {
    reading.current = active;
    setReadingFile(active);
  };
  const receive = async ([file]: File[]) => {
    if (!intakeToken || !installationRuntime.isCurrent(intakeToken))
      throw new Error("本人認証の確認後に、原本を選び直してください。");
    if (file) await act(file);
  };
  const viewUrl = useRef<string | null>(null);
  useEffect(() => {
    if (!showThumbnails && view?.local) finalizedDisplayCache.releaseUrl(view.url);
  }, [showThumbnails, view]);
  const clearView = () => {
    if (viewUrl.current) finalizedDisplayCache.releaseUrl(viewUrl.current);
    viewUrl.current = null;
    setView(null);
  };

  useEffect(() => {
    const key = `satoyama.native-media.v1:${bindingKey(namespace)}:${observationId}`;
    const op = new NativeMediaOperation(observationId, setState, {
      read: () => sessionStorage.getItem(key),
      write: (value) =>
        value === null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, value),
    });
    operation.current = op;
    let live = true;
    queueMicrotask(() => {
      if (live) setState(op.state);
    });
    const unsubscribe = installationRuntime.subscribe(() => {
      if (!installationRuntime.isActiveBinding(namespace)) {
        controller.current?.abort();
        clearView();
        setMedia(undefined);
        setViewMessage("");
        op.suspend();
      }
    });
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (
        op.file ||
        retiredOriginals.current.length ||
        (op.intent && op.state.phase !== "finalized")
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      live = false;
      unsubscribe();
      window.removeEventListener("beforeunload", beforeUnload);
      controller.current?.abort();
      op.dispose();
      if (viewUrl.current) finalizedDisplayCache.releaseUrl(viewUrl.current);
    };
  }, [namespace, observationId, retiredRevision]);

  useEffect(() => {
    if (!active || (ownerMedia && deliveryEnabled) || (!uploadEnabled && !deliveryEnabled)) return;
    const abort = new AbortController();
    let live = true;
    void withNativeMediaContext(namespace, abort.signal, async (context) => {
      await context.headers();
      const list = await getObservationMediaCreatorSafe(
        context.client,
        observationId,
        context.signal,
      );
      if (list)
        await syncedDerivativeCache.reconcileObservation(
          namespace,
          observationId,
          list.map((entry) => entry.media_asset_id),
        );
      context.assertCurrent();
      if (live) setMedia(list);
    }).catch(() => {
      if (live && installationRuntime.isActiveBinding(namespace)) setMedia(null);
    });
    return () => {
      live = false;
      abort.abort();
    };
  }, [active, namespace, observationId, revision, uploadEnabled, deliveryEnabled, ownerMedia]);

  async function act(file?: File, retireDeleted = false) {
    const op = operation.current;
    if (!file && reading.current) return;
    if (!active || !uploadEnabled || actionLock.current || !op || op.busy) return;
    if (ownerPreviewEnabled() && (!op.intent || file || retireDeleted)) return;
    actionLock.current = true;
    setBusy(true);
    controller.current = new AbortController();
    try {
      await withNativeMediaContext(namespace, controller.current.signal, async (context) => {
        if (retireDeleted) {
          const original = op.file;
          await op.retireDeleted(() => context.assertCurrent());
          if (original) {
            retiredOriginals.current.push({ file: original, url: URL.createObjectURL(original) });
            setRetiredDownloads([...retiredOriginals.current]);
          }
          setRetiredRevision((value) => value + 1);
          setRevision((value) => value + 1);
          return;
        }
        if (file) await op.select(file, () => context.assertCurrent());
        else {
          const source = op.file;
          await op.run({
            assertCurrent: () => context.assertCurrent(),
            call: (input) => context.call(input),
            storage: context.storage,
          });
          if (source && op.state.phase === "finalized" && op.state.receipt && op.intent)
            void finalizedDisplayCache.generateFinalized(
              context.token,
              observationId,
              source,
              op.state.receipt,
              op.intent,
            );
        }
        context.assertCurrent();
        if (op.state.phase === "finalized") {
          setRevision((value) => value + 1);
          router.refresh();
        }
      });
    } catch {
      if (installationRuntime.isActiveBinding(namespace))
        setState({
          phase: "unavailable",
          message: "現在の本人認証を確認できません。原本を保管してください。",
        });
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  async function display(entry: CreatorSafeMediaEntry, local = false) {
    if (!active || !deliveryEnabled || actionLock.current || (local && !showThumbnails)) return;
    actionLock.current = true;
    setBusy(true);
    clearView();
    setViewMessage("原本を取得中…");
    controller.current = new AbortController();
    try {
      await withNativeMediaContext(namespace, controller.current.signal, async (context) => {
        const headers = await context.headers();
        if (local) {
          const url = await authorizedLocalDisplay(
            context,
            observationId,
            entry.media_asset_id,
            "preview",
          );
          context.assertCurrent();
          if (!url) throw new Error();
          viewUrl.current = url;
          setView({
            id: entry.media_asset_id,
            url,
            local: true,
            cacheRevision: finalizedDisplayCache.snapshot(),
          });
          setViewMessage(
            "この画面で生成した一時プレビューです。原本は「写真を表示」でM4から取得できます。",
          );
          return;
        }
        const response = await fetch(`/api/media/${entry.media_asset_id}/delivery?class=original`, {
          headers,
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(245_000)]),
        });
        context.assertCurrent();
        if (response.status !== 200) throw new Error();
        const blob = await response.blob();
        context.assertCurrent();
        if (!blob.size || !blob.type.startsWith(`${entry.media_type}/`)) throw new Error();
        const url = URL.createObjectURL(blob);
        viewUrl.current = url;
        setView({ id: entry.media_asset_id, url });
        setViewMessage("");
      });
    } catch {
      if (installationRuntime.isActiveBinding(namespace))
        setViewMessage("原本を表示できません。現在の閲覧資格・配信の利用可否をご確認ください。");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }

  if (!active) return <p role="status">本人認証の確認・切替中は操作できません。</p>;
  const token = installationRuntime.capture(namespace);
  const visibleView =
    view && (!view.local || (showThumbnails && view.cacheRevision === cacheRevision)) ? view : null;
  return (
    <section className="space-y-4" data-testid="native-observation-media">
      {ownerPreviewEnabled() && (
        <OwnerPreviews
          observation={observationId}
          images={showThumbnails}
          revision={revision}
          disposal={
            previewDisposalSurvey ? { surveyId: previewDisposalSurvey, timeZone } : undefined
          }
        />
      )}
      {ownerMedia && deliveryEnabled ? (
        <OwnerObservationGallery
          key={`${revision}:${token?.generation}`}
          {...ownerMedia}
          {...{
            namespace,
            observationId,
            timeZone,
            showThumbnails,
            generateThumbnail,
            photoDeleteEnabled,
            retiredAttachmentDeleteEnabled,
          }}
        />
      ) : (
        <>
          <div className="space-y-3">
            <h3>本人が登録した写真・動画</h3>
            {!deliveryEnabled ? (
              <p>原本の閲覧・再生は現在利用できません。正式保存の結果とは別の状態です。</p>
            ) : null}
            {media === undefined ? (
              <p>一覧を確認中…</p>
            ) : media === null ? (
              <p>一覧を取得できません。空の一覧とは判定できません。</p>
            ) : media.length === 0 ? (
              <p>表示できる本人のメディアはありません。</p>
            ) : (
              <ul className="grid grid-cols-2 gap-3">
                {media.map((entry) => (
                  <li
                    key={entry.media_asset_id}
                    className={`space-y-2 break-all ${visibleView?.id === entry.media_asset_id ? "col-span-2" : ""}`}
                  >
                    <p>{entry.media_type === "video" ? "動画" : "写真"}</p>
                    {deliveryEnabled ? (
                      <button
                        type="button"
                        aria-label={entry.media_type === "video" ? "動画を読み込む" : "写真を表示"}
                        className={button}
                        disabled={busy}
                        onClick={() => void display(entry)}
                      >
                        {showThumbnails ? (
                          <NativeMediaThumbnail
                            observationId={observationId}
                            mediaAssetId={entry.media_asset_id}
                            video={entry.media_type === "video"}
                            generateThumbnail={generateThumbnail}
                          />
                        ) : null}
                        {entry.media_type === "video" ? "動画を読み込む" : "写真を表示"}
                      </button>
                    ) : null}
                    {deliveryEnabled &&
                    showThumbnails &&
                    token &&
                    finalizedDisplayCache.has(
                      token,
                      observationId,
                      entry.media_asset_id,
                      "preview",
                    ) ? (
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={() => void display(entry, true)}
                      >
                        端末内プレビューを拡大
                      </button>
                    ) : null}
                    {visibleView?.id === entry.media_asset_id ? (
                      <>
                        {entry.media_type === "video" ? (
                          <video
                            src={visibleView.url}
                            controls
                            playsInline
                            preload="metadata"
                            className="max-h-96 w-full"
                          />
                        ) : (
                          // Blob URLs are created only after authenticated M4 delivery.
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={visibleView.url}
                            alt={
                              visibleView.local
                                ? "本人の一時プレビュー（原本ではありません）"
                                : "本人が登録した原本"
                            }
                            className="max-h-96 w-full object-contain"
                          />
                        )}
                        <button type="button" className={button} onClick={clearView}>
                          表示を閉じる
                        </button>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {viewMessage ? <p role="status">{viewMessage}</p> : null}
          </div>
          {photoDeleteEnabled ? (
            <PhotoDeletePanel
              namespace={namespace}
              observationId={observationId}
              entries={media ?? []}
              generateThumbnail={generateThumbnail}
              onChange={(id) => {
                clearView();
                setMedia((all) => all?.filter((e) => e.media_asset_id !== id));
              }}
            />
          ) : null}
        </>
      )}
      <details className="space-y-3" open>
        <summary className="cursor-pointer py-3">写真・動画を追加</summary>{" "}
        {ownerPreviewEnabled() && uploadEnabled && (
          <OwnerPreviewAttachment
            namespace={namespace}
            observation={observationId}
            onFinalized={() => setRevision((n) => n + 1)}
          />
        )}
        {ownerPreviewEnabled() && uploadEnabled && state.pending ? (
          <button type="button" className={button} disabled={busy} onClick={() => void act()}>
            既存の原本操作を再照合
          </button>
        ) : null}
        {ownerPreviewEnabled() ? null : uploadEnabled ? (
          <div className="space-y-3">
            <p>オンラインで写真・動画の原本を1件ずつ登録します。</p>
            <p className="text-sm">
              JPEG / PNG / WebP / HEIC / HEIF / MP4 / WebM。1
              byte〜45MiBは技術上限です。製品・Hosted・実機の受入れ済み上限ではありません。
            </p>
            <p className="text-sm">
              確定まで原本を保管してください。この画面のファイルは永続保存されません。画面移動・再読み込み・ブラウザ終了・端末の容量不足で失われる場合があります。圏外保存・自動同期には対応していません。
            </p>
            {state.phase !== "finalized" && state.phase !== "deleted" ? (
              <fieldset disabled={busy || readingFile} className="space-y-3">
                <OriginalFilePicker
                  label={state.pending ? "同じ原本を再選択" : "端末から選ぶ"}
                  accept={ALLOWED_MIME_TYPES.join(",")}
                  onFiles={receive}
                  onActivity={pickerActivity}
                  onError={(message) => operation.current?.rejectOriginal(message)}
                />
                {!state.pending ? (
                  <>
                    <OriginalFilePicker
                      label="写真を撮る"
                      accept={IMAGE_MIME_TYPES.join(",")}
                      capture="environment"
                      onFiles={receive}
                      onActivity={pickerActivity}
                      onError={(message) => operation.current?.rejectOriginal(message)}
                    />
                    <OriginalFilePicker
                      label="動画を撮る"
                      accept={VIDEO_MIME_TYPES.join(",")}
                      capture="environment"
                      onFiles={receive}
                      onActivity={pickerActivity}
                      onError={(message) => operation.current?.rejectOriginal(message)}
                    />
                    {state.hasFile ? (
                      <button
                        type="button"
                        className={button}
                        onClick={() => setRevision((value) => value + 1)}
                      >
                        別の原本を選ぶ（新しい追加操作）
                      </button>
                    ) : null}
                  </>
                ) : null}
                <p className="text-sm">
                  撮影・動画撮影への対応は端末によって異なります。読み取れない場合は標準カメラで撮影・保管し、端末から選んでください。
                </p>
                {state.filename ? <p className="break-all">{state.filename}</p> : null}
                <button
                  type="button"
                  className={button}
                  disabled={busy || (!state.hasFile && !state.pending)}
                  onClick={() => void act()}
                >
                  {state.pending ? "同じ操作を再照合・再試行" : "原本を登録"}
                </button>
              </fieldset>
            ) : null}
            {state.phase === "deleted" ? (
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => void act(undefined, true)}
              >
                この写真を同期対象から外して別の写真を追加
              </button>
            ) : null}
            {retiredDownloads.length ? (
              <div className="space-y-2">
                <p>
                  同期を外した原本をこの画面に保持しています。画面を閉じる前に端末へ保存してください。
                </p>
                {retiredDownloads.map((item) => (
                  <a className={button} key={item.url} href={item.url} download={item.file.name}>
                    同期を外した原本を保存: {item.file.name}
                  </a>
                ))}
              </div>
            ) : null}
            <p role="status" data-testid="native-media-status">
              {state.filename || state.pending || state.phase !== "selected"
                ? labels[state.phase]
                : "原本を選択してください"}
            </p>
            {state.message ? <p>{state.message}</p> : null}
            {state.receipt ? (
              <details data-testid="native-media-receipt" className="space-y-2 break-all">
                <summary>保存の詳細</summary>
                <p>Media ID: {state.receipt.media_asset_id}</p>
                <p>操作ID: {state.receipt.operation_id}</p>
                <p>検証済み形式: {state.receipt.verified_mime_type}</p>
                <p>
                  検証済み容量: {state.receipt.verified_size_bytes.toLocaleString("ja-JP")} bytes
                </p>
                <p>保存日時: {formatInstant(state.receipt.finalized_at, timeZone, true, true)}</p>
                <button
                  type="button"
                  className={button}
                  onClick={() => setRevision((value) => value + 1)}
                >
                  一覧を更新
                </button>
                <p>別の原本は、この観察画面を開き直して追加できます。</p>
              </details>
            ) : null}
          </div>
        ) : (
          <p>現在、写真・動画の登録は利用できません。</p>
        )}
      </details>
    </section>
  );
}
