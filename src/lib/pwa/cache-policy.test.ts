import { describe, expect, it } from "vitest";
import { cacheRouteDecision, shouldDeleteLegacyPrivateCache } from "./cache-policy";

const base = {
  sameOrigin: true,
  pathname: "/surveys/private",
  method: "GET",
  mode: "cors",
  destination: "",
  hasRscHeader: false,
};

describe("PR4 Service Worker cache boundary", () => {
  it("uses NetworkOnly for navigation, RSC, API/actions and signed Storage media", () => {
    expect(cacheRouteDecision({ ...base, mode: "navigate", destination: "document" })).toBe(
      "network-only",
    );
    expect(cacheRouteDecision({ ...base, hasRscHeader: true })).toBe("network-only");
    expect(cacheRouteDecision({ ...base, pathname: "/api/private" })).toBe("network-only");
    expect(cacheRouteDecision({ ...base, pathname: "/storage/v1/object/sign/media/x" })).toBe(
      "network-only",
    );
    expect(cacheRouteDecision({ ...base, method: "POST" })).toBe("network-only");
  });

  it("allows only public shell/static assets into shared Cache Storage", () => {
    expect(cacheRouteDecision({ ...base, pathname: "/_next/static/chunks/app.js" })).toBe(
      "cache-public-static",
    );
    expect(cacheRouteDecision({ ...base, pathname: "/icons/icon-192.png" })).toBe(
      "cache-public-static",
    );
    expect(cacheRouteDecision({ ...base, pathname: "/~offline" })).toBe("cache-public-static");
  });

  it("removes old private runtime caches without targeting current precache/static caches", () => {
    for (const name of [
      "pages",
      "pages-rsc",
      "pages-rsc-prefetch",
      "next-data",
      "apis",
      "others",
    ]) {
      expect(shouldDeleteLegacyPrivateCache(name)).toBe(true);
    }
    expect(shouldDeleteLegacyPrivateCache("serwist-precache-v2-scope")).toBe(false);
    expect(shouldDeleteLegacyPrivateCache("pr4-public-static")).toBe(false);
    expect(shouldDeleteLegacyPrivateCache("next-static-js-assets")).toBe(false);
  });
});
