import type { FilenameTimeBasis } from "./types";

/**
 * Filename → capture-time candidate. Patterns are data, not schema: the DB only
 * stores the pattern id and the raw digits, so adding a vendor never needs a
 * migration. `basis` says whether the digits are the device's local wall clock
 * or UTC (Pixel `PXL_` names are UTC).
 */
export interface FilenamePattern {
  id: string;
  /** Capture groups in order: y, mo, d, h, mi, s. */
  regex: RegExp;
  basis: FilenameTimeBasis;
}

export const FILENAME_PATTERNS: readonly FilenamePattern[] = [
  {
    id: "img_yyyymmddhhmmss", // OPPO / OnePlus / some Xiaomi: IMG20260823100039.jpg
    regex: /^IMG(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/i,
    basis: "local",
  },
  {
    id: "img_yyyymmdd_hhmmss", // Samsung / many Android: IMG_20260823_100039.jpg, VID_...
    regex: /^(?:IMG|VID|PANO)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/i,
    basis: "local",
  },
  {
    id: "pxl_yyyymmdd_hhmmss_utc", // Google Pixel: PXL_20260823_010039123.jpg (UTC)
    regex: /^PXL_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\d{3}/i,
    basis: "utc",
  },
  {
    id: "yyyymmdd_hhmmss", // 20260823_100039.jpg
    regex: /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/,
    basis: "local",
  },
  {
    id: "yyyy-mm-dd_hh.mm.ss", // 2026-08-23 10.00.39.jpg / 2026-08-23_10-00-39.jpg
    regex: /^(\d{4})-(\d{2})-(\d{2})[ _T](\d{2})[.:-](\d{2})[.:-](\d{2})/,
    basis: "local",
  },
  {
    id: "screenshot_yyyymmdd-hhmmss", // Android: Screenshot_20260908-093412.png
    regex: /^Screenshot_(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/i,
    basis: "local",
  },
];

export interface FilenameDatetime {
  pattern: string;
  basis: FilenameTimeBasis;
  /** Digits as found, e.g. "20260823100039". */
  raw: string;
  /** "YYYY-MM-DDTHH:mm:ss" wall clock (local or UTC per basis). */
  wall: string;
}

function valid(y: number, mo: number, d: number, h: number, mi: number, s: number): boolean {
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (h > 23 || mi > 59 || s > 59) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

export function parseFilenameDatetime(
  filename: string | null | undefined,
): FilenameDatetime | null {
  if (!filename) return null;
  const base = filename.split(/[\\/]/).pop() ?? filename;
  for (const p of FILENAME_PATTERNS) {
    const m = p.regex.exec(base);
    if (!m) continue;
    const [, y, mo, d, h, mi, s = "00"] = m;
    const n = [y, mo, d, h, mi, s].map(Number);
    if (!valid(n[0], n[1], n[2], n[3], n[4], n[5])) continue;
    return {
      pattern: p.id,
      basis: p.basis,
      raw: `${y}${mo}${d}${h}${mi}${s}`,
      wall: `${y}-${mo}-${d}T${h}:${mi}:${s}`,
    };
  }
  return null;
}
