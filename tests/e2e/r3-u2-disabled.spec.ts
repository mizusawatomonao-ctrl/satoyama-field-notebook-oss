import { expect, test } from "@playwright/test";

test("R3-U2 reservation, reconciliation and finalization remain OFF in the built app", async ({
  request,
}) => {
  for (const action of ["reserve", "reconcile", "finalize"]) {
    const r = await request.post("/api/media/native-v2", { data: { action } });
    expect(r.status()).toBe(404);
    expect((await r.body()).byteLength).toBe(0);
    expect(r.headers()["cache-control"]).toContain("private");
    expect(r.headers()["cache-control"]).toContain("no-store");
  }
});
