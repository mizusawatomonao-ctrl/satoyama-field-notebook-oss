import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "./config";

function message(child: ChildProcess, state: string) {
  return new Promise<Record<string, number | string>>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("worker timeout"));
    }, 15_000);
    const receive = (value: Record<string, number | string>) => {
      if (value.state === state) {
        cleanup();
        resolve(value);
      } else if (value.state === "failed") {
        cleanup();
        reject(new Error("worker failed"));
      }
    };
    const exited = () => {
      cleanup();
      reject(new Error("worker exited before acknowledgment"));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("message", receive);
      child.off("exit", exited);
    };
    child.on("message", receive);
    child.on("exit", exited);
  });
}
describe.skipIf(!STACK_AVAILABLE)("M4 emergency across independent processes", () => {
  it("existing Auth ban cancels both in-flight streams and denies GET/Range retries without touching Media", async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    const admin = createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const auth = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const email = `m4-emergency-${randomUUID()}@stack-test.local`,
      password = randomUUID() + "aA1!";
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw new Error("local test user unavailable");
    const subject = created.data.user.id;
    const dir = await mkdtemp(path.join(tmpdir(), "m4-emergency-"));
    const children: ChildProcess[] = [];
    try {
      const signed = await auth.auth.signInWithPassword({ email, password });
      if (signed.error || !signed.data.session) throw new Error("local test login unavailable");
      const token = signed.data.session.access_token;
      const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      const worker = path.join(dir, "worker.cjs");
      await build({
        entryPoints: [path.resolve("tests/fixtures/m4-emergency-worker.ts")],
        outfile: worker,
        bundle: true,
        platform: "node",
        format: "cjs",
        logLevel: "silent",
        plugins: [
          {
            name: "test-server-only",
            setup(b) {
              b.onResolve({ filter: /^server-only$/ }, () => ({
                path: "server-only",
                namespace: "test",
              }));
              b.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: "" }));
            },
          },
        ],
      });
      const ready = [],
        stopped = [];
      for (let i = 0; i < 2; i++) {
        const child = fork(worker, [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
        children.push(child);
        ready.push(message(child, "streaming"));
        stopped.push(message(child, "stopped"));
        child.send({
          base: SUPABASE_URL,
          key: SUPABASE_ANON_KEY,
          token,
          identity: {
            subject,
            anonymous: false,
            expiresAt: new Date(claims.exp * 1000).toISOString(),
            binding: "synthetic-no-db-writes",
          },
        });
      }
      const active = await Promise.all(ready);
      expect(active[0].pid).not.toBe(active[1].pid);
      const banned = await admin.auth.admin.updateUserById(subject, { ban_duration: "1h" });
      expect(banned.error).toBeNull();
      for (const result of await Promise.all(stopped)) {
        expect(result).toMatchObject({
          state: "stopped",
          canceled: 1,
          get: 401,
          range: 401,
          resolved: 1,
          finalized: 1,
        });
      }
      // Synthetic DB/Storage adapters in each child never connect or create scientific rows/audits.
    } finally {
      for (const child of children) child.kill();
      await admin.auth.admin.deleteUser(subject);
      await unlink(path.join(dir, "worker.cjs")).catch(() => {});
      await rmdir(dir);
    }
  });
});
