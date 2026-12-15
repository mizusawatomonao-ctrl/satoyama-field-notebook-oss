import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";
import { labels, type Label } from "../fixtures/m3-media";
import { closeDb, committed } from "../fixtures/m4-delivery";
import { dedicatedDeliveryCaller } from "../fixtures/m4b-server";
import { deliver } from "../../src/lib/media/delivery/protocol";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createStoragePreparer } from "../../src/lib/media/delivery/storage";
import { registerDelivery, forceStopMediaDeliveries } from "../../src/lib/media/delivery/control";

// Explicit local-only credential. Never use a linked/Hosted project or emit keys.
const storageKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
afterAll(closeDb);
async function bridge(response: Response, output: ServerResponse) {
  output.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    output.end();
    return;
  }
  const reader = response.body.getReader();
  output.once("close", () => {
    void reader.cancel().catch(() => {});
  });
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      if (!output.write(item.value)) await once(output, "drain");
    }
    output.end();
  } catch {
    output.destroy();
  } finally {
    reader.releaseLock();
  }
}

describe.skipIf(!STACK_AVAILABLE)("M4-B real Auth + Storage + DB + HTTP streaming", () => {
  it("delivers a 27 MiB original and independent Range, denies viewer/other/revoke, never falls back from missing derivative", async () => {
    expect(storageKey, "local Storage server test key must be provided").not.toBe("");
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    const users = {} as Record<Label, { id: string; email: string }>;
    const credentials = {} as Record<Label, string>;
    const contexts = {} as Record<Label, Record<string, string>>;
    const storage = createClient(SUPABASE_URL, storageKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    for (const label of labels) {
      const auth = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const email = `m4b-${label}-${randomUUID()}@stack-test.local`;
      const { data, error } = await auth.auth.signUp({
        email,
        password: "Passw0rd!m4b-local-test",
      });
      if (error || !data.session || !data.user) throw new Error("local M4B sign-up failed");
      users[label] = { id: data.user.id, email };
      credentials[label] = data.session.access_token;
      const installation = randomUUID();
      const context = await auth.rpc("ensure_device_installation_context", {
        p_installation_id: installation,
      });
      expect(context.error).toBeNull();
      contexts[label] = {
        "x-installation-id": installation,
        "x-auth-context-id": context.data[0].auth_context_id,
      };
    }
    const caller = await dedicatedDeliveryCaller();
    try {
      await committed(async (f) => {
        const body = Buffer.alloc(27 * 1024 * 1024, 0x47);
        let path = "";
        const verify = createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY);
        const realPrepare = createStoragePreparer(SUPABASE_URL, storageKey);
        const server = createServer((input, output) => {
          const control = new AbortController();
          output.once("close", () => {
            if (!output.writableEnded) control.abort();
          });
          const req = new Request(`http://127.0.0.1${input.url}`, {
            headers: input.headers as Record<string, string>,
            signal: control.signal,
          });
          void deliver(req, f.own[0], {
            db: caller.db,
            verify,
            accountActive: verify.accountActive,
            register: registerDelivery,
            prepare: realPrepare,
          })
            .then((r) => bridge(r, output))
            .catch(() => output.destroy());
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        const address = server.address() as { port: number };
        const url = `http://127.0.0.1:${address.port}/api/media/${f.own[0]}/delivery`;
        const headers = (label: Label = "creator") => ({
          authorization: `Bearer ${credentials[label]}`,
          ...contexts[label],
        });
        // Resolve through the real low-privilege caller solely to obtain the fixture's private upload path.
        const identity = await verify(
          new Request(url, { headers: headers() }),
          new AbortController().signal,
        );
        const prepared = await caller.db.resolve(
          identity,
          { media: f.own[0], objectClass: "original", version: null, range: null },
          new AbortController().signal,
        );
        path = prepared.storage_path;
        await caller.db.discard(prepared);
        expect(
          (
            await storage.storage
              .from(prepared.storage_bucket)
              .upload(path, body, { contentType: "video/mp4" })
          ).error,
        ).toBeNull();
        try {
          const unauth = await fetch(`${url}?class=original`);
          expect(unauth.status).toBe(401);
          expect(await unauth.text()).toBe("");
          for (const label of ["viewer", "other"] as const) {
            const r = await fetch(`${url}?class=original`, { headers: headers(label) });
            expect(r.status).toBe(503);
            expect(await r.text()).toBe("");
          }
          const full = await fetch(`${url}?class=original`, { headers: headers() });
          expect(full.status).toBe(200);
          expect(full.headers.get("cache-control")).toContain("no-store");
          expect(full.headers.get("content-type")).toBe("video/mp4");
          expect(Buffer.from(await full.arrayBuffer()).equals(body)).toBe(true);
          for (const range of ["bytes=100-199", "bytes=-100"]) {
            const r = await fetch(`${url}?class=original`, { headers: { ...headers(), range } });
            expect(r.status).toBe(206);
            const actual = Buffer.from(await r.arrayBuffer());
            expect(actual.equals(Buffer.alloc(100, 0x47))).toBe(true);
            expect(JSON.stringify([...r.headers])).not.toContain(path);
          }
          const missing = await fetch(`${url}?class=preview&version=1`, { headers: headers() });
          expect(missing.status).toBe(404);
          expect(await missing.text()).toBe("");
          const invalid = await fetch(`${url}?class=original`, {
            headers: { ...headers(), range: "bytes=0-1,3-4" },
          });
          expect(invalid.status).toBe(416);
          const { admin } = await import("../fixtures/m4-delivery");
          expect(
            (
              await admin.query(
                "select count(*)::int n from private.media_original_release_events where media_asset_id=$1",
                [f.own[0]],
              )
            ).rows[0].n,
          ).toBe(3);
          await admin.query(
            "update public.session_memberships set status='revoked',revoked_at=clock_timestamp(),revoked_by_participant_id=$2,revoke_reason='M4B stack fixture' where survey_id=$1 and participant_id=$2",
            [f.survey, f.actors.creator.participant],
          );
          const denied = await fetch(`${url}?class=original`, { headers: headers() });
          expect(denied.status).toBe(503);
          expect(await denied.text()).toBe("");
        } finally {
          forceStopMediaDeliveries();
          server.closeAllConnections();
          await new Promise<void>((r) => server.close(() => r()));
          await storage.storage.from(prepared.storage_bucket).remove([path]);
        }
      }, users);
    } finally {
      await caller.close();
    }
  });
});
