/**
 * Time helpers with no server-zone dependency.
 * Instants are ISO 8601 UTC strings (what Postgres timestamptz round-trips);
 * wall-clock values are the "YYYY-MM-DDTHH:mm" strings that
 * <input type="datetime-local"> produces, interpreted in an explicit IANA zone.
 */

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Offset (minutes east of UTC) of `zone` at the given instant. */
function offsetMinutes(instant: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/**
 * Convert a wall-clock value entered in `zone` to a UTC instant.
 * Returns null for malformed input or an unknown zone.
 */
export function wallTimeToInstant(wall: string, zone: string): Date | null {
  const m = WALL_RE.exec(wall);
  if (!m || !isValidTimeZone(zone)) return null;
  const [, y, mo, d, h, mi, s] = m;
  const naive = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s ?? 0),
  );
  if (Number.isNaN(naive)) return null;
  // Date.UTC silently normalizes out-of-range fields (month 13 → next year); reject those.
  const check = new Date(naive);
  if (
    check.getUTCFullYear() !== Number(y) ||
    check.getUTCMonth() !== Number(mo) - 1 ||
    check.getUTCDate() !== Number(d) ||
    check.getUTCHours() !== Number(h) ||
    check.getUTCMinutes() !== Number(mi)
  ) {
    return null;
  }
  // Two-pass correction handles DST transitions well enough for field use.
  let guess = naive - offsetMinutes(new Date(naive), zone) * 60_000;
  guess = naive - offsetMinutes(new Date(guess), zone) * 60_000;
  const result = new Date(guess);
  return Number.isNaN(result.getTime()) ? null : result;
}

/** Wall-clock "YYYY-MM-DDTHH:mm[:ss]" of an instant in `zone` (for datetime-local inputs). */
export function instantToWallTime(
  instant: Date | string,
  zone: string,
  withSeconds = false,
): string {
  const date = typeof instant === "string" ? new Date(instant) : instant;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const base = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  return withSeconds ? `${base}:${get("second")}` : base;
}

/** Human display, e.g. "2026-09-08 09:00 (Asia/Tokyo)". */
export function formatInstant(
  instant: Date | string,
  zone: string,
  withZone = true,
  withSeconds = false,
): string {
  const wall = instantToWallTime(instant, zone, withSeconds).replace("T", " ");
  return withZone ? `${wall} (${zone})` : wall;
}
