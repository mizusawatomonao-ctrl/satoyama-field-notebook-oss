import type { SignedMedia } from "@/lib/media/signed";
import Link from "next/link";
import { CAPTURE_TIME_SOURCE_LABELS, evidenceKindLabel } from "@/lib/media/metadata/labels";
import type { MediaMetadataExtractionRow } from "@/lib/supabase/database.types";
import { formatInstant } from "@/lib/time/zoned";
import { formatBytes } from "@/lib/media/validate";
import type { PhotoDisplayMode } from "@/lib/media/photo-display-preference";

/**
 * Original media, their machine-extracted evidence and supporting evidence,
 * shown side by side but never merged: extraction rows are what the file said,
 * captured_at is what the importer confirmed, observed_at (on the observation)
 * is what is accepted now.
 */
export function EvidencePanel({
  originals,
  evidence,
  extractions,
  timeZone,
  photoDisplayMode = "off",
  showPhotoHref,
}: {
  originals: SignedMedia[];
  evidence: SignedMedia[];
  extractions: MediaMetadataExtractionRow[];
  timeZone: string;
  photoDisplayMode?: PhotoDisplayMode;
  showPhotoHref?: string;
}) {
  if (originals.length === 0 && evidence.length === 0) return null;
  const byMedia = new Map<string, MediaMetadataExtractionRow[]>();
  for (const x of extractions)
    byMedia.set(x.media_asset_id, [...(byMedia.get(x.media_asset_id) ?? []), x]);

  return (
    <div className="flex flex-col gap-3 text-sm" data-testid="evidence-panel">
      {originals.map((m, i) => (
        <div key={m.id} className="rounded-md border border-current/15 p-3">
          <p className="font-medium">
            原本 {i + 1}: {m.original_filename ?? m.media_type} ・ {formatBytes(m.file_size_bytes)}
            {m.width ? ` ・ ${m.width}×${m.height}` : ""}
          </p>
          <p className="text-xs">
            取り込み時に確認した撮影時刻:{" "}
            {m.captured_at
              ? `${formatInstant(m.captured_at, timeZone, true, true)}（${m.captured_at_source ? CAPTURE_TIME_SOURCE_LABELS[m.captured_at_source] : ""}）`
              : "確認していない／不明"}
          </p>
          {(byMedia.get(m.id) ?? []).map((x) => (
            <dl
              key={x.id}
              className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs opacity-80"
            >
              <dt>抽出</dt>
              <dd>
                {x.extractor} {x.extractor_version} ・{" "}
                {formatInstant(x.extracted_at, timeZone, false)}
              </dd>
              <dt>EXIF 日時</dt>
              <dd>
                {x.datetime_original_raw ?? "なし"}
                {x.offset_time_original_raw
                  ? ` ${x.offset_time_original_raw}`
                  : x.datetime_original_raw
                    ? "（タイムゾーンなし）"
                    : ""}
              </dd>
              <dt>EXIF 位置</dt>
              <dd>
                {x.gps_latitude !== null && x.gps_longitude !== null
                  ? `${x.gps_latitude.toFixed(5)}, ${x.gps_longitude.toFixed(5)}${x.gps_altitude_m !== null ? ` (高度 ${Math.round(x.gps_altitude_m)} m)` : ""}`
                  : "なし"}
              </dd>
              <dt>機器</dt>
              <dd>
                {[x.make, x.model].filter(Boolean).join(" ") || "不明"}
                {x.focal_length_mm ? ` ・ ${x.focal_length_mm} mm` : ""}
                {x.f_number ? ` ・ f/${x.f_number}` : ""}
              </dd>
              <dt>ファイル名</dt>
              <dd>
                {x.filename_datetime_raw
                  ? `${x.filename_datetime_raw}（${x.filename_pattern}, ${x.filename_time_basis}）`
                  : "日時パターンなし"}
              </dd>
              <dt>ファイル更新</dt>
              <dd>
                {x.file_last_modified
                  ? formatInstant(x.file_last_modified, timeZone, true, true)
                  : "不明"}
                （弱い証拠）
              </dd>
              {x.checksum_sha256 ? (
                <>
                  <dt>SHA-256</dt>
                  <dd className="truncate">{x.checksum_sha256.slice(0, 16)}…</dd>
                </>
              ) : null}
            </dl>
          ))}
        </div>
      ))}
      {evidence.length > 0 ? (
        <div className="rounded-md border border-current/15 p-3">
          <p className="font-medium">補助証拠（撮影時刻の根拠としては自動採用されません）</p>
          <ul className="mt-2 flex flex-col gap-2">
            {evidence.map((e) => (
              <li key={e.id} className="text-xs">
                <span className="block">
                  {evidenceKindLabel(e.evidence_kind)} ・ {e.original_filename ?? "screenshot"}
                  {e.source_media_asset_id
                    ? ` ・ 原本 ${originals.findIndex((o) => o.id === e.source_media_asset_id) + 1 || "?"} の補助`
                    : ""}
                </span>
                {e.signed_url ? (
                  // eslint-disable-next-line @next/next/no-img-element -- signed, expiring URL
                  <img
                    src={e.signed_url}
                    alt=""
                    className="mt-1 max-h-64 rounded border border-current/15"
                    loading="lazy"
                  />
                ) : photoDisplayMode !== "all" &&
                  e.media_type === "image" &&
                  e.upload_status === "uploaded" &&
                  showPhotoHref ? (
                  <Link href={`${showPhotoHref}${e.id}`} prefetch={false} className="text-accent">
                    写真を表示
                  </Link>
                ) : (
                  <span className="opacity-70">（アップロード待ち）</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
