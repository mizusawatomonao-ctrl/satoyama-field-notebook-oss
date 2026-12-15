"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { installationRuntime, bindingKey } from "@/lib/installation/runtime";
import { type NativeMediaContext, withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { getObservationMediaCreatorSafe } from "@/lib/media/creator-safe-media-query";
import type { CreatorSafeMediaEntry } from "@/lib/media/creator-safe-media-contract";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "@/lib/media/derivatives";
import { finalizedDisplayCache } from "@/lib/media/finalized-display-cache";
import { authorizedLocalDisplay } from "@/lib/media/authorized-local-display";
import {
  syncedDerivativeCache,
  DerivativeUnavailable,
  type ListCacheCandidate,
} from "@/lib/media/synced-derivative-cache";
import type { ObservationListRow } from "@/lib/media/observation-list-contract";

export type ListMediaCheck = {
  row: ObservationListRow;
  match?: ListCacheCandidate;
  account: string;
};

/** Visible cards only. Safe RPC counts; M4 thumbnail only, never original fallback. */
export function NativeMediaSummary({
  observationId,
  deliveryEnabled,
  showThumbnail,
  generateThumbnail = false,
  listCheck,
}: {
  observationId: string;
  deliveryEnabled: boolean;
  showThumbnail: boolean;
  generateThumbnail?: boolean;
  listCheck?: ListMediaCheck;
}) {
  const { namespace, loading, error } = useActiveNamespace();
  const cacheRevision = useSyncExternalStore(
    finalizedDisplayCache.subscribe,
    () => {
      const token = namespace ? installationRuntime.capture(namespace) : null;
      return token ? finalizedDisplayCache.thumbnailSnapshot(token, observationId) : "";
    },
    () => "",
  );
  const host = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<{
    generation: number;
    entries: CreatorSafeMediaEntry[] | null;
    url?: string;
    failed?: boolean;
    local?: boolean;
    fetching?: boolean;
    video?: boolean;
    cacheRevision?: string;
  }>();
  const cachedMedia =
    result?.entries?.find((entry) => entry.media_type === "image") ?? result?.entries?.[0];
  useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () =>
      syncedDerivativeCache.snapshot(
        namespace ? bindingKey(namespace) : "",
        cachedMedia?.media_asset_id ?? "",
      ),
    () => "",
  );
  const serverRetryRevision = useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () =>
      syncedDerivativeCache.retrySnapshot(
        namespace ? bindingKey(namespace) : "",
        cachedMedia?.media_asset_id ?? "",
      ),
    () => 0,
  );
  const generation = useSyncExternalStore(
    (listener) => installationRuntime.subscribe(listener),
    () => (namespace ? (installationRuntime.capture(namespace)?.generation ?? -1) : -1),
    () => -1,
  );
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      setVisible(true);
    });
    if (host.current) observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || !namespace || loading || error || generation === -1) return;
    let live = true;
    let url: string | undefined;
    const controller = new AbortController();
    const revoke = () => {
      controller.abort();
      if (url) {
        syncedDerivativeCache.releaseUrl(url);
        finalizedDisplayCache.releaseUrl(url);
      }
    };
    const unsubscribe = installationRuntime.subscribe(() => {
      if (!installationRuntime.isActiveBinding(namespace)) revoke();
    });
    void withNativeMediaContext(namespace, controller.signal, async (context) => {
      const headers = listCheck
        ? await context.bearerHeaders(listCheck.account)
        : await context.headers();
      const entries =
        listCheck?.row.entries ??
        (await getObservationMediaCreatorSafe(context.client, observationId, context.signal));
      context.assertCurrent();
      if (!listCheck && entries)
        await syncedDerivativeCache.reconcileObservation(
          namespace,
          observationId,
          entries.map((entry) => entry.media_asset_id),
        );
      const image = entries?.find((entry) => entry.media_type === "image") ?? entries?.[0];
      const video = image?.media_type === "video";
      if (live)
        setResult({ generation, entries, fetching: !!image && showThumbnail && deliveryEnabled });
      if (!image || !showThumbnail || !deliveryEnabled) return;
      try {
        const local =
          video || (listCheck && listCheck.row.decision !== "missing")
            ? null
            : await authorizedLocalDisplay(
                context,
                observationId,
                image.media_asset_id,
                "thumbnail",
                entries,
              );
        if (local && live) {
          url = local;
          setResult({ generation, entries, url, local: true, cacheRevision });
        }
        if (listCheck?.row.decision === "missing" && !generateThumbnail && !local) {
          if (live) setResult({ generation, entries, failed: true });
        } else if (!local || generateThumbnail) {
          const stored = listCheck
            ? await readConfirmedDerivative(
                context,
                observationId,
                image.media_asset_id,
                headers,
                video ? "poster" : "thumbnail",
                listCheck.row.decision === "missing",
                listCheck.match,
              )
            : await readThumbnail(
                context,
                observationId,
                image.media_asset_id,
                headers,
                video ? "poster" : "thumbnail",
                generateThumbnail,
              );
          if (local) finalizedDisplayCache.releaseUrl(local);
          url = stored;
          if (live) setResult({ generation, entries, url, video });
          else {
            syncedDerivativeCache.releaseUrl(url);
            finalizedDisplayCache.releaseUrl(url);
          }
        }
        if (local && !live) finalizedDisplayCache.releaseUrl(local);
      } catch {
        if (listCheck && url) {
          finalizedDisplayCache.releaseUrl(url);
          url = undefined;
        }
        if (!url && live && installationRuntime.isCurrent(context.token))
          setResult({ generation, entries, failed: true });
      }
    }).catch(() => {
      if (live && installationRuntime.isActiveBinding(namespace))
        setResult({ generation, entries: null });
    });
    return () => {
      live = false;
      unsubscribe();
      revoke();
    };
  }, [
    visible,
    namespace,
    loading,
    error,
    generation,
    observationId,
    showThumbnail,
    deliveryEnabled,
    generateThumbnail,
    cacheRevision,
    serverRetryRevision,
    listCheck,
  ]);
  const current =
    namespace && !loading && !error && generation !== -1 && result?.generation === generation
      ? result
      : undefined;
  const photoCount = current?.entries?.filter((entry) => entry.media_type === "image").length ?? 0;
  const placeholder = !current
    ? "確認中"
    : current.fetching
      ? "読み込み中"
      : current.entries === null || current.failed || (current.entries?.length ?? 0) > 0
        ? "画像表示不可"
        : "画像なし";
  return (
    <span
      ref={host}
      className="flex w-20 shrink-0 flex-col items-start gap-1 text-xs"
      data-testid="native-media-summary"
    >
      {showThumbnail ? (
        current?.url &&
        (!current.local || current.cacheRevision === cacheRevision) &&
        (current.local || syncedDerivativeCache.ownsUrl(current.url)) ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={current.url}
            alt={
              current.video
                ? "本人の代表動画の縮小表示"
                : current.local
                  ? "本人の代表写真（この画面で生成した一時画像）"
                  : "本人の代表写真"
            }
            loading="lazy"
            onError={() => {
              if (namespace && cachedMedia)
                void syncedDerivativeCache.forget(namespace, cachedMedia.media_asset_id);
            }}
            className="h-16 w-16 rounded object-cover"
          />
        ) : (
          <span className="flex h-16 w-16 items-center justify-center rounded bg-current/5">
            {placeholder}
          </span>
        )
      ) : null}
      <span>
        {!current
          ? "写真・動画を確認中"
          : current.entries === null
            ? "写真・動画の一覧を取得できません"
            : `写真${photoCount}件・動画${current.entries.filter((e) => e.media_type === "video").length}件`}
      </span>
      {current?.local && current.cacheRevision === cacheRevision ? (
        <span>この画面の一時画像</span>
      ) : null}
    </span>
  );
}

export async function readConfirmedDerivative(
  context: NativeMediaContext,
  observationId: string,
  media: string,
  headers: Record<string, string>,
  kind: "thumbnail" | "poster" | "preview",
  generate: boolean,
  match?: ListCacheCandidate,
) {
  const lock = `satoyama-list-derivative:${bindingKey(context.token.namespace)}:${media}`;
  return navigator.locks.request(lock, { signal: context.signal }, () =>
    syncedDerivativeCache.load(
      context,
      media,
      kind,
      IMAGE_DERIVATIVE_PROFILE_VERSION,
      headers,
      fetch,
      observationId,
      {
        match,
        ...(generate
          ? {
              generate: async (signal) => {
                if (!(await generateMissingThumbnail(context, media, headers, signal)))
                  throw new DerivativeUnavailable(503);
              },
            }
          : {}),
      },
    ),
  );
}

async function readThumbnail(
  context: NativeMediaContext,
  observationId: string,
  mediaAssetId: string,
  headers: Record<string, string>,
  kind: "thumbnail" | "poster" | "preview" | "owner_preview",
  generate = false,
) {
  const read = () =>
    syncedDerivativeCache.load(
      context,
      mediaAssetId,
      kind,
      IMAGE_DERIVATIVE_PROFILE_VERSION,
      headers,
      fetch,
      observationId,
    );
  try {
    return await read();
  } catch (error) {
    // Missing/denied responses never use old bytes. Generation independently
    // reauthorizes using the existing policy and never falls back to original.
    if (
      !generate ||
      !(error instanceof DerivativeUnavailable) ||
      ![404, 503].includes(error.status)
    )
      throw error;
    const generated = await generateMissingThumbnail(context, mediaAssetId, headers);
    if (!generated) throw new Error();
    return read();
  }
}

// Serialize generation per tab. Ready thumbnails continue loading in parallel.
let pendingGeneration = Promise.resolve();
function generateMissingThumbnail(
  context: NativeMediaContext,
  mediaAssetId: string,
  headers: Record<string, string>,
  signal = context.signal,
) {
  const work = pendingGeneration.then(async () => {
    context.assertCurrent();
    signal.throwIfAborted();
    const response = await fetch(`/api/media/${mediaAssetId}/thumbnail`, {
      method: "POST",
      headers,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    context.assertCurrent();
    await response.body?.cancel();
    return response.status === 204;
  });
  pendingGeneration = work.then(
    () => {},
    () => {},
  );
  return work;
}

/** M4 checks current creator authority. A missing derivative never fetches original. */
export function NativeMediaThumbnail({
  mediaAssetId,
  observationId,
  video = false,
  registeredPreview = false,
  ownerPreview = false,
  onReady,
  onUnavailable,
  generateThumbnail = false,
}: {
  mediaAssetId: string;
  observationId: string;
  video?: boolean;
  registeredPreview?: boolean;
  ownerPreview?: boolean;
  onReady?(): void;
  onUnavailable?(): void;
  generateThumbnail?: boolean;
}) {
  const { namespace, loading, error } = useActiveNamespace();
  const cacheRevision = useSyncExternalStore(
    finalizedDisplayCache.subscribe,
    finalizedDisplayCache.snapshot,
    () => 0,
  );
  useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => syncedDerivativeCache.snapshot(namespace ? bindingKey(namespace) : "", mediaAssetId),
    () => "",
  );
  const serverRetryRevision = useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => syncedDerivativeCache.retrySnapshot(namespace ? bindingKey(namespace) : "", mediaAssetId),
    () => 0,
  );
  const host = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [view, setView] = useState<{
    url: string;
    generation: number;
    cacheRevision: number;
    local: boolean;
  }>();
  const generation = useSyncExternalStore(
    (listener) => installationRuntime.subscribe(listener),
    () => (namespace ? (installationRuntime.capture(namespace)?.generation ?? -1) : -1),
    () => -1,
  );
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    });
    if (host.current) observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || !namespace || loading || error || generation === -1) return;
    const controller = new AbortController();
    let live = true;
    let url: string | undefined;
    const clear = () => {
      controller.abort();
      if (url) {
        syncedDerivativeCache.releaseUrl(url);
        finalizedDisplayCache.releaseUrl(url);
      }
    };
    const unsubscribe = installationRuntime.subscribe(() => {
      if (!installationRuntime.isActiveBinding(namespace)) clear();
    });
    void withNativeMediaContext(namespace, controller.signal, async (context) => {
      const headers = await context.headers();
      const local =
        video || registeredPreview || ownerPreview
          ? null
          : await authorizedLocalDisplay(context, observationId, mediaAssetId, "thumbnail");
      if (local && live) {
        url = local;
        setView({ url, generation, cacheRevision, local: true });
      }
      if (!local || generateThumbnail) {
        const stored = await readThumbnail(
          context,
          observationId,
          mediaAssetId,
          headers,
          ownerPreview
            ? "owner_preview"
            : video
              ? "poster"
              : registeredPreview
                ? "preview"
                : "thumbnail",
          generateThumbnail && !registeredPreview && !ownerPreview,
        );
        if (local) finalizedDisplayCache.releaseUrl(local);
        url = stored;
        if (live) setView({ url, generation, cacheRevision, local: false });
        else {
          syncedDerivativeCache.releaseUrl(url);
          finalizedDisplayCache.releaseUrl(url);
        }
      }
      if (local && !live) finalizedDisplayCache.releaseUrl(local);
    }).catch(() => {
      if (live && !url) onUnavailable?.();
    });
    return () => {
      live = false;
      unsubscribe();
      clear();
    };
  }, [
    namespace,
    loading,
    error,
    generation,
    visible,
    mediaAssetId,
    video,
    registeredPreview,
    ownerPreview,
    generateThumbnail,
    observationId,
    cacheRevision,
    onUnavailable,
    serverRetryRevision,
  ]);
  const url =
    namespace &&
    !loading &&
    !error &&
    generation !== -1 &&
    view?.generation === generation &&
    (!view.local || view.cacheRevision === cacheRevision) &&
    (view.local || syncedDerivativeCache.ownsUrl(view.url))
      ? view.url
      : undefined;
  return (
    <span ref={host} className="flex h-24 w-28 items-center justify-center rounded bg-current/5">
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          onLoad={onReady}
          onError={() => {
            if (namespace) void syncedDerivativeCache.forget(namespace, mediaAssetId);
            onUnavailable?.();
          }}
          alt={video ? "動画の小容量プレビュー" : "写真の小容量プレビュー"}
          loading="lazy"
          className="h-24 w-28 object-cover"
        />
      ) : (
        <span>{video ? "動画 ▶" : "プレビューなし"}</span>
      )}
    </span>
  );
}
