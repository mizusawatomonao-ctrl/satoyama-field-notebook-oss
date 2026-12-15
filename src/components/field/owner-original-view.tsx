"use client";

import { useEffect, useRef, useState } from "react";
import { installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { CreatorSafeMediaEntry } from "@/lib/media/creator-safe-media-contract";
import type { ExtractedMetadata } from "@/lib/media/metadata/types";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import {
  confirmObservationMedia,
  originalDownloadName,
  receiveOriginal,
} from "@/lib/media/owner-observation-media";
import { syncedDerivativeCache } from "@/lib/media/synced-derivative-cache";

type Props = {
  account: string;
  survey: string;
  namespace: ActiveNamespace;
  entry: CreatorSafeMediaEntry;
  onUnavailable(): void;
};
const button = "min-h-11 rounded-md border border-current/30 px-4 py-2 disabled:opacity-50";

export function OwnerOriginalView({ account, survey, namespace, entry, onUnavailable }: Props) {
  const id = entry.media_asset_id;
  const observation = entry.observation_id;
  const [original, setOriginal] = useState<{ blob: Blob; url: string }>();
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const active = useRef<{
    signal: AbortSignal;
    current(): boolean;
    verify(): Promise<boolean>;
  }>(null);
  const onFailure = useRef(onUnavailable);
  useEffect(() => {
    onFailure.current = onUnavailable;
  }, [onUnavailable]);

  useEffect(() => {
    const stop = new AbortController();
    const token = installationRuntime.capture(namespace);
    const snapshot = syncedDerivativeCache.mediaSnapshot(namespace, observation, id);
    let objectUrl: string | undefined;
    const clear = () => {
      stop.abort();
      active.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    const hide = () => {
      clear();
      setOriginal(undefined);
    };
    const live = () =>
      !stop.signal.aborted &&
      navigator.onLine &&
      document.visibilityState === "visible" &&
      !!token &&
      installationRuntime.isCurrent(token) &&
      snapshot === syncedDerivativeCache.mediaSnapshot(namespace, observation, id);
    const stopIfStale = () => {
      if (!live()) hide();
    };
    const unsubscribes = [
      syncedDerivativeCache.subscribe(stopIfStale),
      installationRuntime.subscribe(stopIfStale),
    ];
    window.addEventListener("offline", hide);
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", stopIfStale);
    void withNativeMediaContext(namespace, stop.signal, async (context) => {
      const guard = await syncedDerivativeCache.protectDisplay(namespace, observation, id);
      if (!(await guard.verify()) || !live()) throw new Error("original_unavailable");
      const blob = await receiveOriginal(context, entry);
      if (!(await guard.verify()) || !live()) throw new Error("original_unavailable");
      context.assertCurrent();
      objectUrl = URL.createObjectURL(blob);
      active.current = {
        signal: stop.signal,
        current: () => live() && installationRuntime.isCurrent(context.token) && guard.current(),
        verify: guard.verify,
      };
      setOriginal({ blob, url: objectUrl });
    }).catch(() => {
      if (live()) {
        onFailure.current();
        void syncedDerivativeCache.deny(namespace, id);
      }
    });
    return () => {
      clear();
      for (const unsubscribe of unsubscribes) unsubscribe();
      window.removeEventListener("offline", hide);
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", stopIfStale);
    };
  }, [entry, id, namespace, observation]);

  async function save() {
    const guard = active.current;
    if (saving || !original || !guard?.current()) return;
    setSaving(true);
    try {
      await withNativeMediaContext(namespace, guard.signal, async (context) => {
        const { row } = await confirmObservationMedia(context, account, survey, observation, false);
        const index =
          row?.entries.findIndex(
            (item) => item.media_asset_id === id && item.media_type === entry.media_type,
          ) ?? -1;
        if (index < 0 || !(await guard.verify()) || !guard.current())
          throw new Error("original_unavailable");
        context.assertCurrent();
        const link = document.createElement("a");
        link.href = original.url;
        link.download = originalDownloadName(
          id,
          original.blob.type,
          row?.derivatives[index].filename ?? null,
        );
        document.body.append(link);
        link.click();
        link.remove();
      });
    } catch {
      if (guard.current()) {
        onUnavailable();
        void syncedDerivativeCache.deny(namespace, id);
      }
    } finally {
      if (guard.current()) setSaving(false);
    }
  }

  if (!original) return <p role="status">原本を取得中…</p>;
  const video = entry.media_type === "video";
  return (
    <>
      {decodeFailed ? (
        <p role="status">この端末では表示できない形式です。受信した原本は保存できます。</p>
      ) : video ? (
        <video
          src={original.url}
          controls
          playsInline
          preload="metadata"
          onError={() => setDecodeFailed(true)}
          className="max-h-96 w-full"
        />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={original.url}
          alt="本人が登録した原本"
          onError={() => setDecodeFailed(true)}
          className="max-h-96 w-full object-contain"
        />
      )}
      <OriginalExif blob={original.blob} />
      <button type="button" className={button} disabled={saving} onClick={() => void save()}>
        {saving ? "保存できるか確認中…" : "原本を端末に保存"}
      </button>
    </>
  );
}

function OriginalExif({ blob }: { blob: Blob }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer py-3">撮影情報（EXIF）</summary>
      {open ? <ExifDetails blob={blob} /> : null}
    </details>
  );
}

function ExifDetails({ blob }: { blob: Blob }) {
  const [data, setData] = useState<ExtractedMetadata | null>();
  useEffect(() => {
    let live = true;
    void Promise.all([import("@/lib/media/metadata/extract"), blob.arrayBuffer()])
      .then(([{ extractFromBuffer }, buffer]) =>
        extractFromBuffer({ buffer, filename: null, lastModified: null }),
      )
      .then((metadata) => {
        if (live) setData(metadata);
      })
      .catch(() => {
        if (live) setData(null);
      });
    return () => {
      live = false;
    };
  }, [blob]);
  if (data === undefined) return <p role="status">撮影情報を確認中…</p>;
  if (
    !data ||
    (!Object.keys(data.raw_tags).length &&
      data.gps_latitude === null &&
      data.gps_longitude === null)
  )
    return <p>表示できる撮影情報（EXIF）はありません。</p>;
  const fields = [
    [
      "撮影日時",
      [data.datetime_original_raw, data.offset_time_original_raw].filter(Boolean).join(" "),
    ],
    ["カメラ", [data.make, data.model].filter(Boolean).join(" ")],
    ["レンズ", data.raw_tags.LensModel],
    ["焦点距離", data.focal_length_mm === null ? null : `${data.focal_length_mm} mm`],
    ["絞り", data.f_number === null ? null : `f/${data.f_number}`],
    ["露出時間", data.raw_tags.ExposureTime],
    ["ISO", data.raw_tags.ISOSpeedRatings],
    ["緯度", data.gps_latitude],
    ["経度", data.gps_longitude],
    ["高度", data.gps_altitude_m === null ? null : `${data.gps_altitude_m} m`],
  ].filter(([, value]) => value !== null && value !== undefined && value !== "");
  return fields.length ? (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 break-words text-sm">
      {fields.map(([label, value]) => (
        <div key={label} className="contents">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  ) : (
    <p>表示できる撮影情報（EXIF）はありません。</p>
  );
}
