import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ ui: vi.fn(), reconcile: vi.fn(), verify: vi.fn() }));
vi.mock("./server", () => ({
  createTestDeleteDb: () => ({ ui: mocks.ui, reconcileInternal: mocks.reconcile }),
  testDeleteDbConfig: () => ({}),
  TestDeleteRejected: class extends Error {},
}));
vi.mock("../media/native-v2/identity", () => ({
  createUploadIdentityVerifier: () => mocks.verify,
}));
import { createOwnerDeleteServer } from "./owner-server";
import { TestDeleteRejected } from "./server";
const identity = {
  subject: randomUUID(),
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00Z",
  binding: "verified six-part binding",
  authSessionId: randomUUID(),
};
const env = {
  TEST_DELETE_UI_ENABLED: "true",
  TEST_DELETE_NO_MEDIA_ENABLED: "true",
  TEST_DELETE_DATABASE_URL: `postgresql://test:${randomUUID()}@localhost/postgres`,
};
const observationId = randomUUID(),
  requestId = randomUUID();
const manifest = {
  scope_id: randomUUID(),
  scope: { review_sha256: "NEVER_PUBLIC" },
  observation_id: observationId,
};
const preview = {
  manifest,
  summary: { observationId, name: "合成観察", observedAt: "2026-11-13T00:00:00Z" },
};
const request = new Request("http://localhost/api/test-delete");
beforeEach(() => {
  vi.resetAllMocks();
  mocks.verify.mockResolvedValue(identity);
});
async function confirmed() {
  const run = createOwnerDeleteServer(env);
  mocks.ui.mockResolvedValueOnce(preview);
  const p = await run(request, { action: "preview", observationId, requestId });
  if (p.status !== "preview") throw new Error();
  return { run, token: p.token };
}
describe("owner adapter never exports privileged recovery or raw manifests", () => {
  test("each observation/job continuation re-verifies the caller and passes only a bounded keyset position", async () => {
    const run = createOwnerDeleteServer(env),
      cursor = { at: "2026-11-13T01:02:03.123456+00:00", id: randomUUID() };
    for (const stream of ["observations", "jobs"] as const) {
      mocks.ui.mockResolvedValueOnce({
        items: [],
        jobs: [],
        nextCursor: null,
        nextJobsCursor: null,
      });
      expect(await run(request, { action: "list", stream, cursor })).toEqual({
        status: "listed",
        items: [],
        jobs: [],
        nextCursor: null,
        nextJobsCursor: null,
      });
      expect(mocks.ui).toHaveBeenLastCalledWith(identity, "list", null, null, { stream, cursor });
    }
    expect(mocks.verify).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).not.toHaveBeenCalled();
    mocks.verify.mockRejectedValueOnce(new Error("revoked"));
    await expect(run(request, { action: "list", stream: "jobs", cursor })).rejects.toThrow(
      "revoked",
    );
    expect(mocks.ui).toHaveBeenCalledTimes(2);
  });
  test.each(["admission", "finalize"])(
    "known rollback at %s is distinguished from an already admitted job",
    async (stage) => {
      const { run, token } = await confirmed();
      mocks.ui.mockResolvedValueOnce({ status: "needs_check" }).mockResolvedValueOnce(preview);
      if (stage === "admission") mocks.ui.mockRejectedValueOnce(new TestDeleteRejected());
      else {
        mocks.ui.mockResolvedValueOnce({ job_id: "fixed", state: "active" });
        mocks.reconcile.mockRejectedValueOnce(new TestDeleteRejected());
      }
      expect(await run(request, { action: "confirm", token })).toEqual({
        status: stage === "admission" ? "review_again" : "needs_check",
      });
      expect(mocks.ui.mock.calls.filter((c) => c[1] === "request")).toHaveLength(1);
    },
  );
  test("preview exports only safe DTO and opaque seal; confirm re-evaluates and finishes a fixed acknowledged job", async () => {
    const { run, token } = await confirmed();
    expect(token).not.toContain("NEVER_PUBLIC");
    mocks.ui
      .mockResolvedValueOnce({ status: "needs_check" })
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ job_id: "known-job", state: "active" })
      .mockResolvedValueOnce({ status: "done" });
    expect(await run(request, { action: "confirm", token })).toEqual({ status: "done" });
    expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith("known-job", true);
    expect(mocks.ui.mock.calls.map((c) => c[1])).toEqual([
      "preview",
      "inspect",
      "preview",
      "request",
      "inspect",
    ]);
  });
  test("changed scope/manifest requires re-confirmation without admission", async () => {
    const { run, token } = await confirmed();
    mocks.ui
      .mockResolvedValueOnce({ status: "needs_check" })
      .mockResolvedValueOnce({ ...preview, manifest: { ...manifest, scope: { enabled: false } } });
    expect(await run(request, { action: "confirm", token })).toEqual({ status: "review_again" });
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.ui.mock.calls.some((c) => c[1] === "request")).toBe(false);
  });
  test.each(["admission", "finalize"])(
    "%s COMMIT response loss stays UNKNOWN and is never retried",
    async (stage) => {
      const { run, token } = await confirmed();
      mocks.ui.mockResolvedValueOnce({ status: "needs_check" }).mockResolvedValueOnce(preview);
      if (stage === "admission") mocks.ui.mockRejectedValueOnce(new Error("COMMIT lost"));
      else {
        mocks.ui.mockResolvedValueOnce({ job_id: "fixed", state: "active" });
        mocks.reconcile.mockRejectedValueOnce(new Error("COMMIT lost"));
      }
      expect(await run(request, { action: "confirm", token })).toEqual({ status: "needs_check" });
      expect(mocks.ui.mock.calls.filter((c) => c[1] === "request")).toHaveLength(1);
      expect(mocks.reconcile).toHaveBeenCalledTimes(stage === "admission" ? 0 : 1);
    },
  );
  test("inspect is only the current-identity limited reader", async () => {
    mocks.ui.mockResolvedValueOnce({ status: "needs_check" });
    expect(
      await createOwnerDeleteServer(env)(request, { action: "inspect", observationId, requestId }),
    ).toEqual({ status: "needs_check" });
    expect(mocks.ui).toHaveBeenCalledExactlyOnceWith(identity, "inspect", observationId, requestId);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
  test("lost Auth and mismatched Session cannot read or confirm", async () => {
    const { run, token } = await confirmed();
    mocks.verify.mockResolvedValueOnce({ ...identity, authSessionId: randomUUID() });
    expect(await run(request, { action: "confirm", token })).toEqual({ status: "review_again" });
    mocks.verify.mockRejectedValueOnce(new Error("expired"));
    await expect(run(request, { action: "inspect", observationId, requestId })).rejects.toThrow(
      "expired",
    );
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });
});
