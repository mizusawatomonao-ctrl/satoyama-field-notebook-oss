import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const state = vi.hoisted(() => ({
  trace: [] as string[],
  commitFailure: false,
  wrongReceipt: false,
}));
vi.mock("pg", () => ({
  Client: class {
    calls = 0;
    on() {}
    async connect() {
      state.trace.push("connect");
    }
    async end() {
      state.trace.push("end");
    }
    async query(sql: string, values?: string[]) {
      state.trace.push(sql);
      if (sql === "commit" && state.commitFailure) throw new Error("PRIVATE_CONNECTION_FAILURE");
      if (sql.includes("register_m6_survey_approval")) {
        this.calls++;
        const intent = JSON.parse(values![0]);
        return {
          rows: [
            {
              receipt: {
                status: this.calls === 1 ? "registered" : "replayed",
                operation_id: state.wrongReceipt ? "bad" : intent.target.operation_id,
                survey_id: intent.target.survey_id,
                revision: intent.target.approval_revision,
                approval_audit_id: "10000000-0000-4000-8000-000000000099",
              },
            },
          ],
        };
      }
      return { command: sql === "commit" ? "COMMIT" : "OK" };
    }
  },
}));
vi.mock("../m6-inventory/byte-verification", () => ({
  prepareByteVerification: vi.fn((_inventory, index) => ({ manifests: index.manifests })),
}));
import { createLocalM6AtomicWriter, localApprovalDbConfig } from "./atomic-writer";
const subject = randomUUID();
const context = {
  installation_id: randomUUID(),
  auth_context_id: randomUUID(),
  participant_id: randomUUID(),
  binding_id: randomUUID(),
  binding_epoch: 1,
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
  source_survey_updated_at: "2026-10-01T01:00:00.123456Z",
  site_role_generation: 1,
  intended_manifest_revision: 9,
  manifest_format_version: 1,
  manifest_digest_sha256: "ab".repeat(32),
};
function setup() {
  const transport = vi.fn<typeof fetch>(async (url) => {
    state.trace.push(String(url));
    return Response.json(
      String(url).endsWith("/auth/v1/user") ? { id: subject, is_anonymous: false } : [context],
    );
  });
  const config = {
    projectUrl: "http://127.0.0.1:54321",
    publishableKey: "synthetic",
    transport,
    connectionString: "postgresql://dedicated:synthetic@127.0.0.1:55494/m6_writer_test",
    material: {
      inventory: {},
      index: {
        manifests: [
          { survey_id: target.survey_id, manifest_digest_sha256: target.manifest_digest_sha256 },
        ],
      },
      manifests: [
        {
          manifest: {
            target: { survey_id: target.survey_id },
            format_version: 1,
            records: { surveys: [{ id: target.survey_id }] },
          },
        },
      ],
    },
  };
  return { transport, config, run: createLocalM6AtomicWriter(config) };
}
function request() {
  const token = `e30.${Buffer.from(
    JSON.stringify({
      sub: subject,
      iss: "http://127.0.0.1:54321/auth/v1",
      aud: "authenticated",
      role: "authenticated",
      is_anonymous: false,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString("base64url")}.c2ln`;
  return new Request("http://127.0.0.1/unused", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-installation-id": context.installation_id,
      "x-auth-context-id": context.auth_context_id,
    },
    body: JSON.stringify(target),
  });
}
beforeEach(() => {
  state.trace = [];
  state.commitFailure = false;
  state.wrongReceipt = false;
});
describe("M6 local writer transport/commit boundary", () => {
  it("verifies Auth/binding before SQL and only Auth /user under retained locks before COMMIT", async () => {
    const s = setup();
    expect((await s.run(request(), new AbortController().signal)).status).toBe("registered");
    const registers = state.trace
      .map((item, i) => (item.includes("register_m6_survey_approval") ? i : -1))
      .filter((i) => i >= 0);
    const auths = state.trace
      .map((item, i) => (item.endsWith("/auth/v1/user") ? i : -1))
      .filter((i) => i >= 0);
    expect(auths[0]).toBeLessThan(registers[0]);
    expect(registers[0]).toBeLessThan(auths[1]);
    expect(auths[1]).toBeLessThan(registers[1]);
    expect(registers[1]).toBeLessThan(state.trace.indexOf("commit"));
    expect(state.trace.at(-1)).toBe("end");
    expect(
      state.trace.filter((s) => s.endsWith("/ensure_device_installation_context")),
    ).toHaveLength(1);
  });
  it("does not report success or retry when COMMIT acknowledgement is lost", async () => {
    state.commitFailure = true;
    await expect(setup().run(request(), new AbortController().signal)).rejects.toThrow(
      "m6_approval_outcome_uncertain",
    );
    expect(state.trace.filter((s) => s === "commit")).toHaveLength(1);
    expect(state.trace).not.toContain("rollback");
    expect(state.trace.at(-1)).toBe("end");
  });
  it("rolls back a malformed receipt before COMMIT without exposing upstream details", async () => {
    state.wrongReceipt = true;
    await expect(setup().run(request(), new AbortController().signal)).rejects.toThrow(
      "m6_approval_rejected",
    );
    expect(state.trace).toContain("rollback");
    expect(state.trace).not.toContain("commit");
  });
  it("rejects cancellation before starting Auth or DB work", async () => {
    const s = setup(),
      abort = new AbortController();
    abort.abort();
    await expect(s.run(request(), abort.signal)).rejects.toThrow("m6_approval_rejected");
    expect(state.trace).toEqual([]);
  });
  it("pins explicit loopback DB settings without inherited credentials or URL overrides", () => {
    expect(
      localApprovalDbConfig("postgresql://dedicated:synthetic@127.0.0.1:55494/m6_writer_test"),
    ).toMatchObject({
      host: "127.0.0.1",
      port: 55494,
      database: "m6_writer_test",
      user: "dedicated",
      ssl: false,
    });
    for (const url of [
      "postgresql://dedicated:secret@db.example:5432/m6_writer_test",
      "postgresql://dedicated@127.0.0.1:55494/m6_writer_test",
      "postgresql://dedicated:secret@127.0.0.1:55494/postgres",
      "postgresql://dedicated:secret@127.0.0.1:55494/m6_writer_test?options=-crole=postgres",
    ])
      expect(() => localApprovalDbConfig(url)).toThrow();
    expect(
      localApprovalDbConfig("postgresql://dedicated:synthetic@127.0.0.1:55522/postgres", true)
        .database,
    ).toBe("postgres");
    expect(() =>
      localApprovalDbConfig("postgresql://dedicated:synthetic@remote.example:55522/postgres", true),
    ).toThrow();
    const s = setup();
    expect(() =>
      createLocalM6AtomicWriter({ ...s.config, projectUrl: "https://project.example" }),
    ).toThrow("m6_local_writer_unavailable");
  });
});
