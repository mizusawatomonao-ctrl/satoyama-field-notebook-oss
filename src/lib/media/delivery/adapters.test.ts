import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createIdentityVerifier } from "./identity";
import { createStoragePreparer } from "./storage";
import { deliveryDbConfig, createDeliveryDb } from "./db";
import { forceStopMediaDeliveries, registerDelivery } from "./control";
import { GET, HEAD } from "../../../app/api/media/[id]/delivery/route";
import { POST as confirmObservationList } from "../../../app/api/media/observation-list/route";
import { type Selection } from "./protocol";

const { trace, fail, close, queries } = vi.hoisted(() => ({
  trace: [] as string[],
  fail: { commit: false, audit: false, caller: false },
  close: vi.fn(),
  queries: [] as unknown[][],
}));
vi.mock("pg", () => ({
  Client: class {
    on() {}
    async connect() {
      trace.push("connect");
    }
    async end() {
      close();
    }
    async query(sql: string, args?: unknown[]) {
      trace.push(sql);
      queries.push(args ?? []);
      if (sql.startsWith("select\n")) return { rows: [{ safe: !fail.caller }] };
      if (sql === "commit") {
        if (fail.commit) throw new Error("PRIVATE_COMMIT_UNCERTAIN");
        return { command: "COMMIT" };
      }
      if (sql.includes("authorize_")) {
        if (fail.audit) throw new Error("PRIVATE_AUDIT");
        return { rows: [{ payload: { request_id: id, authorized_at: new Date().toISOString() } }] };
      }
      return { rows: [{ payload: object }] };
    }
  },
}));
const id = "10000000-0000-4000-8000-000000000001";
const object = {
  request_id: id,
  storage_bucket: "media",
  storage_path: "owner/specific-file.mp4",
};
const selection: Selection = {
  media: id,
  objectClass: "original",
  version: null,
  range: "bytes=0-1",
};
const signal = new AbortController().signal;
const claims = {
  sub: id,
  iss: "https://project.test/auth/v1",
  aud: "authenticated",
  role: "authenticated",
  is_anonymous: false,
  exp: Math.floor(Date.now() / 1000) + 3600,
};
function token(changes = {}) {
  return `e30.${Buffer.from(JSON.stringify({ ...claims, ...changes })).toString("base64url")}.c2ln`;
}
const binding = {
  installation_id: id,
  auth_context_id: id,
  participant_id: id,
  binding_id: id,
  binding_epoch: 1,
  auth_kind: "permanent",
  context_state: "active",
};
function request(credential = token()) {
  return new Request("https://app.test/delivery", {
    headers: {
      authorization: `Bearer ${credential}`,
      "x-installation-id": id,
      "x-auth-context-id": id,
    },
  });
}
function authTransport(user: unknown = { id, is_anonymous: false }, row: unknown = binding) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(user))
    .mockResolvedValueOnce(Response.json([row]));
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  trace.length = 0;
  queries.length = 0;
  fail.commit = false;
  fail.audit = false;
  fail.caller = false;
  close.mockClear();
  forceStopMediaDeliveries();
});

describe("M4-B adapters", () => {
  it.each([
    [undefined, "true", "true", 404],
    ["false", "true", "true", 404],
    ["TRUE", "true", "true", 404],
    ["1", "true", "true", 404],
    ["true", "false", "true", 404],
    ["true", "true", "false", 404],
    ["true", "true", "true", 400],
  ])("gates list POST before Auth and DB (%s, %s, %s)", async (resume, delivery, cache, status) => {
    vi.stubEnv("V2_OWNER_OBSERVATION_LIST_RESUME_ENABLED", resume);
    vi.stubEnv("MEDIA_DELIVERY_ENABLED", delivery);
    vi.stubEnv("MEDIA_DERIVATIVE_CACHE_ENABLED", cache);
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    const response = await confirmObservationList(
      new Request("https://app.test/api/media/observation-list", {
        method: "POST",
        body: "invalid JSON",
      }),
    );
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("");
    expect(transport).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
  });

  it("account heartbeat uses the original Auth token without touching binding, Media or audit RPCs", async () => {
    const transport = authTransport();
    const verify = createIdentityVerifier("https://project.test", "key", transport);
    const incoming = request();
    const identity = await verify(incoming, signal);
    transport.mockResolvedValue(Response.json({ id, is_anonymous: false }));
    await verify.accountActive(incoming, identity, signal);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[2][0]).toBe("https://project.test/auth/v1/user");
    incoming.headers.set("authorization", `Bearer ${token().replace(/c2ln$/, "b3RoZXI")}`);
    await expect(verify.accountActive(incoming, identity, signal)).rejects.toMatchObject({
      status: 401,
    });
    expect(transport).toHaveBeenCalledTimes(3);
  });
  it("an account heartbeat fails closed on ban and cannot accept a changed verified identity", async () => {
    const transport = authTransport();
    const verify = createIdentityVerifier("https://project.test", "key", transport);
    const incoming = request();
    const identity = await verify(incoming, signal);
    transport.mockResolvedValue(new Response(null, { status: 403 }));
    await expect(verify.accountActive(incoming, identity, signal)).rejects.toMatchObject({
      status: 401,
    });
    transport.mockResolvedValue(Response.json({ id, is_anonymous: false }));
    await expect(
      verify.accountActive(
        incoming,
        { ...identity, expiresAt: "2099-01-01T00:00:00.000Z" },
        signal,
      ),
    ).rejects.toMatchObject({ status: 401 });
  });
  it("default-disabled GET and explicit HEAD produce no body and need no credentials", async () => {
    for (const flag of [undefined, "false", "TRUE", "1", ""]) {
      vi.stubEnv("MEDIA_DELIVERY_ENABLED", flag);
      const r = await GET(request(), { params: Promise.resolve({ id }) });
      expect(r.status).toBe(404);
      expect(await r.text()).toBe("");
    }
    expect(HEAD().status).toBe(405);
    expect(trace).toEqual([]);
    vi.stubEnv("MEDIA_DELIVERY_ENABLED", "true");
    const failed = await GET(request(), { params: Promise.resolve({ id }) });
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe("");
  });
  it("Auth verifies the original token before decoding expiry and rechecks complete installation binding", async () => {
    const transport = authTransport();
    const evidence = await createIdentityVerifier(
      "https://project.test",
      "publishable",
      transport,
    )(request(), signal);
    expect(evidence).toEqual({
      subject: id,
      anonymous: false,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      binding: JSON.stringify([id, id, id, id, 1, "permanent"]),
    });
    expect(transport.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: `Bearer ${token()}` },
      cache: "no-store",
      redirect: "error",
      signal,
    });
    expect(transport.mock.calls[1][1]).toMatchObject({
      body: JSON.stringify({ p_installation_id: id }),
      headers: { Authorization: `Bearer ${token()}` },
    });
  });
  it.each([null, "", "not-a-JWT"])(
    "missing or malformed credential %s is refused before Auth/DB",
    async (value) => {
      const transport = authTransport();
      const req = request(value ?? "");
      if (value === null) req.headers.delete("authorization");
      await expect(
        createIdentityVerifier("https://project.test", "key", transport)(req, signal),
      ).rejects.toMatchObject({ status: 401 });
      expect(transport).not.toHaveBeenCalled();
    },
  );
  it("Auth denial cannot be replaced by decoded claims or user_metadata", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("PRIVATE_AUTH_DETAILS", { status: 401 }));
    await expect(
      createIdentityVerifier("https://project.test", "key", transport)(request(), signal),
    ).rejects.toMatchObject({ status: 401 });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each([
    { sub: "other" },
    { iss: "https://wrong-project.test/auth/v1" },
    { exp: 0 },
    { exp: null },
    { is_anonymous: true },
    { role: "service_role" },
    { aud: "wrong" },
  ])("invalid verified credential claims %# are refused", async (patch) => {
    const transport = authTransport();
    await expect(
      createIdentityVerifier(
        "https://project.test",
        "key",
        transport,
      )(request(token(patch)), signal),
    ).rejects.toMatchObject({ status: 401 });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each([
    { context_state: "retired" },
    { auth_context_id: "other" },
    { installation_id: "other" },
    { binding_id: "bad" },
    { binding_epoch: 0 },
    { auth_kind: "anonymous" },
  ])("installation context %# fails closed", async (patch) => {
    await expect(
      createIdentityVerifier(
        "https://project.test",
        "key",
        authTransport(undefined, { ...binding, ...patch }),
      )(request(), signal),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("Storage fetch uses only exact registry bucket/key, original range and server credential", async () => {
    const response = new Response(new Uint8Array([1, 2]), { status: 206 });
    const transport = vi.fn<typeof fetch>().mockResolvedValue(response);
    expect(
      await createStoragePreparer("https://project.test", "SERVER_KEY", transport)(
        object,
        selection,
        signal,
      ),
    ).toBe(response);
    expect(transport).toHaveBeenCalledWith(
      "https://project.test/storage/v1/object/authenticated/media/owner/specific-file.mp4",
      expect.objectContaining({
        headers: {
          apikey: "SERVER_KEY",
          Authorization: "Bearer SERVER_KEY",
          "Accept-Encoding": "identity",
          Range: "bytes=0-1",
        },
        cache: "no-store",
        redirect: "error",
        signal,
      }),
    );
  });
  it.each([
    "../secret",
    "owner/%2Fsecret",
    "owner/file?token=secret",
    "path/../secret",
    "/absolute",
    "path//file",
    "path\\file",
    "path\u0000file",
  ])("unsafe registry path %s fails before fetch", async (path) => {
    const transport = vi.fn<typeof fetch>();
    await expect(
      createStoragePreparer("https://project.test", "key", transport)(
        { ...object, storage_path: path },
        selection,
        signal,
      ),
    ).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
  it.each([302, 404, 403, 500, 416])(
    "Storage status %s is never released and is canceled",
    async (status) => {
      const cancel = vi.fn();
      const response = new Response(new ReadableStream({ cancel }), {
        status,
        headers: { location: "https://evil.test/PRIVATE_PATH" },
      });
      await expect(
        createStoragePreparer(
          "https://project.test",
          "key",
          vi.fn<typeof fetch>().mockResolvedValue(response),
        )(object, selection, signal),
      ).rejects.toThrow("media_delivery_unavailable");
      expect(cancel).toHaveBeenCalled();
    },
  );
  it("dedicated DB uses TLS verification and refuses URL SSL overrides/privileged caller names", () => {
    const config = deliveryDbConfig({
      MEDIA_DELIVERY_DATABASE_URL: "postgresql://m4b_login:secret@db.test/database",
      MEDIA_DELIVERY_DATABASE_CA: "TEST_CA",
    });
    expect(config.ssl).toEqual({ rejectUnauthorized: true, ca: "TEST_CA" });
    for (const user of [
      "postgres",
      "supabase_admin",
      "service_role",
      "authenticator",
      "authenticated",
      "anon",
    ])
      expect(() =>
        deliveryDbConfig({ MEDIA_DELIVERY_DATABASE_URL: `postgresql://${user}:secret@db.test/db` }),
      ).toThrow();
    expect(() =>
      deliveryDbConfig({
        MEDIA_DELIVERY_DATABASE_URL: "postgresql://login:secret@db.test/db?sslmode=require",
      }),
    ).toThrow();
    expect(() =>
      deliveryDbConfig({
        MEDIA_DELIVERY_DATABASE_URL: "postgresql://login:secret@db.test/db",
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
      }),
    ).toThrow();
  });
  it("DB final transaction is READ COMMITTED / SET LOCAL ROLE / mandatory audit / immediate acknowledged COMMIT", async () => {
    const db = createDeliveryDb({});
    await db.finalize(
      object,
      { subject: id, anonymous: false, expiresAt: "2099-01-01", binding: "x" },
      selection,
      signal,
    );
    expect(trace.slice(-4)).toEqual([
      "begin isolation level read committed",
      "set local role media_delivery_server",
      "select private.authorize_original_media_delivery($1,$2,$3,$4) payload",
      "commit",
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(queries.at(-2)).toEqual([id, id, false, "2099-01-01"]);
  });
  it("derivative finalization cannot call original audit entry or substitute object class", async () => {
    await createDeliveryDb({}).finalize(
      object,
      { subject: id, anonymous: false, expiresAt: "2099-01-01", binding: "x" },
      { ...selection, objectClass: "preview", version: 1 },
      signal,
    );
    expect(trace).toContain(
      "select private.authorize_derivative_media_delivery($1,$2,$3,$4) payload",
    );
    expect(trace.join()).not.toContain("authorize_original");
  });
  it.each(["commit", "audit", "caller"])(
    "DB %s failure returns no reusable decision and destroys connection",
    async (key) => {
      fail[key as keyof typeof fail] = true;
      await expect(
        createDeliveryDb({}).finalize(
          object,
          { subject: id, anonymous: false, expiresAt: "2099-01-01", binding: "x" },
          selection,
          signal,
        ),
      ).rejects.toThrow("media_delivery_unavailable");
      expect(close).toHaveBeenCalled();
    },
  );
  it("emergency control interrupts only selected subjects and unregister removes completed streams", () => {
    const a = vi.fn(),
      b = vi.fn(),
      c = vi.fn();
    registerDelivery("a", a);
    registerDelivery("b", b);
    const remove = registerDelivery("a", c);
    remove();
    forceStopMediaDeliveries("a");
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    expect(c).not.toHaveBeenCalled();
  });
});

it("the second verification cannot substitute another token with the same subject/expiry", async () => {
  const transport = authTransport();
  const verify = createIdentityVerifier("https://project.test", "key", transport);
  const incoming = request();
  await verify(incoming, signal);
  incoming.headers.set("authorization", `Bearer ${token({ session_id: "another-session" })}`);
  await expect(verify(incoming, signal)).rejects.toMatchObject({ status: 401 });
  expect(transport).toHaveBeenCalledTimes(2);
});
