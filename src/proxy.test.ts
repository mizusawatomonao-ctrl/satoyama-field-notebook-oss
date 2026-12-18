import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { applyProtectedCacheHeaders, proxy } from "./proxy";

vi.mock("server-only", () => ({}));

afterEach(() => vi.unstubAllEnvs());

it.each([undefined, "false", "TRUE", "1", " true "])(
  "photo trial stays OFF for setting %s despite client override attempts",
  async (setting) => {
    vi.stubEnv("PHOTO_CUSTODY_TRIAL_ENABLED", setting);
    vi.stubEnv("NEXT_PUBLIC_PHOTO_CUSTODY_TRIAL_ENABLED", "true");
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      for (const path of ["/my/photos", "/my/photos/nested"]) {
        for (const headers of [{}, { RSC: "1" }] as Record<string, string>[]) {
          const response = await proxy(
            new NextRequest(`https://app.test${path}?PHOTO_CUSTODY_TRIAL_ENABLED=true`, {
              headers,
            }),
          );
          expect(response.status).toBe(404);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(response.headers.has("location")).toBe(false);
        }
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  },
);

it.each(["/dev/local-photos", "/dev/local-photos/", "/dev/local-photos/nested?_rsc=test"])(
  "LF-E0 is a server-side 404 in Production before any auth/network call: %s",
  async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    const fetch = vi.spyOn(globalThis, "fetch");
    const response = await proxy(new NextRequest(`https://app.test${path}`));
    expect(response.status).toBe(404);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  },
);

describe("protected HTTP cache headers", () => {
  it("marks protected HTML/RSC/server-action responses private and no-store", () => {
    for (const path of ["/", "/surveys/id", "/observations/id/edit"]) {
      const response = applyProtectedCacheHeaders(NextResponse.next(), path);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("pragma")).toBe("no-cache");
    }
  });

  it("does not make public PWA assets private", () => {
    for (const path of ["/login", "/~offline", "/manifest.webmanifest", "/icons/icon-192.png"]) {
      const response = applyProtectedCacheHeaders(NextResponse.next(), path);
      expect(response.headers.has("cache-control")).toBe(false);
    }
  });
});

it("Media gateway uses its own bearer verification without cookie refresh or login redirect", async () => {
  const response = await proxy(
    new NextRequest(
      "https://app.test/api/media/10000000-0000-4000-8000-000000000001/delivery?class=original",
    ),
  );
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.headers.has("location")).toBe(false);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

it.each(["/api/media/native-v2", "/api/media/original-custody", "/api/media/owner-preview"])(
  "uses the bearer verification for %s without cookie refresh or login redirect",
  async (path) => {
    const response = await proxy(new NextRequest(`https://app.test${path}`));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  },
);
