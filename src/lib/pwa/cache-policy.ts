export type CacheRouteDecision = "cache-public-static" | "network-only";

export interface CacheRequestShape {
  sameOrigin: boolean;
  pathname: string;
  method: string;
  mode: string;
  destination: string;
  hasRscHeader: boolean;
}

const PUBLIC_STATIC_PATH =
  /^(?:\/_next\/static\/|\/icons\/|\/manifest\.webmanifest$|\/favicon\.ico$|\/~offline$)/;

/** Explicit allowlist: everything not known-public/static is private NetworkOnly. */
export function cacheRouteDecision(request: CacheRequestShape): CacheRouteDecision {
  if (
    request.sameOrigin &&
    request.method === "GET" &&
    !request.hasRscHeader &&
    request.mode !== "navigate" &&
    request.destination !== "document" &&
    PUBLIC_STATIC_PATH.test(request.pathname)
  ) {
    return "cache-public-static";
  }
  return "network-only";
}

export const LEGACY_PRIVATE_RUNTIME_CACHE_NAMES = new Set([
  "pages",
  "pages-rsc",
  "pages-rsc-prefetch",
  "next-data",
  "apis",
  "others",
  "cross-origin",
]);

export function shouldDeleteLegacyPrivateCache(name: string): boolean {
  return LEGACY_PRIVATE_RUNTIME_CACHE_NAMES.has(name);
}
