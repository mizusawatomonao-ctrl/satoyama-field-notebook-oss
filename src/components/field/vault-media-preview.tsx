"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  readLocalThumbnail,
  thumbnailSource,
  LocalThumbnailError,
  type ThumbnailOriginal,
} from "@/lib/original-vault/local-thumbnail";

/** Optional display only. Never accepts a temporary File or writes custody/sync evidence. */
export function VaultMediaPreview({
  owner,
  original,
  enabled,
  localContinuation = false,
}: {
  owner: ActiveNamespace;
  original: ThumbnailOriginal;
  enabled: boolean;
  /** Only the recording form's already verified, settled local continuation. */
  localContinuation?: boolean;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () =>
      (localContinuation
        ? installationRuntime.captureLocal(owner)
        : installationRuntime.capture(owner)
      )?.generation ?? -1,
    () => -1,
  );
  const source = JSON.stringify(thumbnailSource(original));
  const key = `${bindingKey(owner)}:${generation}:${localContinuation}:${source}`;
  const [intersection, setIntersection] = useState({ key: "", visible: false });
  const [image, setImage] = useState<{
    key: string;
    url: string | null;
    issue?: "original" | "display";
  }>({ key: "", url: null });
  const release = useRef<(() => void) | null>(null);
  const visible = intersection.key === key && intersection.visible;
  const photo = original.mime_type.startsWith("image/");
  useEffect(() => {
    const element = host.current;
    if (!element || !enabled || generation < 0 || !window.IntersectionObserver) return;
    let live = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (live) setIntersection({ key, visible: entry.isIntersecting });
    });
    observer.observe(element);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [key, enabled, generation]);
  useEffect(() => {
    if (!enabled || generation < 0 || !visible) return;
    let live = true;
    let url: string | null = null;
    const token = localContinuation
      ? installationRuntime.captureLocal(owner)
      : installationRuntime.capture(owner);
    const current = () =>
      live &&
      !!token &&
      (localContinuation
        ? installationRuntime.isLocalCurrent(token)
        : installationRuntime.isCurrent(token));
    const revoke = () => {
      if (url) {
        URL.revokeObjectURL(url);
        setImage({ key: "", url: null });
      }
      url = null;
    };
    release.current = revoke;
    const stop = installationRuntime.subscribe(() => {
      if (!current()) revoke();
    });
    void readLocalThumbnail(owner, JSON.parse(source), current, localContinuation)
      .then((blob) => {
        if (!current()) return;
        url = URL.createObjectURL(blob);
        setImage({ key, url });
      })
      .catch((error) => {
        if (current())
          setImage({
            key,
            url: null,
            issue:
              error instanceof LocalThumbnailError && error.reason === "original"
                ? "original"
                : "display",
          });
      });
    return () => {
      live = false;
      stop();
      revoke();
      release.current = null;
    };
  }, [key, source, owner, enabled, generation, visible, localContinuation]);
  const url = enabled && generation >= 0 && visible && image.key === key ? image.url : null;
  return (
    <span
      ref={host}
      className="flex shrink-0 flex-col items-center gap-1"
      data-testid="vault-media-preview"
    >
      {generation < 0 ? (
        <span className="text-xs">縮小表示は本人確認後</span>
      ) : !photo && !url ? (
        <span
          role="img"
          aria-label="動画"
          className="flex h-20 w-24 items-center justify-center rounded bg-current/5 text-3xl"
        >
          ▶
        </span>
      ) : url ? (
        // A transient display derivative only; no image optimizer or original replacement.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={photo ? "写真の縮小表示" : "動画の縮小表示"}
          width={96}
          height={80}
          className="h-20 w-24 rounded object-contain"
          onError={() => {
            release.current?.();
            setImage({ key, url: null, issue: "display" });
          }}
        />
      ) : (
        <span className="flex min-h-20 w-24 items-center justify-center rounded bg-current/5 p-1 text-center text-xs">
          {!enabled ? "保管・照合確認後に表示" : image.key === key ? "縮小表示不可" : "写真"}
        </span>
      )}
      {enabled && generation >= 0 && visible && image.key === key && image.issue ? (
        <span className="max-w-48 text-xs" role={image.issue === "original" ? "alert" : "status"}>
          {image.issue === "original"
            ? "原本の読取り・照合を確認できません。縮小表示を停止しています。"
            : "画像表示を作れません。原本の保存・同期結果は変更していません。"}
        </span>
      ) : null}
      {generation >= 0 ? (
        <span className="text-xs">
          {photo ? "写真" : "動画"} · {(original.size_bytes / 1024 / 1024).toFixed(2)}MiB
        </span>
      ) : null}
    </span>
  );
}
