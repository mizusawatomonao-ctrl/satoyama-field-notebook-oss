/**
 * Route classification shared by proxy.ts (coarse redirects) and the DAL.
 * Everything not listed here requires a signed-in user.
 */
const PUBLIC_PATHS = ["/login", "/~offline", "/manifest.webmanifest", "/sw.js"] as const;
const PUBLIC_PREFIXES = ["/auth/", "/icons/", "/swe-worker-"] as const;

export function isPublicPath(pathname: string): boolean {
  if ((PUBLIC_PATHS as readonly string[]).includes(pathname)) return true;
  return PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export const LOGIN_PATH = "/login";
export const HOME_PATH = "/";
