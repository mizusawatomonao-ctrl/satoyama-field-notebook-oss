"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { CreatorSafeMediaEntry } from "@/lib/media/creator-safe-media-contract";
import { authorizedLocalDisplay } from "@/lib/media/authorized-local-display";
import { finalizedDisplayCache } from "@/lib/media/finalized-display-cache";
import {
  syncedDerivativeCache,
  type ListCacheCandidate,
} from "@/lib/media/synced-derivative-cache";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { confirmObservationMedia } from "@/lib/media/owner-observation-media";
import type { ObservationMediaCheck } from "@/lib/media/observation-list-contract";
import { readConfirmedDerivative } from "./native-media-summary";
import { OwnerOriginalView } from "./owner-original-view";
import { PhotoDeletePanel } from "./photo-delete-panel";
import { ObservationDeletePanel } from "./observation-delete-panel";

const galleryButton = "min-h-11 rounded-md border border-current/30 px-4 py-2";
type Props = {
  account: string;
  survey: string;
  observationId: string;
  timeZone: string;
  namespace: ActiveNamespace;
  showThumbnails: boolean;
  generateThumbnail: boolean;
  photoDeleteEnabled: boolean;
  retiredAttachmentDeleteEnabled: boolean;
};

function pageAvailable() {
  return navigator.onLine;
}

function subscribePage(listener: () => void) {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

export function OwnerObservationGallery(props: Props) {
  const available = useSyncExternalStore(subscribePage, pageAvailable, () => false);
  const [pageVersion, setPageVersion] = useState(0);
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) setPageVersion((version) => version + 1);
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);
  const { namespace, observationId } = props;
  const fence = useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => syncedDerivativeCache.observationSnapshot(namespace, observationId),
    () => "",
  );
  return (
    <ConfirmedGallery
      key={`${fence}:${props.showThumbnails}:${pageVersion}`}
      {...props}
      available={available}
    />
  );
}

function ConfirmedGallery(props: Props & { available: boolean }) {
  const { namespace, observationId, account, survey, showThumbnails, available } = props;
  const [result, setResult] = useState<Awaited<
    ReturnType<typeof confirmObservationMedia>
  > | null>();
  const [wasAvailable, setWasAvailable] = useState(available);
  const [connecting, setConnecting] = useState(true);
  const [removed, setRemoved] = useState<string[]>([]);
  const [selected, setSelected] = useState<{ id: string; mode: "preview" | "original" }>();
  if (available !== wasAvailable) {
    setWasAvailable(available);
    setConnecting(true);
    setSelected(undefined);
  }
  useEffect(() => {
    if (!available) return;
    const abort = new AbortController();
    const check = async () => {
      const result = await withNativeMediaContext(namespace, abort.signal, async (context) => {
        const { row, candidates } = await confirmObservationMedia(
          context,
          account,
          survey,
          observationId,
          showThumbnails,
        );
        await syncedDerivativeCache.reconcileObservation(
          namespace,
          observationId,
          row?.entries.map((entry) => entry.media_asset_id) ?? [],
        );
        context.assertCurrent();
        return { row, candidates };
      });
      if (!abort.signal.aborted) {
        setResult(result);
        setConnecting(false);
      }
    };
    void check().catch(() => {
      if (!abort.signal.aborted) {
        setResult(null);
        setConnecting(false);
      }
    });
    return () => abort.abort();
  }, [account, available, namespace, observationId, showThumbnails, survey]);

  const row = result?.row;
  const entries = row?.entries.filter((entry) => !removed.includes(entry.media_asset_id)) ?? [];
  return (
    <>
      <h3>本人が登録した写真・動画</h3>
      {!available ? (
        <p role="status">通信が回復するまでプレビューと原本を表示できません。</p>
      ) : connecting ? (
        <p role="status">写真・動画を確認中…</p>
      ) : !row ? (
        <p role="status">写真・動画を確認できません。通信と閲覧資格をご確認ください。</p>
      ) : entries.length ? (
        <ul className="grid grid-cols-2 gap-3">
          {row.entries.map((entry, index) => {
            const id = entry.media_asset_id;
            return (
              !removed.includes(id) && (
                <OwnerMedium
                  key={id}
                  {...props}
                  entry={entry}
                  entries={row.entries}
                  derivative={row.derivatives[index]}
                  match={result?.candidates?.get(id)}
                  selected={selected?.id === id ? selected.mode : undefined}
                  select={(mode) => setSelected(mode ? { id, mode } : undefined)}
                  onDisposed={() => setRemoved((ids) => [...ids, id])}
                />
              )
            );
          })}
        </ul>
      ) : (
        <p>表示できる本人のメディアはありません。</p>
      )}
      {props.photoDeleteEnabled && !entries.some((entry) => entry.original_availability) ? (
        <PhotoDeletePanel
          namespace={namespace}
          observationId={observationId}
          entries={
            row?.entries.filter(
              (entry, index) =>
                !row.derivatives[index].migrated && !removed.includes(entry.media_asset_id),
            ) ?? []
          }
          generateThumbnail={props.generateThumbnail}
          onChange={(id) => setRemoved((ids) => [...ids, id])}
        />
      ) : null}
    </>
  );
}

type MediumProps = Props & {
  entry: CreatorSafeMediaEntry;
  entries: CreatorSafeMediaEntry[];
  derivative: ObservationMediaCheck["derivatives"][number];
  match?: ListCacheCandidate;
  selected?: "preview" | "original";
  select(mode?: "preview" | "original"): void;
  onDisposed(): void;
};

function OwnerMedium({
  namespace,
  observationId,
  account,
  survey,
  showThumbnails,
  generateThumbnail,
  entry,
  entries,
  derivative,
  match,
  selected,
  select,
  timeZone,
  retiredAttachmentDeleteEnabled,
  onDisposed,
}: MediumProps) {
  const id = entry.media_asset_id;
  const video = entry.media_type === "video";
  const retirement = entry.original_availability;
  const host = useRef<HTMLLIElement>(null);
  const [visible, setVisible] = useState(false);
  const [image, setImage] = useState<{ url: string; local: boolean; snapshot: string }>();
  const [preview, setPreview] = useState<{ url: string; snapshot: string }>();
  const [opened, setOpened] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  const readSnapshot = () => syncedDerivativeCache.mediaSnapshot(namespace, observationId, id);
  const snapshot = useSyncExternalStore(syncedDerivativeCache.subscribe, readSnapshot, () => "");
  const retrySnapshot = useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => syncedDerivativeCache.retrySnapshot(bindingKey(namespace), id),
    () => 0,
  );
  useSyncExternalStore(finalizedDisplayCache.subscribe, finalizedDisplayCache.snapshot, () => 0);
  const view = opened === snapshot ? selected : undefined;
  const wantPreview = showThumbnails || (!!retirement && view === "preview");
  const imageUrl =
    image?.snapshot === snapshot &&
    (image.local
      ? finalizedDisplayCache.ownsUrl(image.url)
      : syncedDerivativeCache.ownsUrl(image.url))
      ? image.url
      : undefined;
  const previewUrl =
    preview?.snapshot === snapshot && finalizedDisplayCache.ownsUrl(preview.url)
      ? preview.url
      : imageUrl;

  useEffect(() => {
    const observer = new IntersectionObserver(([item]) => {
      if (item?.isIntersecting) {
        observer.disconnect();
        setVisible(true);
      }
    });
    if (host.current) observer.observe(host.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || !wantPreview) return;
    const abort = new AbortController();
    const version = syncedDerivativeCache.mediaSnapshot(namespace, observationId, id);
    let release: (() => void) | undefined;
    const stop = () => {
      abort.abort();
      release?.();
    };
    const unsubscribe = syncedDerivativeCache.subscribe(() => {
      if (version !== syncedDerivativeCache.mediaSnapshot(namespace, observationId, id)) stop();
    });
    void withNativeMediaContext(namespace, abort.signal, async (context) => {
      const guard = await syncedDerivativeCache.protectDisplay(namespace, observationId, id);
      if (!(await guard.verify())) return;
      const local =
        !retirement && !video && derivative.decision === "missing" && !generateThumbnail
          ? await authorizedLocalDisplay(context, observationId, id, "thumbnail", entries)
          : null;
      if (!local && derivative.decision === "missing" && !generateThumbnail) return;
      const url =
        local ??
        (await readConfirmedDerivative(
          context,
          observationId,
          id,
          await context.bearerHeaders(account),
          video ? "poster" : derivative.decision === "preview" ? "preview" : "thumbnail",
          !retirement && derivative.decision === "missing",
          retirement ? undefined : match,
        ));
      release = () => (local ? finalizedDisplayCache : syncedDerivativeCache).releaseUrl(url);
      if (abort.signal.aborted || !(await guard.verify()) || !pageAvailable()) {
        release();
        return;
      }
      context.assertCurrent();
      setImage({ url, local: !!local, snapshot: version });
    }).catch(() => {
      release?.();
    });
    return () => {
      unsubscribe();
      stop();
    };
  }, [
    account,
    derivative.decision,
    entries,
    generateThumbnail,
    id,
    match,
    namespace,
    observationId,
    retrySnapshot,
    wantPreview,
    retirement,
    video,
    visible,
  ]);

  useEffect(() => {
    if (view !== "preview" || retirement || video || !showThumbnails) return;
    const abort = new AbortController();
    let url: string | null = null;
    void withNativeMediaContext(namespace, abort.signal, async (context) => {
      const guard = await syncedDerivativeCache.protectDisplay(namespace, observationId, id);
      if (!(await guard.verify())) return;
      url = await authorizedLocalDisplay(context, observationId, id, "preview", entries);
      if (!url) return;
      if (abort.signal.aborted || !(await guard.verify()) || !pageAvailable()) {
        finalizedDisplayCache.releaseUrl(url);
        return;
      }
      context.assertCurrent();
      setPreview({ url, snapshot });
    }).catch(() => {
      if (url) finalizedDisplayCache.releaseUrl(url);
    });
    return () => {
      abort.abort();
      if (url) finalizedDisplayCache.releaseUrl(url);
    };
  }, [entries, id, namespace, observationId, retirement, showThumbnails, snapshot, video, view]);

  function open(mode: "preview" | "original") {
    if (!installationRuntime.isActiveBinding(namespace) || !pageAvailable()) return;
    setUnavailable(false);
    setOpened(readSnapshot());
    setVisible(true);
    select(mode);
  }

  return (
    <li ref={host} className={`min-w-0 space-y-2 ${view ? "col-span-2" : ""}`}>
      <p>{video ? "動画" : "写真"}</p>
      {showThumbnails || retirement ? (
        <button
          type="button"
          aria-label="プレビュー"
          className={galleryButton}
          onClick={() => open("preview")}
        >
          {imageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={imageUrl}
              alt={video ? "動画の小容量プレビュー" : "写真の小容量プレビュー"}
              className="h-24 w-28 rounded object-cover"
            />
          ) : null}
          プレビュー
        </button>
      ) : null}
      {retirement ? (
        <>
          <p role="status">
            {retirement === "server_original_retired"
              ? video
                ? "サーバー原本は退役済みです。動画は外部保管先の原本で再生できます。"
                : "サーバー原本は退役済みです。原本は外部保管先をご確認ください。"
              : "サーバー原本の退役処理・確認中です。"}
          </p>
          {entry.original_provenance && <SavedOriginalFacts facts={entry.original_provenance} />}
          {retiredAttachmentDeleteEnabled && retirement === "server_original_retired" ? (
            <details>
              <summary className="min-h-11 cursor-pointer py-2">添付の整理</summary>
              <ObservationDeletePanel
                observationId={observationId}
                surveyId={survey}
                timeZone={timeZone}
                mediaId={id}
                onDisposed={onDisposed}
              />
            </details>
          ) : null}
        </>
      ) : (
        <button type="button" className={galleryButton} onClick={() => open("original")}>
          {video ? "原本を再生" : "原本を表示"}
        </button>
      )}
      {unavailable && (
        <p role="status">原本を表示・保存できません。閲覧資格と通信をご確認ください。</p>
      )}
      {view === "preview" ? (
        previewUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={previewUrl}
            alt={video ? "動画のプレビュー" : "写真のプレビュー"}
            className="max-h-96 w-full object-contain"
          />
        ) : (
          <p role="status">プレビューを表示できません。</p>
        )
      ) : null}
      {view === "original" && !retirement ? (
        <OwnerOriginalView
          {...{ account, survey, namespace, entry }}
          onUnavailable={() => {
            setUnavailable(true);
            select();
          }}
        />
      ) : null}
      {view && (
        <button type="button" className={galleryButton} onClick={() => select()}>
          表示を閉じる
        </button>
      )}
    </li>
  );
}

function SavedOriginalFacts({
  facts,
}: {
  facts: NonNullable<CreatorSafeMediaEntry["original_provenance"]>;
}) {
  const { metadata } = facts;
  const width = metadata?.width ?? facts.width;
  const height = metadata?.height ?? facts.height;
  const fields = [
    ["元ファイル名", facts.name],
    ["原本のサイズ", `${facts.size.toLocaleString("ja-JP")} B`],
    ["SHA-256", facts.sha256],
    ["記録した撮影時刻", facts.capturedAt],
    ["撮影時刻の出所", facts.captureSource === "unknown" ? "不明" : facts.captureSource],
    ["EXIF撮影時刻", metadata?.datetime],
    ["EXIF時差", metadata?.offset],
    ["カメラ", [metadata?.make, metadata?.model].filter(Boolean).join(" ") || null],
    ["レンズ", metadata?.lens],
    ["緯度", metadata?.latitude],
    ["経度", metadata?.longitude],
    ["高度", metadata?.altitude],
    ["寸法", width && height ? `${width} × ${height} px` : null],
    ["向き", metadata?.orientation],
    ["長さ", facts.durationMs === null ? null : `${facts.durationMs / 1000} 秒`],
    ["抽出方式・版", metadata && `${metadata.extractor} ${metadata.version}`],
  ];
  return (
    <details>
      <summary>保存済み原本由来情報</summary>
      {facts.metadataState === "no_exif" && <p>原本の照合時にEXIFタグはありませんでした。</p>}
      {facts.metadataState === "asset_recorded" && !metadata && (
        <p>登録時の動画情報を表示しています。EXIF等の抽出記録はありません。</p>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-sm">
        {fields.map(([key, value]) => (
          <div key={key} className="contents">
            <dt>{key}</dt>
            <dd className="break-all">{value ?? "記録なし"}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
