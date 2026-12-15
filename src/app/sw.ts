import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { CacheFirst, NetworkOnly, Serwist } from "serwist";
import { cacheRouteDecision, shouldDeleteLegacyPrivateCache } from "@/lib/pwa/cache-policy";

/**
 * Service worker (built by @serwist/next into public/sw.js at `next build`).
 *  - precaches the app shell (static assets, the offline page);
 *  - authenticated/private pages, RSC, API and signed media are NetworkOnly;
 *  - only the public offline shell and safe static assets are cacheable;
 *  - falls back to /~offline for uncached navigations.
 * No Background Sync API: the Field Queue syncs from the page itself.
 * Signed media URLs are never cached by the worker.
 */
declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    {
      matcher: ({ url, request, sameOrigin }) =>
        cacheRouteDecision({
          sameOrigin,
          pathname: url.pathname,
          method: request.method,
          mode: request.mode,
          destination: request.destination,
          hasRscHeader: request.headers.has("rsc"),
        }) === "cache-public-static",
      handler: new CacheFirst({ cacheName: "pr4-public-static" }),
    },
    {
      // Default-deny cache boundary for HTML, RSC, API/actions and media.
      matcher: () => true,
      handler: new NetworkOnly(),
    },
  ],
  fallbacks: {
    entries: [
      {
        url: "/~offline",
        matcher({ request }) {
          return request.destination === "document";
        },
      },
    ],
  },
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names.filter(shouldDeleteLegacyPrivateCache).map((name) => caches.delete(name)),
        ).then(() => undefined),
      ),
  );
});

serwist.addEventListeners();
