"use client";

import { useMemo, useState } from "react";
import type { SignedMedia } from "@/lib/media/signed";
import Link from "next/link";
import { CAPTURE_TIME_SOURCE_LABELS } from "@/lib/media/metadata/labels";
import { formatBytes } from "@/lib/media/validate";
import { formatInstant } from "@/lib/time/zoned";
import type { PhotoDisplayMode } from "@/lib/media/photo-display-preference";
import { resolveAdditionalPhotos } from "@/lib/media/display-actions";

/** Renders signed display images (derivatives when available) or pending placeholders. */
export function MediaGallery({
  media,
  compact = false,
  timeZone = "Asia/Tokyo",
  photoDisplayMode = "off",
  showPhotoHref,
  additionalPhotoKind,
}: {
  media: SignedMedia[];
  compact?: boolean;
  timeZone?: string;
  photoDisplayMode?: PhotoDisplayMode;
  /** Prefix ending in `=` for an explicit, one-photo server render request. */
  showPhotoHref?: string;
  additionalPhotoKind?: "thumbnail" | "preview";
}) {
  const [additionalMedia, setAdditionalMedia] = useState<SignedMedia[]>([]);
  const [clientExpanded, setClientExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const resolvedAdditionalById = useMemo(
    () => new Map(additionalMedia.map((item) => [item.id, item])),
    [additionalMedia],
  );
  const combinedMedia = mergeResolvedMedia(media, resolvedAdditionalById);
  const photos = combinedMedia.filter((item) => item.media_type === "image");
  const expanded = photoDisplayMode === "all" || clientExpanded;
  const visibleMedia =
    photoDisplayMode === "all"
      ? combinedMedia
      : clientExpanded
        ? photos
        : combinedMedia.filter((item) => item.signed_url !== null);
  const visiblePhotoCount = visibleMedia.filter(
    (item) => item.media_type === "image" && item.signed_url,
  ).length;

  if (photos.length === 0 && visibleMedia.length === 0) return null;
  if (!expanded && visiblePhotoCount === 0) {
    return (
      <PhotoSummary
        count={photos.length}
        href={showPhotoHref && photos[0] ? `${showPhotoHref}${photos[0].id}` : undefined}
      />
    );
  }

  const morePhotos = expanded ? 0 : Math.max(0, photos.length - visiblePhotoCount);
  if (compact) {
    return (
      <div className="mt-2">
        <div className="flex gap-2 overflow-x-auto">
          {visibleMedia.map((m) => (
            <div
              key={m.id}
              className="h-16 w-16 shrink-0 overflow-hidden rounded-md border border-current/15 bg-current/5"
            >
              {m.signed_url && m.media_type === "image" ? (
                // eslint-disable-next-line @next/next/no-img-element -- signed, expiring URL; not optimizable
                <img
                  src={m.signed_url}
                  alt=""
                  className="h-full w-full object-cover"
                  loading="lazy"
                  width={m.display_width ?? undefined}
                  height={m.display_height ?? undefined}
                />
              ) : (
                <MediaPlaceholder media={m} compact />
              )}
            </div>
          ))}
        </div>
        <MorePhotosButton
          count={morePhotos}
          loading={loading}
          onClick={() => void loadAdditionalPhotos()}
        />
        {loadError ? <p className="mt-1 text-xs text-red-700">{loadError}</p> : null}
      </div>
    );
  }
  return (
    <div>
      <ul className="flex flex-col gap-3">
        {visibleMedia.map((m) => (
          <li key={m.id} className="overflow-hidden rounded-md border border-current/15">
            {m.signed_url && m.media_type === "image" ? (
              // eslint-disable-next-line @next/next/no-img-element -- signed, expiring URL; not optimizable
              <img
                src={m.signed_url}
                alt={m.original_filename ?? "写真"}
                className="w-full"
                loading="lazy"
                width={m.display_width ?? undefined}
                height={m.display_height ?? undefined}
                style={
                  m.display_width && m.display_height
                    ? { aspectRatio: `${m.display_width} / ${m.display_height}` }
                    : undefined
                }
              />
            ) : m.signed_url && m.media_type === "video" ? (
              <video
                src={m.signed_url}
                controls
                playsInline
                preload="metadata"
                className="w-full"
              />
            ) : (
              <MediaPlaceholder media={m} />
            )}
            <p className="px-3 py-2 text-xs opacity-60">
              {m.original_filename ?? m.media_type} ・ {formatBytes(m.file_size_bytes)}
              {m.captured_at
                ? ` ・ 撮影時刻 ${formatInstant(m.captured_at, timeZone, false)}（${m.captured_at_source ? CAPTURE_TIME_SOURCE_LABELS[m.captured_at_source] : ""}）`
                : ""}
            </p>
          </li>
        ))}
      </ul>
      <MorePhotosButton
        count={morePhotos}
        loading={loading}
        onClick={() => void loadAdditionalPhotos()}
      />
      {loadError ? <p className="mt-1 text-xs text-red-700">{loadError}</p> : null}
    </div>
  );

  async function loadAdditionalPhotos() {
    const observationId = photos.find((item) => item.observation_id)?.observation_id;
    const assetIds = additionalPhotoAssetIds(photos);
    if (!observationId || !additionalPhotoKind || assetIds.length === 0) return;

    setLoading(true);
    setLoadError(undefined);
    try {
      const result = await resolveAdditionalPhotos({
        observationId,
        assetIds,
        preferredDerivative: additionalPhotoKind,
      });
      if (!result.ok) {
        setLoadError(result.message);
        return;
      }
      setAdditionalMedia(result.media);
      setClientExpanded(true);
    } catch {
      setLoadError("写真を読み込めませんでした。");
    } finally {
      setLoading(false);
    }
  }
}

function PhotoSummary({ count, href }: { count: number; href?: string }) {
  if (count === 0) return null;
  return (
    <p className="mt-1 text-xs opacity-70" data-testid="photo-summary">
      写真 {count}枚
      {href ? (
        <>
          {" ・ "}
          <Link href={href} prefetch={false} className="text-accent">
            {count === 1 ? "表示" : "代表写真を見る"}
          </Link>
        </>
      ) : null}
    </p>
  );
}

function MorePhotosButton({
  count,
  loading,
  onClick,
}: {
  count: number;
  loading: boolean;
  onClick: () => void;
}) {
  if (count === 0) return null;
  return (
    <p className="mt-1 text-xs">
      <button type="button" className="text-accent" disabled={loading} onClick={onClick}>
        {loading ? "写真を読み込み中…" : `他の写真を見る（+${count}）`}
      </button>
    </p>
  );
}

/** Only unsigned photos are sent to the incremental resolver. */
export function additionalPhotoAssetIds(media: SignedMedia[]): string[] {
  return media
    .filter((item) => item.media_type === "image" && item.signed_url === null)
    .map((item) => item.id);
}

/** Preserve already-rendered objects and URLs while replacing only newly resolved media. */
export function mergeResolvedMedia(
  media: SignedMedia[],
  resolvedById: ReadonlyMap<string, SignedMedia>,
): SignedMedia[] {
  return media.map((item) => resolvedById.get(item.id) ?? item);
}

function MediaPlaceholder({ media, compact = false }: { media: SignedMedia; compact?: boolean }) {
  const text =
    media.upload_status === "pending"
      ? "アップロード待ち"
      : media.upload_status === "failed"
        ? "アップロード失敗"
        : media.media_type === "video"
          ? "動画"
          : "写真";
  return (
    <span
      className={
        compact
          ? "flex h-full w-full items-center justify-center text-xs opacity-70"
          : "block p-3 text-sm opacity-70"
      }
    >
      {text}
    </span>
  );
}
