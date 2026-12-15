import { randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
const query = vi.hoisted(() => vi.fn());
vi.mock("pg", () => ({
  Client: class {
    on() {}
    async connect() {}
    query = query;
    async end() {}
  },
}));
import { createTestDeleteDb, DELETE_CALLER_CHECK, TestDeleteRejected } from "./server";
const identity = {
  subject: randomUUID(),
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00Z",
  binding: "[]",
  authSessionId: randomUUID(),
};
beforeEach(() => {
  query.mockReset();
});
test.each(["acknowledged rollback", "lost rollback", "lost commit", "rollback instead of commit"])(
  "%s is classified without repeating a mutation",
  async (kind) => {
    query.mockImplementation(async (sql: string) => {
      if (sql === DELETE_CALLER_CHECK) return { rows: [{ safe: true }] };
      if (sql.startsWith("select private.test_delete_ui")) {
        if (kind === "acknowledged rollback" || kind === "lost rollback")
          throw Object.assign(new Error("private SQL rejection"), { code: "42501" });
        return { rows: [{ payload: { job_id: randomUUID(), state: "active" } }] };
      }
      if (sql === "rollback") {
        if (kind === "lost rollback") throw new Error("transport lost");
        return { command: "ROLLBACK" };
      }
      if (sql === "commit") {
        if (kind === "lost commit")
          throw Object.assign(new Error("COMMIT response lost"), { code: "42501" });
        return { command: "ROLLBACK" };
      }
      return { rows: [], command: "BEGIN" };
    });
    const run = createTestDeleteDb({}).ui(identity, "request", randomUUID(), randomUUID(), {});
    if (kind === "acknowledged rollback")
      await expect(run).rejects.toBeInstanceOf(TestDeleteRejected);
    else await expect(run).rejects.toThrow("test_delete_unknown_or_unavailable");
    expect(
      query.mock.calls.filter(([sql]) => sql.startsWith("select private.test_delete_ui")),
    ).toHaveLength(1);
  },
);
