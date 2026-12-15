import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const { trace, fail } = vi.hoisted(() => ({
  trace: [] as string[],
  fail: { commit: false, caller: false, installed: true as boolean | undefined },
}));
vi.mock("pg", () => ({
  Client: class {
    on() {}
    async connect() {}
    async end() {
      trace.push("end");
    }
    async query(sql: string) {
      trace.push(sql);
      if (sql.startsWith("select\n")) return { rows: [{ safe: !fail.caller }] };
      if (sql.startsWith("select to_regclass")) return { rows: [{ installed: fail.installed }] };
      if (sql === "commit") {
        if (fail.commit) throw new Error("SECRET_COMMIT_LOST");
        return { command: "COMMIT" };
      }
      return {
        rows: [
          {
            payload: {
              reservation: { id: "reservation", operation_id: "operation" },
              receipt: null,
            },
          },
        ],
      };
    }
  },
}));
import { createUploadDb, uploadDbConfig } from "./db";
const identity = { subject: "subject", anonymous: false, expiresAt: "2099-01-01", binding: "[]" };
afterEach(() => {
  trace.length = 0;
  fail.commit = false;
  fail.caller = false;
  fail.installed = true;
});
describe("native dedicated DB transport", () => {
  it("uses its own role and acknowledges COMMIT before returning", async () => {
    const db = createUploadDb({ connectionString: "postgres://synthetic:password@localhost/test" });
    await db.inspect(
      identity,
      { reservationId: "reservation", operationId: "operation" },
      AbortSignal.timeout(1000),
    );
    expect(trace).toContain("set local role media_upload_server");
    expect(trace.indexOf("commit")).toBeLessThan(trace.indexOf("end"));
  });
  it.each(["commit", "caller"] as const)(
    "refuses %s errors and exposes no SQL or secret",
    async (field) => {
      fail[field] = true;
      const db = createUploadDb({});
      await expect(
        db.inspect(
          identity,
          { reservationId: "reservation", operationId: "operation" },
          AbortSignal.timeout(1000),
        ),
      ).rejects.toThrow("native_media_unavailable");
      expect(trace.at(-1)).toBe("end");
    },
  );
  it("uses the legacy entry only when the DB proves that the permit table is absent", async () => {
    fail.installed = false;
    await createUploadDb({}).inspect(
      identity,
      { reservationId: "reservation", operationId: "operation" },
      AbortSignal.timeout(1000),
    );
    expect(trace).toContain("select private.inspect_native_media_upload($1,$2,$3,$4,$5) payload");
    expect(trace.some((sql) => sql.includes("inspect_native_media_upload_bound("))).toBe(false);
  });
  it("refuses an unknown schema capability instead of falling back to the legacy entry", async () => {
    fail.installed = undefined;
    await expect(
      createUploadDb({}).inspect(
        identity,
        { reservationId: "reservation", operationId: "operation" },
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow("native_media_unavailable");
    expect(trace.some((sql) => sql.includes("select private.inspect"))).toBe(false);
    expect(trace).not.toContain("commit");
  });
  it("requires dedicated TLS config with no URL SSL overrides", () => {
    const env = {
      NATIVE_MEDIA_UPLOAD_DATABASE_URL: "postgresql://native_login:secret@example.test/database",
    };
    expect(uploadDbConfig(env).ssl).toEqual({ rejectUnauthorized: true });
    expect(() =>
      uploadDbConfig({
        ...env,
        NATIVE_MEDIA_UPLOAD_DATABASE_URL: env.NATIVE_MEDIA_UPLOAD_DATABASE_URL + "?sslmode=disable",
      }),
    ).toThrow();
    expect(() => uploadDbConfig({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" })).toThrow();
    expect(() =>
      uploadDbConfig({
        NATIVE_MEDIA_UPLOAD_DATABASE_URL: "postgresql://postgres:secret@example.test/database",
      }),
    ).toThrow();
  });
});
