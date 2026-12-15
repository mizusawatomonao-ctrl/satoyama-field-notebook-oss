import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import {
  getOrCreateInstallationId,
  isValidInstallationId,
  resolveActiveNamespace,
  NamespaceTransportError,
} from "./namespace";

const client = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: { getSession: client.session },
    rpc: client.rpc,
  }),
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function memoryStorage(initial: string | null) {
  let value = initial;
  return {
    getItem: vi.fn(() => value),
    setItem: vi.fn((_key: string, next: string) => {
      value = next;
    }),
  };
}

describe("installation bootstrap identifier", () => {
  it("reuses a valid random UUID and does not rewrite it", () => {
    const existing = "123e4567-e89b-42d3-a456-426614174000";
    const storage = memoryStorage(existing);
    expect(getOrCreateInstallationId(storage)).toBe(existing);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("rejects malformed persisted input and replaces it with a cryptographic UUID", () => {
    const storage = memoryStorage("../../not-an-installation");
    const created = getOrCreateInstallationId(storage);
    expect(created).not.toBe("../../not-an-installation");
    expect(isValidInstallationId(created)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledWith("satoyama.installation-id.v1", created);
  });
});

describe("server-backed namespace resolution", () => {
  it.each([0, 503])(
    "marks unavailable transport %s distinctly from a rejected context",
    async (status) => {
      vi.stubGlobal("localStorage", memoryStorage(TEST_NAMESPACE.installation_id));
      client.session.mockResolvedValue({ data: { session: {} }, error: null });
      client.rpc.mockResolvedValue({ data: null, error: new Error("unavailable"), status });
      await expect(resolveActiveNamespace()).rejects.toBeInstanceOf(NamespaceTransportError);
      client.rpc.mockResolvedValue({ data: null, error: new Error("rejected"), status: 403 });
      await expect(resolveActiveNamespace()).rejects.not.toBeInstanceOf(NamespaceTransportError);
      client.rpc.mockResolvedValue({
        data: [{ context_state: "frozen" }],
        error: null,
        status: 200,
      });
      await expect(resolveActiveNamespace()).rejects.not.toBeInstanceOf(NamespaceTransportError);
    },
  );
  it("does not attempt RPC while offline and never treats cached session as canonical identity", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    await expect(resolveActiveNamespace()).rejects.toBeInstanceOf(NamespaceTransportError);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(client.session).not.toHaveBeenCalled();
  });
  it("uses the existing RPC with abort support and returns an immutable full binding", async () => {
    vi.stubGlobal("localStorage", memoryStorage(TEST_NAMESPACE.installation_id));
    client.session.mockResolvedValue({ data: { session: {} }, error: null });
    const abortSignal = vi.fn();
    const result = Promise.resolve({
      data: [{ ...TEST_NAMESPACE, context_state: "active" }],
      error: null,
    });
    abortSignal.mockReturnValue(result);
    client.rpc.mockReturnValue(Object.assign(result, { abortSignal }));
    const signal = new AbortController().signal;
    expect(await resolveActiveNamespace(signal)).toEqual(TEST_NAMESPACE);
    expect(Object.isFrozen(await resolveActiveNamespace(signal))).toBe(true);
    expect(client.rpc).toHaveBeenCalledWith("ensure_device_installation_context", {
      p_installation_id: TEST_NAMESPACE.installation_id,
    });
    expect(abortSignal).toHaveBeenCalledWith(signal);
  });

  it.each(["session failure", "signed out", "aborted"])(
    "does not resolve an unsafe %s",
    async (kind) => {
      client.session.mockResolvedValue({
        data: { session: kind === "signed out" ? null : {} },
        error: kind === "session failure" ? new Error("synthetic") : null,
      });
      const controller = new AbortController();
      if (kind === "aborted") controller.abort();
      if (kind === "signed out") expect(await resolveActiveNamespace(controller.signal)).toBeNull();
      else
        await expect(resolveActiveNamespace(controller.signal)).rejects.toThrow(
          "installation_context_unavailable",
        );
      expect(client.rpc).not.toHaveBeenCalled();
    },
  );

  it.each(["inactive", "missing", "RPC error"])("fails closed on %s context", async (kind) => {
    vi.stubGlobal("localStorage", memoryStorage(TEST_NAMESPACE.installation_id));
    client.session.mockResolvedValue({ data: { session: {} }, error: null });
    client.rpc.mockResolvedValue({
      data:
        kind === "missing"
          ? []
          : [{ ...TEST_NAMESPACE, context_state: kind === "inactive" ? "inactive" : "active" }],
      error: kind === "RPC error" ? new Error("synthetic") : null,
    });
    await expect(resolveActiveNamespace()).rejects.toThrow("installation_context_unavailable");
  });
});
