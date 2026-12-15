import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { uploadDerivative, uploadOriginal as uploadOriginalForNamespace } from "./upload";
import { createClient } from "@/lib/supabase/client";
import { Upload } from "tus-js-client";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { installationRuntime } from "@/lib/installation/runtime";
import { CoordinationHub, deferred } from "@/lib/installation/test-coordination";

vi.mock("@/lib/supabase/client", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({
    NEXT_PUBLIC_SUPABASE_URL: "https://synthetic.invalid",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "synthetic",
  }),
}));
vi.mock("tus-js-client", () => ({ Upload: vi.fn() }));
const target = { bucket: "private", path: "private/path.jpg", mime: "image/jpeg" };
activateTestNamespace();
let token = installationRuntime.capture(TEST_NAMESPACE)!;
beforeEach(() => {
  installationRuntime.invalidate(TEST_NAMESPACE);
  activateTestNamespace();
  token = installationRuntime.capture(TEST_NAMESPACE)!;
});
const uploadOriginal = (uploadTarget: typeof target, blob: Blob, expectedSizeBytes = blob.size) =>
  uploadOriginalForNamespace(
    TEST_NAMESPACE,
    token,
    "local-media",
    "server-media",
    uploadTarget,
    blob,
    expectedSizeBytes,
  );
afterEach(() => vi.resetAllMocks());
function client(value: unknown) {
  vi.mocked(createClient).mockReturnValue(value as ReturnType<typeof createClient>);
}

it("direct HTTP failure preserves status, not SDK detail; options are unchanged", async () => {
  const upload = vi.fn().mockResolvedValue({
    error: { statusCode: "403", message: "https://private/JWT/file.jpg GPS" },
  });
  client({ storage: { from: () => ({ upload }) } });
  const blob = new Blob(["synthetic"]);
  await expect(uploadOriginal(target, blob)).rejects.toMatchObject({
    message: "DIRECT_UPLOAD:http_403",
    diagnostic: { stage: "DIRECT_UPLOAD", code: "http_error", httpStatus: 403 },
  });
  expect(upload).toHaveBeenCalledWith(target.path, expect.any(Blob), {
    contentType: target.mime,
    upsert: true,
    cacheControl: "3600",
  });
  const sent = upload.mock.calls[0][1] as Blob;
  expect(sent).not.toBe(blob);
  expect(sent.type).toBe(target.mime);
  expect(await sent.arrayBuffer()).toEqual(await blob.arrayBuffer());
  expect(Upload).not.toHaveBeenCalled();
});

it("rebuilds a readable original in memory with the declared MIME before direct upload", async () => {
  const upload = vi.fn().mockResolvedValue({ error: null });
  client({ storage: { from: () => ({ upload }) } });
  const original = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
    type: "application/octet-stream",
  });

  await uploadOriginal(target, original);

  const sent = upload.mock.calls[0][1] as Blob;
  expect(sent).not.toBe(original);
  expect(sent.size).toBe(original.size);
  expect(sent.type).toBe("image/jpeg");
  expect(await sent.arrayBuffer()).toEqual(await original.arrayBuffer());
});

it.each([
  ["empty", new Blob([]), 1],
  ["recorded size mismatch", new Blob(["photo"]), 4],
])(
  "rejects %s direct bytes before creating a Storage client",
  async (_case, blob, recordedSize) => {
    await expect(uploadOriginal(target, blob, recordedSize)).rejects.toMatchObject({
      message: "DIRECT_UPLOAD:blob_size_mismatch",
    });
    expect(createClient).not.toHaveBeenCalled();
  },
);

it("rejects bytes shorter than Blob.size without contacting Storage", async () => {
  const blob = new Blob(["photo"]);
  vi.spyOn(blob, "arrayBuffer").mockResolvedValue(new Uint8Array([1, 2]).buffer);
  await expect(uploadOriginal(target, blob)).rejects.toMatchObject({
    message: "DIRECT_UPLOAD:blob_size_mismatch",
  });
  expect(createClient).not.toHaveBeenCalled();
});

it("keeps a Blob read exception out of diagnostics and never contacts Storage", async () => {
  const blob = new Blob(["photo"]);
  vi.spyOn(blob, "arrayBuffer").mockRejectedValue(new Error("private bytes and token"));
  await expect(uploadOriginal(target, blob)).rejects.toMatchObject({
    message: "DIRECT_UPLOAD:blob_read_failed",
  });
  expect(createClient).not.toHaveBeenCalled();
});

it.each([false, true])("direct network error is safe (SDK wrapped=%s)", async (wrapped) => {
  const error = new TypeError("Failed to fetch");
  const upload = wrapped
    ? vi.fn().mockResolvedValue({ error: { message: "private URL", originalError: error } })
    : vi.fn().mockRejectedValue(error);
  client({ storage: { from: () => ({ upload }) } });
  await expect(uploadOriginal(target, new Blob(["synthetic"]))).rejects.toMatchObject({
    message: "DIRECT_UPLOAD:network_error",
  });
});

it("TUS missing-session diagnostic retains no auth detail", async () => {
  client({ auth: { getSession: async () => ({ data: { session: null }, error: null }) } });
  await expect(
    uploadOriginal(target, new Blob([new Uint8Array(6 * 1024 * 1024 + 1)])),
  ).rejects.toMatchObject({ message: "TUS_AUTH:session_missing" });
  expect(Upload).not.toHaveBeenCalled();
});

it("TUS preserves HTTP status and existing chunk/upsert/retry options", async () => {
  client({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "private-token" } },
        error: null,
      }),
    },
  });
  let options: Record<string, unknown> = {};
  let passedBlob: Blob | undefined;
  vi.mocked(Upload).mockImplementation(function (file, opts) {
    passedBlob = file as Blob;
    options = opts as Record<string, unknown>;
    return {
      findPreviousUploads: async () => [],
      start: () =>
        opts!.onError!({
          message: "private-token https://private/path",
          originalResponse: { getStatus: () => 403 },
        } as never),
    } as unknown as Upload;
  });
  const original = new Blob([new Uint8Array(6 * 1024 * 1024 + 1)]);
  await expect(uploadOriginal(target, original)).rejects.toMatchObject({
    message: "TUS_UPLOAD:http_403",
  });
  expect(passedBlob).toBe(original);
  expect(options).toMatchObject({
    chunkSize: 6 * 1024 * 1024,
    retryDelays: [0, 1000, 3000, 5000],
    headers: { "x-upsert": "true" },
  });
});

it("derivatives use direct immutable uploads without overwrite", async () => {
  const upload = vi.fn().mockResolvedValue({ error: null });
  client({ storage: { from: () => ({ upload }) } });
  const blob = new Blob(["small derivative"], { type: "image/webp" });
  const derivativeTarget = { bucket: "media", path: "derived/v1/preview.webp", mime: "image/webp" };
  await uploadDerivative(derivativeTarget, blob);
  expect(upload).toHaveBeenCalledWith(derivativeTarget.path, blob, {
    contentType: "image/webp",
    upsert: false,
    cacheControl: "31536000",
  });
  expect(Upload).not.toHaveBeenCalled();
});

function tusSession() {
  client({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "synthetic-token" } },
        error: null,
      }),
    },
  });
}

it.each(["success", "failure"])(
  "a delayed TUS resume lookup %s never starts after binding invalidation",
  async (outcome) => {
    tusSession();
    const lookup = deferred<[]>();
    const start = vi.fn();
    const abort = vi.fn(async () => undefined);
    const progress = vi.fn();
    let lateProgress!: (sent: number, total: number) => void;
    vi.mocked(Upload).mockImplementation(function (_file, options) {
      lateProgress = options!.onProgress!;
      return { findPreviousUploads: () => lookup.promise, start, abort } as unknown as Upload;
    });
    const blob = new Blob([new Uint8Array(6 * 1024 * 1024 + 1)]);
    const pending = uploadOriginalForNamespace(
      TEST_NAMESPACE,
      token,
      "local",
      "server",
      target,
      blob,
      blob.size,
      progress,
    );
    const rejected = expect(pending).rejects.toMatchObject({
      message: "TUS_UPLOAD:permission_denied",
    });
    await vi.waitFor(() => expect(Upload).toHaveBeenCalledOnce());
    installationRuntime.activate({ ...TEST_NAMESPACE, binding_epoch: 2 });
    await rejected;
    if (outcome === "success") lookup.resolve([]);
    else lookup.reject(new Error("synthetic lookup failure"));
    await lookup.promise.catch(() => []);
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
    lateProgress(1, blob.size);
    expect(progress).not.toHaveBeenCalled();
  },
);

it("a late Auth response cannot start TUS under an obsolete token", async () => {
  const session = deferred<{ data: { session: { access_token: string } }; error: null }>();
  const getSession = vi.fn(() => session.promise);
  client({ auth: { getSession } });
  const pending = uploadOriginal(target, new Blob([new Uint8Array(6 * 1024 * 1024 + 1)]));
  const rejected = expect(pending).rejects.toMatchObject({
    message: "TUS_UPLOAD:permission_denied",
  });
  await vi.waitFor(() => expect(getSession).toHaveBeenCalledOnce());
  installationRuntime.activate({ ...TEST_NAMESPACE, binding_epoch: 2 });
  session.resolve({ data: { session: { access_token: "synthetic-token" } }, error: null });
  await rejected;
  expect(Upload).not.toHaveBeenCalled();
});

it.each([
  { binding_id: "00000000-0000-4000-8000-000000000104" },
  { binding_epoch: 2 },
  { auth_kind: "anonymous" as const },
])("does not dispatch direct bytes after a slow local read crosses %j", async (patch) => {
  const read = deferred<ArrayBuffer>();
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
  vi.spyOn(blob, "arrayBuffer").mockReturnValue(read.promise);
  const pending = uploadOriginal(target, blob);
  const rejected = expect(pending).rejects.toMatchObject({
    message: "DIRECT_UPLOAD:permission_denied",
  });
  installationRuntime.activate({ ...TEST_NAMESPACE, ...patch });
  read.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
  await rejected;
  expect(createClient).not.toHaveBeenCalled();
});

it("same-binding refresh preserves a direct upload waiting for a slow local read", async () => {
  const upload = vi.fn().mockResolvedValue({ error: null });
  client({ storage: { from: () => ({ upload }) } });
  const read = deferred<ArrayBuffer>();
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
  vi.spyOn(blob, "arrayBuffer").mockReturnValue(read.promise);
  const pending = uploadOriginal(target, blob);
  const ticket = installationRuntime.beginRevalidation();
  read.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
  await installationRuntime.revalidate(ticket, TEST_NAMESPACE.installation_id, async () => ({
    ...TEST_NAMESPACE,
  }));
  await pending;
  expect(upload).toHaveBeenCalledOnce();
  expect(installationRuntime.isCurrent(token)).toBe(true);
});

it("TUS abort settles the dispatcher and releases its shared lock", async () => {
  tusSession();
  const hub = new CoordinationHub();
  installationRuntime.setPrimitivesForTests(hub.primitives());
  const start = vi.fn();
  const abort = vi.fn(async () => undefined);
  vi.mocked(Upload).mockImplementation(function () {
    return { findPreviousUploads: async () => [], start, abort } as unknown as Upload;
  });
  const pending = installationRuntime.withDispatchLock(TEST_NAMESPACE, async (captured) =>
    uploadOriginalForNamespace(
      TEST_NAMESPACE,
      captured,
      "local",
      "server",
      target,
      new Blob([new Uint8Array(6 * 1024 * 1024 + 1)]),
      6 * 1024 * 1024 + 1,
    ),
  );
  const rejected = expect(pending).rejects.toMatchObject({
    message: "TUS_UPLOAD:permission_denied",
  });
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  const committed = vi.fn(async () => undefined);
  await installationRuntime.withIdentitySwitchLock(
    TEST_NAMESPACE,
    committed,
    async () => TEST_NAMESPACE,
  );
  await rejected;
  expect(committed).toHaveBeenCalledOnce();
  expect(abort).toHaveBeenCalledOnce();
  installationRuntime.unfreeze(TEST_NAMESPACE);
});

it("same-binding revalidation delays TUS start without aborting or replacing its bytes", async () => {
  tusSession();
  const lookup = deferred<[]>();
  const started = deferred();
  const abort = vi.fn(async () => undefined);
  vi.mocked(Upload).mockImplementation(function (_file, options) {
    return {
      findPreviousUploads: () => lookup.promise,
      abort,
      start: () => {
        started.resolve();
        options!.onSuccess!({} as never);
      },
    } as unknown as Upload;
  });
  const pending = uploadOriginal(target, new Blob([new Uint8Array(6 * 1024 * 1024 + 1)]));
  await vi.waitFor(() => expect(Upload).toHaveBeenCalledOnce());
  const ticket = installationRuntime.beginRevalidation();
  lookup.resolve([]);
  await installationRuntime.revalidate(ticket, TEST_NAMESPACE.installation_id, async () => ({
    ...TEST_NAMESPACE,
  }));
  await pending;
  await started.promise;
  expect(abort).not.toHaveBeenCalled();
  expect(installationRuntime.isCurrent(token)).toBe(true);
});
