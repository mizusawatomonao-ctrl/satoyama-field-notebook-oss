import { expect, test } from "@playwright/test";

test("M4-B gateway remains default-disabled with private zero-body HTTP responses", async ({
  request,
}) => {
  const route = "/api/media/10000000-0000-4000-8000-000000000001/delivery?class=original";
  for (const headers of [{}, { Range: "bytes=0-99" }] as Record<string, string>[]) {
    const r = await request.get(route, { headers });
    expect(r.status()).toBe(404);
    expect((await r.body()).byteLength).toBe(0);
    expect(r.headers()["cache-control"]).toContain("private");
    expect(r.headers()["cache-control"]).toContain("no-store");
  }
  const head = await request.head(route);
  expect(head.status()).toBe(405);
});
