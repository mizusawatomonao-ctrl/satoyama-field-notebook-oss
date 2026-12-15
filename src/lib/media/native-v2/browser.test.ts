import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstallationRuntime } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
const mocked = vi.hoisted(() => ({
  client: { auth: { getSession: vi.fn() } },
  resolve: vi.fn(),
  bound: vi.fn(),
}));
vi.mock("@/lib/supabase/client", () => ({ createClient: () => mocked.client }));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocked.bound }));
vi.mock("@/lib/installation/namespace", () => ({ resolveActiveNamespace: mocked.resolve }));
vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:60321",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "synthetic",
  }),
}));
vi.mock("@/lib/installation/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/installation/runtime")>();
  return {
    ...actual,
    installationRuntime: new actual.InstallationRuntime({
      createChannel: () => ({ postMessage() {}, close() {}, onmessage: null }),
      requestLock: async (_name, _mode, work) => work(),
    }),
  };
});
import { installationRuntime } from "@/lib/installation/runtime";
import { NativeMediaContext, withNativeMediaContext } from "./browser";
import { nativeMediaFeatures } from "./features";
vi.mock("server-only", () => ({}));

function setup() {
  const namespace: ActiveNamespace = {
    installation_id: randomUUID(),
    auth_context_id: randomUUID(),
    participant_id: randomUUID(),
    binding_id: randomUUID(),
    binding_epoch: 2,
    auth_kind: "permanent",
  };
  installationRuntime.activate(namespace);
  mocked.resolve.mockResolvedValue(namespace);
  mocked.client.auth.getSession.mockResolvedValue({
    data: { session: { access_token: "current.jwt.token", expires_at: Date.now() / 1000 + 3600 } },
    error: null,
  });
  mocked.bound.mockReturnValue({ storage: {} });
  const context = new NativeMediaContext(
    installationRuntime.capture(namespace)!,
    new AbortController().signal,
  );
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: "uncertain" }));
  vi.stubGlobal("fetch", transport);
  return { namespace, context, transport };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
describe("U3 current-bound API caller", () => {
  it("sends fresh Bearer and canonical installation/context; never cookies alone", async () => {
    const f = setup();
    await f.context.call({ action: "reconcile" });
    expect(f.transport).toHaveBeenCalledWith(
      "/api/media/native-v2",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: {
          Authorization: "Bearer current.jwt.token",
          "Content-Type": "application/json",
          "x-installation-id": f.namespace.installation_id,
          "x-auth-context-id": f.namespace.auth_context_id,
        },
      }),
    );
    mocked.client.auth.getSession.mockResolvedValueOnce({
      data: {
        session: { access_token: "refreshed.jwt.token", expires_at: Date.now() / 1000 + 3600 },
      },
      error: null,
    });
    expect((await f.context.headers()).Authorization).toBe("Bearer refreshed.jwt.token");
  });
  it.each(["logout", "binding", "epoch", "account", "expired", "anonymous"])(
    "refuses %s before API request",
    async (kind) => {
      const f = setup();
      if (kind === "logout")
        mocked.client.auth.getSession.mockResolvedValueOnce({
          data: { session: null },
          error: null,
        });
      if (kind === "expired")
        mocked.client.auth.getSession.mockResolvedValueOnce({
          data: { session: { expires_at: 1 } },
          error: null,
        });
      if (kind === "binding")
        mocked.resolve.mockResolvedValueOnce({ ...f.namespace, binding_id: randomUUID() });
      if (kind === "epoch")
        mocked.resolve.mockResolvedValueOnce({ ...f.namespace, binding_epoch: 3 });
      if (kind === "account")
        mocked.resolve.mockResolvedValueOnce({ ...f.namespace, participant_id: randomUUID() });
      if (kind === "anonymous") installationRuntime.invalidate(f.namespace);
      await expect(f.context.call({})).rejects.toThrow();
      expect(f.transport).not.toHaveBeenCalled();
    },
  );
  it("blocks while runtime revalidates and suppresses delayed results after identity change", async () => {
    const f = setup();
    installationRuntime.beginRevalidation();
    await expect(f.context.headers()).rejects.toThrow();
    installationRuntime.activate({ ...f.namespace, binding_epoch: 3 });
    await expect(f.context.headers()).rejects.toThrow();
    expect(f.transport).not.toHaveBeenCalled();
    const g = setup();
    g.transport.mockImplementationOnce(async () => {
      installationRuntime.invalidate(g.namespace);
      return Response.json({ status: "uncertain" });
    });
    await expect(g.context.call({})).rejects.toThrow();
  });
  it.each([503, 504, 500])("does not treat HTTP %s as success", async (status) => {
    const f = setup();
    f.transport.mockResolvedValueOnce(Response.json({ status: "finalized" }, { status }));
    expect(await f.context.call({})).toEqual({ status: "uncertain" });
  });
  it.each([400, 401, 403, 404])("distinguishes HTTP %s refusal", async (status) => {
    const f = setup();
    f.transport.mockResolvedValueOnce(new Response(null, { status }));
    await expect(f.context.call({})).rejects.toThrow();
  });
  it("aborts scoped standard Storage transport on context change; leaves shared client intact", async () => {
    const f = setup();
    const options = mocked.bound.mock.calls.at(-1)![2];
    expect(await options.accessToken()).toBe("current.jwt.token");
    installationRuntime.invalidate(f.namespace);
    expect(() =>
      options.global.fetch("http://127.0.0.1:60321/storage/v1/object/v2-media/exact", {}),
    ).toThrow();
    expect(f.transport).not.toHaveBeenCalled();
    expect(mocked.client).not.toHaveProperty("storage");
  });
  it("registers cancellation under the shared lock and rejects anonymous contexts", async () => {
    const f = setup();
    await expect(
      withNativeMediaContext(
        { ...f.namespace, auth_kind: "anonymous" },
        new AbortController().signal,
        async () => 1,
      ),
    ).rejects.toThrow();
    await expect(
      withNativeMediaContext(f.namespace, new AbortController().signal, async (context) => {
        installationRuntime.invalidate(f.namespace);
        expect(context.signal.aborted).toBe(true);
        return 1;
      }),
    ).rejects.toThrow();
    expect(new InstallationRuntime(null)).toBeDefined();
  });
  it("reports unavailable coordination instead of silently accepting a no-op", async () => {
    const f = setup();
    const blocked = vi
      .spyOn(installationRuntime, "withDispatchLock")
      .mockResolvedValueOnce(undefined);
    const work = vi.fn(async () => {});
    await expect(
      withNativeMediaContext(f.namespace, new AbortController().signal, work),
    ).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
    blocked.mockRestore();
  });
  it.each([undefined, "false", "TRUE", "1"])("flags default OFF for %s", (value) => {
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", value);
    vi.stubEnv("MEDIA_DELIVERY_ENABLED", value);
    expect(nativeMediaFeatures()).toEqual({ upload: false, delivery: false });
  });
  it("exposes only explicit server flags", () => {
    vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
    vi.stubEnv("MEDIA_DELIVERY_ENABLED", "true");
    expect(nativeMediaFeatures()).toEqual({ upload: true, delivery: true });
  });
});
