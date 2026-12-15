import { randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ ui: vi.fn(), verify: vi.fn(), lease: vi.fn() }));
vi.mock("./server", () => ({
  createTestDeleteDb: () => ({ photoUi: mocks.ui, photoLease: mocks.lease }),
  testDeleteDbConfig: () => ({}),
  TestDeleteRejected: class extends Error {},
}));
vi.mock("../media/native-v2/identity", () => ({
  createUploadIdentityVerifier: () => mocks.verify,
}));
vi.mock("./photo-storage", async (original) => ({
  ...(await original<typeof import("./photo-storage")>()),
  createPhotoStorage: () => ({}),
}));
import { createOwnerPhotoDeleteServer } from "./photo-server";
import { cleanupStatusVersionHeader } from "./contract";
import { TestDeleteRejected } from "./server";
const identity = {
  subject: randomUUID(),
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00Z",
  binding: "six-part-binding",
  authSessionId: randomUUID(),
};
const target = { observationId: randomUUID(), mediaId: randomUUID(), requestId: randomUUID() };
const manifest = {
  kind: "t0_photo",
  scope_id: randomUUID(),
  media_id: target.mediaId,
  observation_id: target.observationId,
  original: {
    bucket: "v2-media",
    path: "fixed-original",
    size: 1,
    mime: "image/png",
    sha256: "ab".repeat(32),
  },
  thumbnail: { bucket: "v2-media", path: "fixed-thumbnail" },
};
const request = new Request("http://localhost/api/test-delete", {
  headers: { [cleanupStatusVersionHeader]: "1" },
});
const run = () =>
  createOwnerPhotoDeleteServer({
    TEST_DELETE_UI_ENABLED: "true",
    TEST_DELETE_NO_MEDIA_ENABLED: "true",
    TEST_DELETE_PHOTO_ENABLED: "true",
    TEST_DELETE_DATABASE_URL: `postgresql://test:${randomUUID()}@localhost/test`,
  });
const done = { status: "done", checkedAt: "2026-11-18T00:00:00Z", requestId: target.requestId };
let registered: boolean;
beforeEach(() => {
  vi.resetAllMocks();
  registered = false;
  mocks.verify.mockResolvedValue(identity);
  mocks.lease.mockResolvedValue({ status: done.status, checkedAt: done.checkedAt });
  mocks.ui.mockImplementation(async (_identity, action) => {
    if (action === "inspect") return registered ? { job_id: "same-job" } : { state: "not_found" };
    if (action === "preview") return { manifest, name: "本人の写真" };
    if (action === "request") {
      registered = true;
      return { job_id: "same-job" };
    }
    throw new Error("unexpected operation");
  });
});
test("unregistered requires acknowledged absence plus current exact target validation; no admission", async () => {
  expect(await run()(request, { action: "photo_inspect", ...target })).toEqual({
    status: "not_registered",
  });
  expect(mocks.ui.mock.calls.map((c) => c[1])).toEqual(["inspect", "preview"]);
  expect(mocks.lease).not.toHaveBeenCalled();
});
test.each([new TestDeleteRejected(), new Error("network failure")])(
  "refusal/unknown is not unregistered",
  async (error) => {
    mocks.ui.mockImplementation(async (_identity, action) => {
      if (action === "inspect") return { state: "not_found" };
      throw error;
    });
    await expect(run()(request, { action: "photo_inspect", ...target })).rejects.toThrow();
    expect(mocks.lease).not.toHaveBeenCalled();
  },
);
test("failed Auth and another target's manifest are not unregistered", async () => {
  mocks.verify.mockRejectedValueOnce(new Error("revoked"));
  await expect(run()(request, { action: "photo_inspect", ...target })).rejects.toThrow("revoked");
  mocks.ui
    .mockResolvedValueOnce({ state: "not_found" })
    .mockResolvedValueOnce({ manifest: { ...manifest, media_id: randomUUID() } });
  await expect(run()(request, { action: "photo_inspect", ...target })).rejects.toThrow("mismatch");
});
test("late admission between inspect and preview recovers the same job", async () => {
  mocks.ui
    .mockResolvedValueOnce({ state: "not_found" })
    .mockRejectedValueOnce(new TestDeleteRejected());
  registered = true;
  expect(await run()(request, { action: "photo_inspect", ...target })).toEqual(done);
  expect(mocks.lease).toHaveBeenCalledWith("same-job", expect.any(Function));
  expect(mocks.ui.mock.calls.some((c) => c[1] === "request")).toBe(false);
});
test("lost admission acknowledgement and a repeated confirmation reuse one request ID", async () => {
  const server = run();
  const preview = await server(request, { action: "photo_preview", ...target });
  if (preview.status !== "preview") throw new Error();
  const normal = mocks.ui.getMockImplementation()!;
  mocks.ui.mockImplementation(async (...args) => {
    if (args[1] === "request") {
      registered = true;
      throw new Error("lost commit response");
    }
    return normal(...args);
  });
  const confirm = {
    action: "photo_confirm" as const,
    mediaId: target.mediaId,
    token: preview.token,
  };
  expect(await server(request, confirm)).toEqual(done);
  expect(await server(request, confirm)).toEqual(done);
  expect(await server(request, { action: "photo_preview", ...target })).toEqual(done);
  const admissions = mocks.ui.mock.calls.filter((c) => c[1] === "request");
  expect(admissions).toHaveLength(1);
  expect(admissions[0].slice(2, 5)).toEqual([
    target.observationId,
    target.mediaId,
    target.requestId,
  ]);
});
test("late admission during confirm's fresh preview recovers without a second admission", async () => {
  const server = run();
  const preview = await server(request, { action: "photo_preview", ...target });
  if (preview.status !== "preview") throw new Error();
  const normal = mocks.ui.getMockImplementation()!;
  mocks.ui.mockImplementation(async (...args) => {
    if (args[1] === "preview") {
      registered = true;
      throw new TestDeleteRejected();
    }
    return normal(...args);
  });
  expect(
    await server(request, {
      action: "photo_confirm",
      mediaId: target.mediaId,
      token: preview.token,
    }),
  ).toEqual(done);
  expect(mocks.ui.mock.calls.some((c) => c[1] === "request")).toBe(false);
});

test("a different final photo job is never reported as the exact original request", async () => {
  mocks.ui
    .mockResolvedValueOnce({ job_id: "same-job" })
    .mockResolvedValueOnce({ job_id: "different-job" });
  await expect(run()(request, { action: "photo_inspect", ...target })).rejects.toThrow(
    "test_delete_current_job_unavailable",
  );
});
