import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createM6ApprovalIntake } from "./approval-intake";

const subject = randomUUID();
const binding = {
  installation_id: randomUUID(),
  auth_context_id: randomUUID(),
  participant_id: randomUUID(),
  binding_id: randomUUID(),
  binding_epoch: 3,
  auth_kind: "permanent",
  context_state: "active",
};
const target = {
  consent: "approve_this_survey_only",
  operation_id: randomUUID(),
  approval_revision: 1,
  survey_id: randomUUID(),
  intended_program_id: randomUUID(),
  site_id: randomUUID(),
  source_survey_updated_at: "2026-10-01T08:00:00.123456+09:00",
  site_role_generation: 2,
  intended_manifest_revision: 7,
  manifest_format_version: 1,
  manifest_digest_sha256: "ab".repeat(32),
};
function credential(patch = {}) {
  return `e30.${Buffer.from(
    JSON.stringify({
      sub: subject,
      iss: "https://local-project.test/auth/v1",
      aud: "authenticated",
      role: "authenticated",
      is_anonymous: false,
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...patch,
    }),
  ).toString("base64url")}.c2ln`;
}
function request(body: unknown = target, token = credential()) {
  return new Request("https://unused.test", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-installation-id": binding.installation_id,
      "x-auth-context-id": binding.auth_context_id,
    },
    body: JSON.stringify(body),
  });
}
function setup(user = { id: subject, is_anonymous: false }, context = binding) {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(user))
    .mockResolvedValueOnce(Response.json([context]));
  return {
    transport,
    intake: createM6ApprovalIntake("https://local-project.test", "publishable", transport),
  };
}
const signal = () => new AbortController().signal;
const rejected = { message: "m6_approval_request_rejected" };

describe("M6 single-target authenticated intent intake (no writer)", () => {
  it("cancels a pending body read before starting Auth", async () => {
    const s = setup();
    const abort = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const req = new Request("https://unused.test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    const pending = s.intake(req, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject(rejected);
    expect(cancel).toHaveBeenCalled();
    expect(s.transport).not.toHaveBeenCalled();
  });
  it("binds exact consent to the existing verified permanent Auth/binding tuple", async () => {
    const s = setup();
    const token = credential();
    const result = await s.intake(request(target, token), signal());
    expect(result.status).toBe("authenticated_intent_only");
    expect(result.target).toEqual(target);
    expect(result.actor).toMatchObject({
      auth_subject: subject,
      participant_id: binding.participant_id,
      binding_id: binding.binding_id,
      binding_epoch: 3,
      installation_id: binding.installation_id,
      auth_context_id: binding.auth_context_id,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.actor)).toBe(true);
    expect(Object.isFrozen(result.target)).toBe(true);
    expect(s.transport).toHaveBeenCalledTimes(2);
    const calls = s.transport.mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      "https://local-project.test/auth/v1/user",
      "https://local-project.test/rest/v1/rpc/ensure_device_installation_context",
    ]);
    for (const [, options] of calls) {
      expect(options?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      expect(options).toMatchObject({ cache: "no-store", redirect: "error" });
    }
    expect(JSON.stringify(result)).not.toContain(token);
    expect(result).not.toHaveProperty("readiness");
    expect(result).not.toHaveProperty("approved");
  });
  it.each([
    { consent: undefined },
    { consent: "approve_all" },
    { survey_id: [randomUUID()] },
    { actor_auth_subject: subject },
    { actor_binding_id: binding.binding_id },
    { intended_manifest_revision: 0 },
    { approval_revision: 1.5 },
    { site_role_generation: Number.MAX_SAFE_INTEGER + 1 },
    { manifest_digest_sha256: "A".repeat(64) },
    { manifest_format_version: 0 },
    { source_survey_updated_at: "2026-10-01" },
  ])("rejects malformed consent/target and caller identity before Auth: %j", async (patch) => {
    const s = setup();
    await expect(s.intake(request({ ...target, ...patch }), signal())).rejects.toMatchObject(
      rejected,
    );
    expect(s.transport).not.toHaveBeenCalled();
  });
  it.each([
    { role: "service_role" },
    { sub: randomUUID() },
    { iss: "https://other.test/auth/v1" },
    { exp: 1 },
  ])("rejects wrong-project, service-role, mismatched or expired claims: %j", async (patch) => {
    const s = setup();
    await expect(s.intake(request(target, credential(patch)), signal())).rejects.toMatchObject(
      rejected,
    );
  });
  it("requires project Auth verification even for a well-formed token", async () => {
    const s = setup();
    s.transport.mockReset().mockResolvedValueOnce(new Response("PRIVATE_AUTH", { status: 401 }));
    await expect(s.intake(request(), signal())).rejects.toMatchObject(rejected);
    expect(s.transport).toHaveBeenCalledTimes(1);
  });
  it("rejects a genuinely verified anonymous binding", async () => {
    const s = setup({ id: subject, is_anonymous: true }, { ...binding, auth_kind: "anonymous" });
    await expect(
      s.intake(request(target, credential({ is_anonymous: true })), signal()),
    ).rejects.toMatchObject(rejected);
  });
  it.each([{ auth_context_id: randomUUID() }, { binding_epoch: 0 }, { context_state: "revoked" }])(
    "rejects a mismatched, revoked or invalid installation binding: %j",
    async (patch) => {
      const s = setup(undefined, { ...binding, ...patch });
      await expect(s.intake(request(), signal())).rejects.toMatchObject(rejected);
    },
  );
  it("bounds the body, requires POST JSON and honors cancellation without leaking details", async () => {
    const s = setup();
    for (const req of [
      request({ ...target, secret: "PRIVATE".repeat(1000) }),
      new Request("https://unused.test", { method: "GET" }),
      new Request("https://unused.test", { method: "POST", body: "PRIVATE_MALFORMED" }),
    ])
      await expect(s.intake(req, signal())).rejects.toMatchObject(rejected);
    const abort = new AbortController();
    abort.abort();
    await expect(s.intake(request(), abort.signal)).rejects.toMatchObject(rejected);
    expect(s.transport).not.toHaveBeenCalled();
  });
});
