export const PHOTO_DISPLAY_COOKIE = "satoyama-photo-display";
export const PHOTO_DISPLAY_MODES = ["off", "representative", "all"] as const;
export type PhotoDisplayMode = (typeof PHOTO_DISPLAY_MODES)[number];

/** Missing and unknown values take the network-safe default; legacy `on` keeps its old meaning. */
export function photoDisplayMode(cookieValue: string | undefined): PhotoDisplayMode {
  if (cookieValue === "on") return "all";
  if (cookieValue === "representative" || cookieValue === "all") return cookieValue;
  return "off";
}

/** A benign, browser-local cookie that the server can read before it renders media. */
export function photoDisplayCookie(mode: PhotoDisplayMode): string {
  return `${PHOTO_DISPLAY_COOKIE}=${mode}; Path=/; Max-Age=31536000; SameSite=Lax`;
}
