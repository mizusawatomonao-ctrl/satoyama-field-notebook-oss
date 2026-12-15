import { wallTimeToInstant } from "@/lib/time/zoned";
import type { ExtractedMetadata } from "./types";

/**
 * Capture-time candidates for ONE media file, derived from extracted evidence.
 * Strength is a display category, never a probability, and is not stored.
 *  - strong:   an instant is fully determined (EXIF with offset, UTC-based filename)
 *  - moderate: wall clock known, zone must be confirmed by a human
 *  - weak:     filesystem time (download/copy/restore time is likely); never auto-selected
 */
export type CandidateStrength = "strong" | "moderate" | "weak";
export type CandidateSource = "exif" | "exif_assumed_zone" | "filename" | "file_time";

export interface TimeCandidate {
  id: CandidateSource;
  strength: CandidateStrength;
  /** ISO instant when determinable without assumptions; otherwise null. */
  instant: string | null;
  /** "YYYY-MM-DDTHH:mm:ss" wall clock when the instant needs a zone. */
  wall: string | null;
  /** Offset string from EXIF ("+09:00") when present. */
  offset: string | null;
  needsZone: boolean;
  label: string;
  detail: string;
}

const EXIF_DT = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const OFFSET = /^([+-])(\d{2}):(\d{2})$/;

/** "2026:08:23 10:00:39" → "2026-08-23T10:00:39" */
export function exifDateTimeToWall(raw: string | null): string | null {
  if (!raw) return null;
  const m = EXIF_DT.exec(raw.trim());
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
}

export function offsetToMinutes(offset: string | null): number | null {
  if (!offset) return null;
  const m = OFFSET.exec(offset.trim());
  if (!m) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  if (Number(m[2]) > 14 || Number(m[3]) > 59) return null;
  return m[1] === "-" ? -minutes : minutes;
}

function wallPlusOffsetToInstant(wall: string, offsetMinutes: number): string | null {
  const [date, time] = wall.split("T");
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi, s] = time.split(":").map(Number);
  const utc = Date.UTC(y, mo - 1, d, h, mi, s) - offsetMinutes * 60_000;
  return Number.isNaN(utc) ? null : new Date(utc).toISOString();
}

export function buildTimeCandidates(meta: ExtractedMetadata): TimeCandidate[] {
  const out: TimeCandidate[] = [];
  const exifWall = exifDateTimeToWall(meta.datetime_original_raw);
  if (exifWall) {
    const offsetMinutes = offsetToMinutes(meta.offset_time_original_raw);
    if (offsetMinutes !== null) {
      out.push({
        id: "exif",
        strength: "strong",
        instant: wallPlusOffsetToInstant(exifWall, offsetMinutes),
        wall: exifWall,
        offset: meta.offset_time_original_raw,
        needsZone: false,
        label: "EXIF 撮影日時（タイムゾーン付き）",
        detail: `${meta.datetime_original_raw} ${meta.offset_time_original_raw}`,
      });
    } else {
      out.push({
        id: "exif_assumed_zone",
        strength: "moderate",
        instant: null,
        wall: exifWall,
        offset: null,
        needsZone: true,
        label: "EXIF 撮影日時（タイムゾーンなし）",
        detail: `${meta.datetime_original_raw} ― どのタイムゾーンで撮影したか確認が必要`,
      });
    }
  }
  if (meta.filename_datetime_raw && meta.filename_pattern) {
    const raw = meta.filename_datetime_raw;
    const wall = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}`;
    const utc = meta.filename_time_basis === "utc";
    out.push({
      id: "filename",
      strength: utc ? "strong" : "moderate",
      instant: utc ? wallPlusOffsetToInstant(wall, 0) : null,
      wall,
      offset: utc ? "+00:00" : null,
      needsZone: !utc,
      label: `ファイル名の日時（${meta.filename_pattern}）`,
      detail: utc ? `${raw}（UTC 基準の命名規則）` : `${raw}（端末のローカル時刻と推定）`,
    });
  }
  if (meta.file_last_modified) {
    out.push({
      id: "file_time",
      strength: "weak",
      instant: meta.file_last_modified,
      wall: null,
      offset: null,
      needsZone: false,
      label: "ファイルの更新時刻",
      detail: "ダウンロード・コピー・復元の時刻の可能性があります（自動採用しません）",
    });
  }
  return out;
}

/** Resolve a candidate to an instant, applying `zone` (IANA) only when needed. */
export function resolveCandidateInstant(candidate: TimeCandidate, zone: string): string | null {
  if (candidate.instant) return candidate.instant;
  if (!candidate.wall) return null;
  return wallTimeToInstant(candidate.wall, zone)?.toISOString() ?? null;
}

/** The candidate the UI may preselect: strong first, then moderate; never weak. */
export function defaultCandidate(candidates: TimeCandidate[]): TimeCandidate | null {
  return (
    candidates.find((c) => c.strength === "strong") ??
    candidates.find((c) => c.strength === "moderate") ??
    null
  );
}

export type Agreement =
  "single" | "same_minute" | "within_hour" | "same_day" | "different_days" | "mixed";

/**
 * Compare the resolved instants of several media (one instant per media, null
 * when a media has no usable candidate). Used to decide whether the observation
 * time can be proposed or must be explicitly chosen by the user.
 */
export function compareInstants(instants: (string | null)[]): Agreement {
  const known = instants.filter((i): i is string => !!i).map((i) => new Date(i).getTime());
  if (instants.some((i) => !i) && known.length > 0) return "mixed";
  if (known.length <= 1) return "single";
  const min = Math.min(...known);
  const max = Math.max(...known);
  const span = max - min;
  if (span < 60_000) return "same_minute";
  if (span < 60 * 60_000) return "within_hour";
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  return day(min) === day(max) ? "same_day" : "different_days";
}
