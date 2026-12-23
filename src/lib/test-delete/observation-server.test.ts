import { randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  ui: vi.fn(),
  verify: vi.fn(),
  lease: vi.fn(),
  mediaUi: vi.fn(),
  mediaStep: vi.fn(),
  isAbsent: vi.fn(),
  inspectExact: vi.fn(),
  removeDisposal: vi.fn(),
}));
vi.mock("./server", () => ({
  createTestDeleteDb: () => ({
    bundleUi: mocks.ui,
    mediaDisposalUi: mocks.mediaUi,
    mediaDisposalStep: mocks.mediaStep,
    photoLease: mocks.lease,
    bundleSteps: () => ({}),
  }),
  testDeleteDbConfig: () => ({}),
  TestDeleteRejected: class extends Error {},
}));
vi.mock("../media/native-v2/identity", () => ({
  createUploadIdentityVerifier: () => mocks.verify,
}));
vi.mock("./photo-storage", () => ({ createPhotoStorage: () => ({}) }));
vi.mock("./photo-server", () => ({ reconcilePhoto: vi.fn() }));
vi.mock("../media/original-custody/retirement-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/original-custody/retirement-storage")>()),
  createRetirementStorage: () => ({
    isAbsent: mocks.isAbsent,
    inspectExact: mocks.inspectExact,
    removeDisposal: mocks.removeDisposal,
  }),
}));
import { createOwnerObservationDeleteServer } from "./observation-server";
import { cleanupStatusVersionHeader } from "./contract";
import { TestDeleteRejected } from "./server";
const identity = {
  subject: randomUUID(),
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00Z",
  binding: "six-part-binding",
  authSessionId: randomUUID(),
};
const target = { observationId: randomUUID(), requestId: randomUUID() };
const manifest = {
  kind: "t0_observation",
  observation_id: target.observationId,
  scope_id: randomUUID(),
  media: [],
};
const summary = { observationId: target.observationId, name: "未採用の実地観察", observedAt: null };
const done = { status: "done", checkedAt: "2026-11-19T00:00:00Z" };
const request = new Request("http://localhost/api/test-delete", {
  headers: { [cleanupStatusVersionHeader]: "1" },
});
const run = (overrides: Record<string, string> = {}) =>
  createOwnerObservationDeleteServer({
    TEST_DELETE_UI_ENABLED: "true",
    TEST_DELETE_NO_MEDIA_ENABLED: "true",
    TEST_DELETE_OBSERVATION_ENABLED: "true",
    TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED: "true",
    TEST_DELETE_DATABASE_URL: `postgresql://test:${randomUUID()}@localhost/test`,
    ...overrides,
  });
let registered = false;
beforeEach(() => {
  vi.resetAllMocks();
  registered = false;
  mocks.verify.mockResolvedValue(identity);
  mocks.mediaUi.mockResolvedValue({ state: "not_found" });
  mocks.lease.mockResolvedValue(done);
  mocks.ui.mockImplementation(async (_identity, action) => {
    if (action === "inspect")
      return registered
        ? { job_id: "same-parent", requestId: target.requestId }
        : { state: "not_found" };
    if (action === "preview") return { manifest, summary };
    if (action === "request") {
      registered = true;
      return { job_id: "same-parent" };
    }
    throw Error("unexpected");
  });
});

test("settled A replay only reads the same job and Storage absence, with a compatible response", async () => {
  const mediaId = randomUUID();
  const mediaTarget = { ...target, mediaId };
  const jobId = randomUUID();
  const job = {
    state: "done",
    kind: "owner_preview_only",
    jobId,
    requestId: target.requestId,
    started: true,
    stopped: false,
    lastConfirmedAt: done.checkedAt,
    priorKeys: [],
    children: [
      {
        jobId: randomUUID(),
        mediaId,
        retired: null,
        keys: [
          {
            bucket: "v2-previews",
            path: "fixture/photo.webp",
            size: 12,
            mime: "image/webp",
            sha256: "a".repeat(64),
          },
        ],
      },
    ],
  };
  const server = run({
    TEST_DELETE_DISPOSAL_AUTHORITY: JSON.stringify({
      version: 1,
      generation: "2",
      types: ["owner_preview_only"],
    }),
  });
  const newRequest = new Request(request, { headers: { [cleanupStatusVersionHeader]: "2" } });
  mocks.mediaUi.mockResolvedValueOnce({ state: "not_found" }).mockResolvedValueOnce({
    manifest: { ...manifest, media_id: mediaId },
    summary,
  });
  const preview = await server(newRequest, { action: "preview", ...mediaTarget });
  if (preview.status !== "preview") throw new Error("fixture preview was not issued");
  mocks.mediaUi.mockClear().mockResolvedValue(job);
  mocks.mediaStep.mockResolvedValue(job);
  mocks.isAbsent.mockResolvedValue(true);
  const confirm = {
    action: "confirm",
    ...mediaTarget,
    token: preview.token,
    confirmed: true,
    confirmationVersion: 3,
  } as const;
  const expected = { status: "done", requestId: target.requestId, lastConfirmedAt: done.checkedAt };
  expect(await server(newRequest, { action: "inspect", ...mediaTarget })).toMatchObject({
    ...expected,
    previewOnly: true,
  });
  expect(await server(newRequest, confirm)).toMatchObject({ ...expected, previewOnly: true });
  expect(await server(request, confirm)).not.toHaveProperty("previewOnly");
  expect(mocks.mediaUi.mock.calls.map((call) => call[1])).toEqual([
    "inspect",
    "inspect",
    "inspect",
  ]);
  expect(mocks.mediaStep.mock.calls.map((call) => [call[1], call[2]])).toEqual([
    [jobId, "read"],
    [jobId, "read"],
    [jobId, "read"],
  ]);
  expect(mocks.isAbsent).toHaveBeenCalledTimes(3);
  expect(mocks.lease).not.toHaveBeenCalled();
  expect(mocks.inspectExact).not.toHaveBeenCalled();
  expect(mocks.removeDisposal).not.toHaveBeenCalled();
});
test("positive unregistered response requires current owner and complete bundle validation", async () => {
  expect(await run()(request, { action: "inspect", ...target })).toEqual({
    status: "not_registered",
  });
  expect(mocks.ui.mock.calls.map((c) => c[1])).toEqual(["inspect", "preview"]);
  expect(mocks.lease).not.toHaveBeenCalled();
});
test.each([new TestDeleteRejected(), new Error("network")])(
  "refused or unknown target is never unregistered",
  async (error) => {
    mocks.ui.mockImplementation(async (_identity, action) => {
      if (action === "inspect") return { state: "not_found" };
      throw error;
    });
    expect(await run()(request, { action: "inspect", ...target })).toEqual({
      status: "needs_check",
    });
    expect(mocks.lease).not.toHaveBeenCalled();
  },
);
test("failed current identity revalidation still refuses the whole owner response", async () => {
  mocks.ui
    .mockResolvedValueOnce({ state: "not_found" })
    .mockRejectedValueOnce(new TestDeleteRejected())
    .mockRejectedValueOnce(Error("current identity revoked"));
  await expect(run()(request, { action: "inspect", ...target })).rejects.toThrow("revoked");
});
test("lost admission COMMIT and repeated confirmation recover one parent", async () => {
  const server = run();
  const preview = await server(request, { action: "preview", ...target });
  if (preview.status !== "preview") throw Error();
  const normal = mocks.ui.getMockImplementation()!;
  mocks.ui.mockImplementation(async (...args) => {
    if (args[1] === "request") {
      registered = true;
      throw Error("lost commit");
    }
    return normal(...args);
  });
  const expected = { ...done, requestId: target.requestId };
  expect(await server(request, { action: "confirm", token: preview.token })).toEqual(expected);
  expect(await server(request, { action: "confirm", token: preview.token })).toEqual(expected);
  expect(mocks.ui.mock.calls.filter((c) => c[1] === "request")).toHaveLength(1);
  expect(mocks.ui.mock.calls.filter((c) => c[1] === "request")[0].slice(2, 4)).toEqual([
    target.observationId,
    target.requestId,
  ]);
});
test("unconfirmed admission returns no request ID to the list", async () => {
  const server = run();
  const preview = await server(request, { action: "preview", ...target });
  if (preview.status !== "preview") throw Error("expected preview");
  mocks.ui
    .mockResolvedValueOnce({ state: "not_found" })
    .mockResolvedValueOnce({ manifest, summary })
    .mockRejectedValueOnce(new Error("admission result unknown"))
    .mockResolvedValueOnce({ state: "not_found" });
  expect(await server(request, { action: "confirm", token: preview.token })).toEqual({
    status: "needs_check",
  });
  expect(mocks.lease).not.toHaveBeenCalled();
});
test("late admission during preview is read-only and leaves the same request available for inspect", async () => {
  mocks.ui.mockResolvedValueOnce({ state: "not_found" }).mockImplementationOnce(async () => {
    registered = true;
    throw new TestDeleteRejected();
  });
  const server = run();
  expect(await server(request, { action: "preview", ...target })).toEqual({
    status: "needs_check",
    requestId: target.requestId,
  });
  expect(mocks.lease).not.toHaveBeenCalled();
  expect(await server(request, { action: "inspect", ...target })).toEqual({
    ...done,
    requestId: target.requestId,
  });
  expect(mocks.ui.mock.calls.some((c) => c[1] === "request")).toBe(false);
});
test("scope or dependency change invalidates confirmation before admission", async () => {
  const server = run();
  const preview = await server(request, { action: "preview", ...target });
  if (preview.status !== "preview") throw Error();
  const normal = mocks.ui.getMockImplementation()!;
  mocks.ui.mockImplementation(async (...args) =>
    args[1] === "preview"
      ? { manifest: { ...manifest, media: ["changed"] }, summary }
      : normal(...args),
  );
  expect(await server(request, { action: "confirm", token: preview.token })).toEqual({
    status: "review_again",
  });
  expect(mocks.ui.mock.calls.some((c) => c[1] === "request")).toBe(false);
});
test("latest Auth failure cannot disclose the internally recovered result", async () => {
  registered = true;
  mocks.verify.mockResolvedValueOnce(identity).mockRejectedValueOnce(Error("revoked"));
  await expect(run()(request, { action: "inspect", ...target })).rejects.toThrow("revoked");
});
test.each(["processing", "needs_check"] as const)(
  "new admission returns the confirmed request ID on %s and reuses it from another installation",
  async (status) => {
    if (status === "processing") mocks.lease.mockResolvedValue(null);
    else mocks.lease.mockRejectedValue(new Error("lease unavailable"));
    const server = run();
    const preview = await server(request, {
      action: "preview",
      ...target,
      requestId: target.requestId.toUpperCase(),
    });
    if (preview.status !== "preview") throw Error("expected preview");
    const expected = { status, requestId: target.requestId };
    expect(await server(request, { action: "confirm", token: preview.token })).toEqual(expected);

    const peer = { ...identity, binding: "other-installation", authSessionId: randomUUID() };
    mocks.verify.mockResolvedValue(peer);
    expect(
      await server(request, { action: "inspect", ...target, requestId: randomUUID() }),
    ).toEqual(expected);
    expect(mocks.ui).toHaveBeenLastCalledWith(
      peer,
      "inspect",
      target.observationId,
      target.requestId,
      { showHistory: true, protocolVersion: 2, migratedProtocol: 1 },
    );
    expect(mocks.ui.mock.calls.filter((c) => c[1] === "request")).toHaveLength(1);
  },
);
test.each([
  { state: "not_found" },
  { job_id: "different-parent", requestId: target.requestId },
  { job_id: "same-parent", requestId: randomUUID() },
])(
  "an acknowledged admission does not expose a result without an exact final match",
  async (known) => {
    const server = run();
    const preview = await server(request, { action: "preview", ...target });
    if (preview.status !== "preview") throw Error("expected preview");
    mocks.lease.mockResolvedValue(null);
    mocks.ui
      .mockResolvedValueOnce({ state: "not_found" })
      .mockResolvedValueOnce({ manifest, summary })
      .mockResolvedValueOnce({ job_id: "same-parent" })
      .mockResolvedValueOnce(known);
    await expect(server(request, { action: "confirm", token: preview.token })).rejects.toThrow(
      "test_delete_current_job_unavailable",
    );
  },
);
test("observation confirmation is bound to the version, request and current registration revision", async () => {
  let revision = "3";
  const survey = randomUUID();
  const normal = mocks.ui.getMockImplementation()!;
  mocks.ui.mockImplementation(async (...args) =>
    args[1] === "preview"
      ? {
          summary,
          manifest: {
            ...manifest,
            scope_id: args[3],
            survey_id: survey,
            scope: {
              scope_mode: "owner_observation",
              account_revision: revision,
              confirmation_version: 1,
            },
          },
        }
      : normal(...args),
  );
  const server = run();
  const preview = await server(request, { action: "preview", ...target });
  if (preview.status !== "preview") throw Error("expected preview");
  expect(preview.confirmationVersion).toBe(1);
  expect(preview.token).toMatch(/^v2\./);
  expect(await server(request, { action: "confirm", token: preview.token })).toEqual({
    status: "review_again",
  });
  const confirmation = {
    action: "confirm" as const,
    token: preview.token,
    ...target,
    confirmationVersion: 1 as const,
    confirmed: true as const,
  };
  expect(await server(request, { ...confirmation, requestId: randomUUID() })).toEqual({
    status: "review_again",
  });
  revision = "4";
  expect(await server(request, confirmation)).toEqual({ status: "review_again" });
  expect(mocks.ui.mock.calls.some((c) => c[1] === "request")).toBe(false);
});
test("the new screen preserves the legacy no-media reader without starting a new job", async () => {
  mocks.ui.mockResolvedValueOnce({ status: "done" });
  expect(await run()(request, { action: "inspect", ...target })).toEqual({ status: "done" });
  expect(mocks.lease).not.toHaveBeenCalled();
});

test("durable completion survives a held sweep, with the final owner and parent checks", async () => {
  const lastConfirmedAt = "2026-12-14T13:39:21Z";
  const parent = { job_id: "same-parent", requestId: target.requestId };
  mocks.ui.mockResolvedValueOnce(parent).mockResolvedValueOnce({
    ...parent,
    state: "done",
    lastConfirmedAt,
  });
  mocks.lease.mockResolvedValueOnce({ status: "needs_check" });
  expect(await run()(request, { action: "inspect", ...target })).toEqual({
    status: "needs_check",
    requestId: target.requestId,
    lastConfirmedAt,
  });
  expect(mocks.verify).toHaveBeenCalledTimes(2);
});

test("clients with the old strict response schema keep their existing projection", async () => {
  const oldClient = new Request(request.url);
  const parent = { job_id: "same-parent", requestId: target.requestId };
  mocks.ui.mockResolvedValueOnce(parent).mockResolvedValueOnce({
    ...parent,
    lastConfirmedAt: "2026-12-14T13:39:21Z",
  });
  expect(await run()(oldClient, { action: "inspect", ...target })).toEqual({
    ...done,
    requestId: target.requestId,
  });
});

test("read-only recovery requires the exact request and neither revalidates preview nor starts a lease", async () => {
  const lastConfirmedAt = "2026-12-14T13:39:21Z";
  const parent = { job_id: "same-parent", requestId: target.requestId, lastConfirmedAt };
  mocks.ui.mockResolvedValue(parent);
  const server = run();
  expect(await server(request, { action: "inspect", ...target, statusOnly: true })).toEqual({
    status: "needs_check",
    requestId: target.requestId,
    lastConfirmedAt,
  });
  expect(
    await server(request, {
      action: "inspect",
      ...target,
      requestId: randomUUID(),
      statusOnly: true,
    }),
  ).toEqual({ status: "unavailable" });
  expect(mocks.ui.mock.calls.map((call) => call[1])).toEqual(["inspect", "inspect"]);
  expect(mocks.lease).not.toHaveBeenCalled();
});

test("preview of an already accepted observation only reports the existing request", async () => {
  registered = true;
  expect(await run()(request, { action: "preview", ...target })).toEqual({
    status: "needs_check",
    requestId: target.requestId,
  });
  expect(mocks.ui.mock.calls.map((call) => call[1])).toEqual(["inspect"]);
  expect(mocks.lease).not.toHaveBeenCalled();
  expect(mocks.mediaStep).not.toHaveBeenCalled();
  expect(mocks.removeDisposal).not.toHaveBeenCalled();
});
