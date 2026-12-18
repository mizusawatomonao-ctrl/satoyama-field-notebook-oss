import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
const run = vi.hoisted(() => vi.fn());
const observation = vi.hoisted(() => vi.fn());
const upper = vi.hoisted(() => vi.fn());
vi.mock("@/lib/test-delete/upper-server", () => ({ createUpperCleanupServer: () => upper }));
vi.mock("@/lib/test-delete/owner-server", () => ({ createOwnerDeleteServer: () => run }));
vi.mock("@/lib/test-delete/observation-server", () => ({
  createOwnerObservationDeleteServer: () => observation,
}));
import { POST } from "./route";
import { TestDeleteListError } from "@/lib/test-delete/server";
function request(body: unknown, origin = "https://field.example", host = "field.example") {
  return new Request("http://internal-next/api/test-delete", {
    method: "POST",
    headers: { Origin: origin, Host: host, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TEST_DELETE_UI_ENABLED", "true");
  vi.stubEnv("TEST_DELETE_NO_MEDIA_ENABLED", "true");
  vi.stubEnv("TEST_DELETE_OBSERVATION_ENABLED", "false");
});

test("observation attachment route is default-off and never accepts internal actions or client paths", async () => {
  expect(await (await POST(request({ action: "observation_list" }))).json()).toEqual({
    status: "unavailable",
  });
  expect(observation).not.toHaveBeenCalled();
  vi.stubEnv("TEST_DELETE_OBSERVATION_ENABLED", "true");
  observation.mockResolvedValue({
    status: "listed",
    items: [],
    jobs: [],
    nextCursor: null,
    nextJobsCursor: null,
  });
  expect((await (await POST(request({ action: "observation_list" }))).json()).status).toBe(
    "listed",
  );
  expect(observation).toHaveBeenCalledWith(expect.any(Request), { action: "list" });
  observation.mockClear();
  for (const input of [
    { action: "observation_finalize", jobId: "private" },
    { action: "observation_list", path: "arbitrary" },
  ])
    expect(await (await POST(request(input))).json()).toEqual({ status: "unavailable" });
  expect(observation).not.toHaveBeenCalled();
});
afterEach(() => vi.unstubAllEnvs());
test.each(["TEST_DELETE_UI_ENABLED", "TEST_DELETE_NO_MEDIA_ENABLED"])(
  "%s OFF closes the entire route before Auth/DB",
  async (flag) => {
    vi.stubEnv(flag, "false");
    expect(await (await POST(request({ action: "list" }))).json()).toEqual({
      status: "unavailable",
    });
    expect(run).not.toHaveBeenCalled();
  },
);
test("public same-origin Host is accepted independently of Next's internal URL", async () => {
  run.mockResolvedValueOnce({
    status: "listed",
    items: [],
    jobs: [],
    nextCursor: null,
    nextJobsCursor: null,
  });
  const result = await POST(request({ action: "list" }));
  expect(await result.json()).toEqual({
    status: "listed",
    items: [],
    jobs: [],
    nextCursor: null,
    nextJobsCursor: null,
  });
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(run).toHaveBeenCalledTimes(1);
});
test("cross-origin and privileged internal actions cannot dispatch", async () => {
  expect(await (await POST(request({ action: "list" }, "https://other.example"))).json()).toEqual({
    status: "unavailable",
  });
  expect(
    await (await POST(request({ action: "reconcileInternal", jobId: "private" }))).json(),
  ).toEqual({ status: "unavailable" });
  expect(run).not.toHaveBeenCalled();
});
test("oversized input is rejected before creating any authenticated adapter", async () => {
  const result = await POST(request({ action: "confirm", token: "x".repeat(9000) }));
  expect(await result.json()).toEqual({ status: "unavailable" });
  expect(run).not.toHaveBeenCalled();
});
test("malformed or untyped cursor cannot dispatch or carry hidden scope authority", async () => {
  for (const input of [
    { action: "list", stream: "observations", cursor: { at: "infinity", id: "not-an-id" } },
    {
      action: "list",
      stream: "jobs",
      cursor: {
        at: "2026-11-14T00:00:00Z",
        id: "11111111-1111-4111-8111-111111111111",
        scopeId: "private",
      },
    },
    {
      action: "list",
      cursor: { at: "2026-11-14T00:00:00Z", id: "11111111-1111-4111-8111-111111111111" },
    },
  ]) {
    expect(await (await POST(request(input))).json()).toEqual({ status: "unavailable" });
  }
  expect(run).not.toHaveBeenCalled();
});
test("Auth/target failures share one envelope, HTTP status and no private error text", async () => {
  run.mockRejectedValueOnce(new Error("PRIVATE SQL manifest binding scope"));
  const result = await POST(request({ action: "list" }));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ status: "unavailable" });
});

test("observation list failures report only a fixed server stage and reason", async () => {
  vi.stubEnv("TEST_DELETE_OBSERVATION_ENABLED", "true");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    observation.mockRejectedValueOnce(
      new TestDeleteListError("connection", {
        code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        message: "private connection details",
      }),
    );
    const result = await POST(request({ action: "observation_list" }));
    expect(await result.json()).toEqual({ status: "unavailable" });
    expect(warn.mock.calls).toEqual([
      ["test_delete_observation_list_unavailable", { stage: "connection", reason: "tls" }],
    ]);
  } finally {
    warn.mockRestore();
  }
});

test("upper cleanup accepts a strict typed target and requires explicit unused confirmation", async () => {
  const data = {
    scope: "upper",
    kind: "survey",
    targetId: "11111111-1111-4111-8111-111111111111",
    requestId: "22222222-2222-4222-8222-222222222222",
  };
  upper.mockResolvedValueOnce({ status: "preview", proof: "sealed-proof", label: data.targetId });
  expect(await (await POST(request({ ...data, action: "preview" }))).json()).toEqual({
    status: "preview",
    proof: "sealed-proof",
    label: data.targetId,
  });
  expect(upper).toHaveBeenCalledWith(expect.any(Request), { ...data, action: "preview" });
  upper.mockClear();
  expect(
    await (await POST(request({ ...data, action: "confirm", proof: "sealed-proof" }))).json(),
  ).toEqual({ status: "unavailable" });
  expect(upper).not.toHaveBeenCalled();
});
