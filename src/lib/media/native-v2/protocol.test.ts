import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { nativeUpload, type UploadDependencies } from "./protocol";
import { POST } from "../../../app/api/media/native-v2/route";
import type { Reservation } from "./contract";

const r: Reservation = {
  id: randomUUID(),
  operation_id: randomUUID(),
  observation_id: randomUUID(),
  storage_bucket: "v2-media",
  storage_path: "private-key",
  expected_size_bytes: 1,
  expected_mime_type: "image/jpeg",
  expected_sha256: "ab".repeat(32),
  expires_at: "2099-01-01",
  state: "reserved",
};
const identity = {
  subject: randomUUID(),
  anonymous: false,
  expiresAt: "2099-01-01",
  binding: "verified-binding",
};
const receipt = {
  id: randomUUID(),
  reservation_id: r.id,
  operation_id: r.operation_id,
  media_asset_id: randomUUID(),
  verified_size_bytes: 1,
  verified_mime_type: r.expected_mime_type,
  verified_sha256: r.expected_sha256,
  finalized_at: "2026-10-19",
};
function setup() {
  const deps: UploadDependencies = {
    verify: vi.fn(async () => identity),
    original: vi.fn(async () => ({
      outcome: "matched" as const,
      size: 1,
      mime: r.expected_mime_type,
      sha256: r.expected_sha256,
    })),
    db: {
      reserve: vi.fn(async () => r),
      inspect: vi.fn(async () => ({ reservation: r, receipt: null })),
      finish: vi.fn(async () => ({ reservation: { ...r, state: "finalized" }, receipt })),
    },
  };
  return deps;
}
const req = (body: unknown) =>
  new Request("http://local/api/media/native-v2", { method: "POST", body: JSON.stringify(body) });
const ref = { reservationId: r.id, operationId: r.operation_id };
afterEach(() => vi.unstubAllEnvs());
describe("R3-U2 server protocol", () => {
  it.each([undefined, false])(
    "keeps resume OFF before Auth, GET or issuer (%s)",
    async (enabled) => {
      const deps = setup();
      Object.assign(deps, { resumeEnabled: enabled });
      expect(
        (await nativeUpload(req({ action: "resume", ...ref, requestId: randomUUID() }), deps))
          .status,
      ).toBe(404);
      expect(deps.verify).not.toHaveBeenCalled();
      expect(deps.original).not.toHaveBeenCalled();
    },
  );
  it("issues/retrieves a bounded permit only after exact absence and fresh same Auth session", async () => {
    const deps = setup(),
      requestId = randomUUID();
    const permit = {
      id: randomUUID(),
      request_id: requestId,
      reservation_id: r.id,
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const resume = vi.fn(async () => ({ reservation: r, receipt: null, resume_permit: permit }));
    Object.assign(deps, { resumeEnabled: true });
    Object.assign(deps.db, { resume });
    vi.mocked(deps.verify).mockResolvedValue({
      ...identity,
      authSessionId: randomUUID(),
    } as typeof identity);
    vi.mocked(deps.original).mockResolvedValue({ outcome: "missing" });
    expect(
      await (await nativeUpload(req({ action: "resume", ...ref, requestId }), deps)).json(),
    ).toEqual({ status: "resumable", reservation: r, permit });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.original).mock.invocationCallOrder[0]).toBeLessThan(
      resume.mock.invocationCallOrder[0],
    );
    vi.mocked(deps.original).mockResolvedValue({ outcome: "uncertain" });
    vi.mocked(deps.db.finish).mockResolvedValue({ reservation: r, receipt: null });
    resume.mockClear();
    expect(
      await (await nativeUpload(req({ action: "resume", ...ref, requestId }), deps)).json(),
    ).toEqual({ status: "uncertain" });
    expect(resume).not.toHaveBeenCalled();
  });
  it("a matching original finalizes without issuing a permit, while changed session fails closed", async () => {
    const deps = setup(),
      requestId = randomUUID(),
      session = randomUUID(),
      resume = vi.fn();
    Object.assign(deps, { resumeEnabled: true });
    Object.assign(deps.db, { resume });
    vi.mocked(deps.verify).mockResolvedValue({
      ...identity,
      authSessionId: session,
    } as typeof identity);
    expect(
      await (await nativeUpload(req({ action: "resume", ...ref, requestId }), deps)).json(),
    ).toEqual({ status: "finalized", receipt });
    expect(resume).not.toHaveBeenCalled();
    vi.mocked(deps.verify)
      .mockReset()
      .mockResolvedValueOnce({ ...identity, authSessionId: session } as typeof identity)
      .mockResolvedValueOnce({ ...identity, authSessionId: randomUUID() } as typeof identity);
    expect((await nativeUpload(req({ action: "resume", ...ref, requestId }), deps)).status).toBe(
      403,
    );
  });
  it("verifies expired existing bytes, but never offers an expired missing upload", async () => {
    const deps = setup();
    const expired = { ...r, expires_at: "2000-01-01T00:00:00Z" };
    vi.mocked(deps.db.inspect).mockResolvedValue({ reservation: expired, receipt: null });
    expect(await (await nativeUpload(req({ action: "finalize", ...ref }), deps)).json()).toEqual({
      status: "finalized",
      receipt,
    });
    expect(deps.original).toHaveBeenCalledWith(expired, expect.any(AbortSignal));
    vi.mocked(deps.original).mockResolvedValue({ outcome: "missing" });
    vi.mocked(deps.db.finish).mockResolvedValue({
      reservation: { ...expired, state: "uncertain" },
      receipt: null,
    });
    expect(await (await nativeUpload(req({ action: "reconcile", ...ref }), deps)).json()).toEqual({
      status: "expired",
    });
    vi.mocked(deps.original).mockResolvedValue({ outcome: "uncertain" });
    expect(await (await nativeUpload(req({ action: "reconcile", ...ref }), deps)).json()).toEqual({
      status: "uncertain",
    });
  });
  it.each([undefined, "false", "TRUE", "1"])(
    "refuses all actions when flag is %s",
    async (flag) => {
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", flag);
      for (const action of ["reserve", "reconcile", "finalize"])
        expect((await POST(req({ action, ...ref }))).status).toBe(404);
    },
  );
  it("requires credentials even when exactly enabled", async () => {
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_STORAGE_KEY", undefined);
    expect((await POST(req({ action: "finalize", ...ref }))).status).toBe(503);
  });
  it("checks authentication, rejects key injection and redacts reservation-only identity fields", async () => {
    const deps = setup();
    const intent = {
      action: "reserve",
      observationId: r.observation_id,
      operationId: r.operation_id,
      size: 1,
      mime: r.expected_mime_type,
      sha256: r.expected_sha256,
    };
    expect((await nativeUpload(req({ ...intent, storage_path: "chosen" }), deps)).status).toBe(400);
    expect(deps.db.reserve).not.toHaveBeenCalled();
    vi.mocked(deps.verify).mockRejectedValueOnce(new Error("unauthenticated"));
    expect((await nativeUpload(req(intent), deps)).status).toBe(503);
    expect(deps.db.reserve).not.toHaveBeenCalled();
    const response = await nativeUpload(req(intent), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "reserved", reservation: r });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it("only finalizes after bytes verification and fresh same binding", async () => {
    const deps = setup();
    const response = await nativeUpload(req({ action: "finalize", ...ref }), deps);
    expect(await response.json()).toEqual({ status: "finalized", receipt });
    expect(deps.verify).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.original).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.db.finish).mock.invocationCallOrder[0],
    );
    const changed = setup();
    vi.mocked(changed.verify)
      .mockResolvedValueOnce(identity)
      .mockResolvedValueOnce({ ...identity, binding: "rebound" });
    expect((await nativeUpload(req({ action: "finalize", ...ref }), changed)).status).toBe(403);
    expect(changed.db.finish).not.toHaveBeenCalled();
  });
  it("reconciles matching bytes without committing Media, and rechecks receipt without Storage", async () => {
    const deps = setup();
    expect(
      (await (await nativeUpload(req({ action: "reconcile", ...ref }), deps)).json()).status,
    ).toBe("matched");
    expect(deps.db.finish).not.toHaveBeenCalled();
    vi.mocked(deps.db.inspect).mockResolvedValue({
      reservation: { ...r, state: "finalized" },
      receipt,
    });
    vi.mocked(deps.original).mockClear();
    expect(await (await nativeUpload(req({ action: "finalize", ...ref }), deps)).json()).toEqual({
      status: "finalized",
      receipt,
    });
    expect(deps.original).not.toHaveBeenCalled();
  });
  it("keeps missing, unconfirmed, and lost COMMIT distinct; never exposes internal errors", async () => {
    const deps = setup();
    vi.mocked(deps.original).mockResolvedValue({ outcome: "missing" });
    vi.mocked(deps.db.finish).mockResolvedValue({ reservation: r, receipt: null });
    expect(
      (await (await nativeUpload(req({ action: "reconcile", ...ref }), deps)).json()).status,
    ).toBe("missing");
    vi.mocked(deps.db.finish).mockResolvedValue({
      reservation: { ...r, state: "uncertain" },
      receipt: null,
    });
    expect(await (await nativeUpload(req({ action: "reconcile", ...ref }), deps)).json()).toEqual({
      status: "uncertain",
    });
    vi.mocked(deps.db.finish).mockRejectedValue(new Error("SECRET_SQL_COMMIT_ACK_LOST"));
    const response = await nativeUpload(req({ action: "finalize", ...ref }), deps);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "uncertain" });
  });
});
