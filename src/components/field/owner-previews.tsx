"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { previewProfile } from "@/lib/media/owner-preview/contract";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { syncedDerivativeCache } from "@/lib/media/synced-derivative-cache";
import { ObservationDeletePanel } from "./observation-delete-panel";

const entries = z.array(z.strictObject({ mediaId: z.uuid(), profile: previewProfile }));
export function OwnerPreviews({
  observation,
  first = false,
  images = true,
  revision = 0,
  disposal,
}: {
  observation: string;
  first?: boolean;
  images?: boolean;
  revision?: number;
  disposal?: { surveyId: string; timeZone: string };
}) {
  const { namespace, loading, error } = useActiveNamespace();
  const identity = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => {
      const token = namespace && installationRuntime.capture(namespace);
      return token && namespace?.auth_kind === "permanent"
        ? bindingKey(namespace) + ":" + token.generation
        : "";
    },
    () => "",
  );
  const [view, setView] = useState<{
    key: string;
    urls: string[];
    items: z.infer<typeof entries>;
  }>();
  const [pageEpoch, setPageEpoch] = useState(0);
  const [disposed, setDisposed] = useState<string>();
  useEffect(() => {
    const refresh = () => setPageEpoch((n) => n + 1);
    for (const event of ["online", "offline", "pageshow", "pagehide"])
      window.addEventListener(event, refresh);
    return () => {
      for (const event of ["online", "offline", "pageshow", "pagehide"])
        window.removeEventListener(event, refresh);
    };
  }, []);
  const fenceEpoch = useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => (namespace ? syncedDerivativeCache.observationSnapshot(namespace, observation) : ""),
    () => "",
  );
  useSyncExternalStore(
    syncedDerivativeCache.subscribe,
    () => view?.urls.map((url) => syncedDerivativeCache.ownsUrl(url)).join(",") ?? "",
    () => "",
  );
  const key = JSON.stringify([
    identity,
    observation,
    images,
    revision,
    first,
    pageEpoch,
    fenceEpoch,
  ]);
  useEffect(() => {
    if (!namespace || !identity || loading || error || !navigator.onLine) return;
    const abort = new AbortController();
    const urls: string[] = [];
    void withNativeMediaContext(namespace, abort.signal, async (context) => {
      if (
        (await syncedDerivativeCache.fencedObservations(namespace, [observation])).has(observation)
      )
        throw new Error("blocked");
      const headers = await context.headers();
      const response = await fetch("/api/media/owner-preview?observation=" + observation, {
        headers,
        cache: "no-store",
        redirect: "error",
        signal: context.signal,
      });
      if (!response.ok) {
        context.assertCurrent();
        if ([401, 403, 404].includes(response.status))
          await syncedDerivativeCache.reconcileObservation(namespace, observation, [], true);
        throw new Error("unavailable");
      }
      const available = entries.parse(await response.json());
      context.assertCurrent();
      await syncedDerivativeCache.reconcileObservation(
        namespace,
        observation,
        available.map((v) => v.mediaId),
        true,
      );
      if (images)
        for (const item of first ? available.slice(0, 1) : available) {
          const fence = await syncedDerivativeCache.protectDisplay(
            namespace,
            observation,
            item.mediaId,
          );
          const url = await syncedDerivativeCache.load(
            context,
            item.mediaId,
            "owner_preview",
            1,
            headers,
            fetch,
            observation,
          );
          urls.push(url);
          if (!(await fence.verify())) throw new Error("preview_display_invalidated");
          context.assertCurrent();
        }
      if (!abort.signal.aborted) setView({ key, urls: [...urls], items: available });
    }).catch(() => {
      urls.forEach((url) => syncedDerivativeCache.releaseUrl(url));
      if (!abort.signal.aborted) setView(undefined);
    });
    return () => {
      abort.abort();
      urls.forEach((url) => syncedDerivativeCache.releaseUrl(url));
    };
  }, [namespace, identity, key, loading, error, images, observation, first]);
  if (!identity || loading || error) return null;
  const items = view?.key === key ? view.items : [];
  if (!items.length && disposed !== identity) return null;
  return (
    <div className="space-y-2">
      {disposed === identity && <p role="status">プレビューの整理が完了しました。</p>}
      {!!items.length && <span>本人提供プレビュー {items.length}件</span>}
      {(view?.key === key ? view.urls : [])
        .filter((url) => syncedDerivativeCache.ownsUrl(url))
        .map((url) => (
          // Render only the revocable local URL issued by the authorized cache.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={url}
            src={url}
            width={first ? 80 : 360}
            height={first ? 80 : 260}
            className="h-auto object-contain"
            alt="本人の観察プレビュー"
          />
        ))}
      {!first && !!items.length && (
        <span className="block">
          原本は本人保管。サーバーに原本がないため、原本の保存・EXIF表示・動画再生は利用できません。
        </span>
      )}
      {!first &&
        disposal &&
        items.map((item, index) => (
          <details key={item.mediaId}>
            <summary className="min-h-11 cursor-pointer py-2">
              {index + 1}件目の
              {item.profile === "poster-webp-v1" ? "動画ポスター" : "写真プレビュー"}を整理
            </summary>
            <ObservationDeletePanel
              {...disposal}
              observationId={observation}
              mediaId={item.mediaId}
              onDisposed={() => {
                setDisposed(identity);
                setPageEpoch((n) => n + 1);
              }}
            />
          </details>
        ))}
    </div>
  );
}
