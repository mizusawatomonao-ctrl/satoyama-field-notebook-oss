import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const verify = vi.hoisted(() => vi.fn());
vi.mock("@/lib/media/native-v2/identity", () => ({ createUploadIdentityVerifier: () => verify }));
import { GET } from "./route";

const fullBinding = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
  "00000000-0000-4000-8000-000000000004",
  1,
  "permanent",
] as const;
const anchor = createHash("sha256")
  .update(JSON.stringify(["owner-discard-test-scope-v1", fullBinding.join(":")]))
  .digest("hex");
const identity = {
  subject: "00000000-0000-4000-8000-000000000009",
  anonymous: false,
  authSessionId: "00000000-0000-4000-8000-000000000010",
  binding: JSON.stringify(fullBinding),
};
const request = (site = "same-origin") =>
  new Request("https://app.test/api/media/local-original-cleanup", {
    headers: { "sec-fetch-site": site },
  });

beforeEach(() => {
  verify.mockReset();
  verify.mockResolvedValue(identity);
  vi.stubEnv("LOCAL_ORIGINAL_CLEANUP_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_BINDINGS", anchor);
});
afterEach(() => vi.unstubAllEnvs());

test("L3 denies default-off and cross-origin requests without calling identity", async () => {
  expect((await GET(request("cross-site"))).status).toBe(404);
  vi.stubEnv("LOCAL_ORIGINAL_CLEANUP_ENABLED", "");
  expect((await GET(request())).status).toBe(404);
  expect(verify).not.toHaveBeenCalled();
});

test("L3 admits only a verified full owner and device binding with a session", async () => {
  const allowed = await GET(request());
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get("cache-control")).toContain("no-store");
  verify.mockResolvedValueOnce({
    ...identity,
    binding: JSON.stringify(["00000000-0000-4000-8000-000000000011", ...fullBinding.slice(1)]),
  });
  expect((await GET(request())).status).toBe(404);
  verify.mockResolvedValueOnce({ ...identity, authSessionId: undefined });
  expect((await GET(request())).status).toBe(404);
  verify.mockResolvedValueOnce({ ...identity, anonymous: true });
  expect((await GET(request())).status).toBe(404);
  verify.mockRejectedValueOnce(new Error("credential invalid"));
  expect((await GET(request())).status).toBe(404);
});
