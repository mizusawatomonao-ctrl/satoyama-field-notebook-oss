import { randomUUID } from "node:crypto";
import { createDeliveryDb } from "../../src/lib/media/delivery/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { admin, closeDb, committed, type DeliveryFixture } from "../fixtures/m4-delivery";
import { dedicatedDeliveryCaller } from "../fixtures/m4b-server";
import {
  deliver,
  type DeliveryDependencies,
  type Identity,
} from "../../src/lib/media/delivery/protocol";

let caller: Awaited<ReturnType<typeof dedicatedDeliveryCaller>>;
beforeAll(async () => {
  caller = await dedicatedDeliveryCaller();
});
afterAll(async () => {
  await caller?.close();
  await closeDb();
});
function evidence(
  f: DeliveryFixture,
  label: keyof DeliveryFixture["actors"] = "creator",
): Identity {
  return {
    subject: f.actors[label].id,
    anonymous: false,
    expiresAt: "2099-01-01T00:00:00.000Z",
    binding: "verified-original-binding",
  };
}
function setup(f: DeliveryFixture, label: keyof DeliveryFixture["actors"] = "creator") {
  const read = vi.fn(),
    cancel = vi.fn();
  const deps: DeliveryDependencies = {
    accountActive: async () => {},
    db: caller.db,
    verify: async () => evidence(f, label),
    register: () => () => {},
    prepare: vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(c) {
                read();
                c.enqueue(new Uint8Array([1, 2, 3]));
                c.close();
              },
              cancel,
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "video/mp4", "content-length": "3" } },
        ),
    ),
  };
  const request = (range?: string, derivative = false, signal?: AbortSignal) =>
    new Request(
      `https://test.local/api/media/${f.own[0]}/delivery?class=${derivative ? "preview&version=1" : "original"}`,
      { headers: range ? { range } : {}, signal },
    );
  return { deps, read, cancel, request };
}
async function audit(f: DeliveryFixture) {
  return (
    await admin.query(
      "select count(*)::int n from private.media_original_release_events where media_asset_id=$1",
      [f.own[0]],
    )
  ).rows[0].n;
}
async function revoke(f: DeliveryFixture) {
  await admin.query(
    `update public.session_memberships set status='revoked',revoked_at=clock_timestamp(),revoked_by_participant_id=$2,revoke_reason='M4B fixture revoke' where survey_id=$1 and participant_id=$2`,
    [f.survey, f.actors.creator.participant],
  );
}

describe("M4-B HTTP release protocol with real isolated DB caller and M4-A locks", () => {
  it("dedicated login cannot read raw tables, assume client roles, or bypass RLS", async () => {
    const c = caller.client();
    await c.connect();
    try {
      expect((await c.query("select session_user")).rows[0].session_user).toBe(caller.role);
      await expect(
        c.query("select * from private.media_delivery_preparations"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(c.query("set role authenticated")).rejects.toMatchObject({ code: "42501" });
      const r = await c.query(
        "select rolsuper,rolbypassrls,rolinherit from pg_roles where rolname=session_user",
      );
      expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false });
    } finally {
      await c.end();
    }
  });
  it.each(["viewer", "other", "leader", "administrator", "expired", "revoked"] as const)(
    "%s cannot release creator media",
    async (label) => {
      await committed(async (f) => {
        const t = setup(f, label);
        const r = await deliver(t.request(), f.own[0], t.deps);
        expect(r.status).toBe(503);
        expect(await r.text()).toBe("");
        expect(t.read).not.toHaveBeenCalled();
        expect(t.deps.prepare).not.toHaveBeenCalled();
        expect(await audit(f)).toBe(0);
      });
    },
  );
  it("original audit is committed before first body read and no DB transaction spans preparation or streaming", async () => {
    await committed(async (f) => {
      const t = setup(f);
      const prepare = t.deps.prepare;
      t.deps.prepare = async (...args) => {
        const rows = await admin.query(
          "select count(*)::int n from pg_stat_activity where usename=$1 and xact_start is not null",
          [caller.role],
        );
        expect(rows.rows[0].n).toBe(0);
        return prepare(...args);
      };
      const r = await deliver(t.request(), f.own[0], t.deps);
      expect(r.status).toBe(200);
      expect(t.read).not.toHaveBeenCalled();
      expect(await audit(f)).toBe(1);
      expect(
        (
          await admin.query("select count(*)::int n from pg_stat_activity where usename=$1", [
            caller.role,
          ])
        ).rows[0].n,
      ).toBe(0);
      expect((await r.arrayBuffer()).byteLength).toBe(3);
    });
  });
  it("revoke during actual Storage preparation refuses finalization and leaves zero original audit", async () => {
    await committed(async (f) => {
      const t = setup(f);
      const prepare = t.deps.prepare;
      t.deps.prepare = async (...args) => {
        const r = await prepare(...args);
        await revoke(f);
        return r;
      };
      const r = await deliver(t.request(), f.own[0], t.deps);
      expect(r.status).toBe(503);
      expect(t.read).not.toHaveBeenCalled();
      expect(t.cancel).toHaveBeenCalled();
      expect(await audit(f)).toBe(0);
    });
  });
  it("binding revoke during preparation refuses L even with unchanged caller evidence", async () => {
    await committed(async (f) => {
      const t = setup(f);
      const prepare = t.deps.prepare;
      t.deps.prepare = async (...args) => {
        const r = await prepare(...args);
        await admin.query(
          "update public.participant_auth_bindings set revoked_at=clock_timestamp() where auth_subject=$1 and revoked_at is null",
          [f.actors.creator.id],
        );
        return r;
      };
      const r = await deliver(t.request(), f.own[0], t.deps);
      expect(r.status).toBe(503);
      expect(t.read).not.toHaveBeenCalled();
      expect(await audit(f)).toBe(0);
    });
  });
  it("revoke committed during final DB Survey lock wait is observed after wait", async () => {
    await committed(async (f) => {
      const blocker = await admin.connect();
      await blocker.query("begin");
      try {
        await blocker.query("select id from public.surveys where id=$1 for update", [f.survey]);
        const t = setup(f); // Resolve must finish before the final lock is held.
        await blocker.query("rollback");
        const prepare = t.deps.prepare;
        t.deps.prepare = async (...args) => {
          const r = await prepare(...args);
          await blocker.query("begin");
          await blocker.query("select id from public.surveys where id=$1 for update", [f.survey]);
          return r;
        };
        const pending = deliver(t.request(), f.own[0], t.deps);
        await expect
          .poll(async () =>
            Number(
              (
                await admin.query(
                  "select count(*)::int n from pg_stat_activity where usename=$1 and wait_event_type='Lock'",
                  [caller.role],
                )
              ).rows[0].n,
            ),
          )
          .toBe(1);
        expect(t.read).not.toHaveBeenCalled();
        await blocker.query(
          "update public.session_memberships set status='revoked',revoked_at=clock_timestamp(),revoked_by_participant_id=$2,revoke_reason='M4B fixture revoke' where survey_id=$1 and participant_id=$2",
          [f.survey, f.actors.creator.participant],
        );
        await blocker.query("commit");
        const r = await pending;
        expect(r.status).toBe(503);
        expect(t.read).not.toHaveBeenCalled();
        expect(await audit(f)).toBe(0);
      } finally {
        await blocker.query("rollback");
        blocker.release();
      }
    });
  });
  it("L before revoke before first byte authorizes exactly one response; next Range is denied", async () => {
    await committed(async (f) => {
      const t = setup(f);
      const r = await deliver(t.request(), f.own[0], t.deps);
      expect(r.status).toBe(200);
      expect(t.read).not.toHaveBeenCalled();
      await revoke(f);
      expect((await r.arrayBuffer()).byteLength).toBe(3);
      const next = await deliver(t.request("bytes=0-1"), f.own[0], t.deps);
      expect(next.status).toBe(503);
      expect(await audit(f)).toBe(1);
    });
  });
  it("each successful independent Range records its own original audit", async () => {
    await committed(async (f) => {
      const t = setup(f);
      t.deps.prepare = async () =>
        new Response(new Uint8Array([1, 2]), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "2",
            "content-range": "bytes 0-1/3",
          },
        });
      for (let i = 0; i < 2; i++) {
        const r = await deliver(t.request("bytes=0-1"), f.own[0], t.deps);
        expect(r.status).toBe(206);
        await r.arrayBuffer();
      }
      expect(await audit(f)).toBe(2);
    });
  });
  it("derivative uses derivative finalization and never creates an original audit", async () => {
    await committed(async (f) => {
      const t = setup(f);
      const r = await deliver(t.request(undefined, true), f.own[0], t.deps);
      expect(r.status).toBe(200);
      await r.body!.cancel();
      expect(await audit(f)).toBe(0);
    });
  });
});

describe("M4-B actual database failure and cancellation boundaries", () => {
  it("mandatory original audit INSERT failure aborts body and rolls back consumption", async () => {
    await committed(async (f) => {
      const name = `m4b_fail_${randomUUID().replaceAll("-", "")}`;
      await admin.query(`create function private.${name}() returns trigger language plpgsql as $$ begin
        if new.media_asset_id='${f.own[0]}'::uuid then raise exception 'M4B synthetic audit failure'; end if;
        return new; end $$; create trigger ${name} before insert on private.media_original_release_events for each row execute function private.${name}()`);
      try {
        const t = setup(f);
        const r = await deliver(t.request(), f.own[0], t.deps);
        expect(r.status).toBe(503);
        expect(t.read).not.toHaveBeenCalled();
        expect(t.cancel).toHaveBeenCalled();
        expect(await audit(f)).toBe(0);
      } finally {
        await admin.query(
          `drop trigger ${name} on private.media_original_release_events; drop function private.${name}()`,
        );
      }
    });
  });
  it("disconnect during final DB lock wait destroys the transaction and cancels prepared upstream", async () => {
    await committed(async (f) => {
      const t = setup(f);
      const control = new AbortController();
      const blocker = await admin.connect();
      const prepare = t.deps.prepare;
      try {
        t.deps.prepare = async (...args) => {
          const r = await prepare(...args);
          await blocker.query("begin");
          await blocker.query("select id from public.surveys where id=$1 for update", [f.survey]);
          return r;
        };
        const pending = deliver(t.request(undefined, false, control.signal), f.own[0], t.deps);
        await expect
          .poll(
            async () =>
              (
                await admin.query(
                  "select count(*)::int n from pg_stat_activity where usename=$1 and wait_event_type='Lock'",
                  [caller.role],
                )
              ).rows[0].n,
          )
          .toBe(1);
        control.abort();
        const r = await pending;
        expect(r.status).toBe(503);
        expect(t.read).not.toHaveBeenCalled();
        expect(t.cancel).toHaveBeenCalled();
        expect(await audit(f)).toBe(0);
        expect(
          (
            await admin.query("select count(*)::int n from pg_stat_activity where usename=$1", [
              caller.role,
            ])
          ).rows[0].n,
        ).toBe(0);
      } finally {
        control.abort();
        await blocker.query("rollback");
        blocker.release();
      }
    });
  });
  it("untrusted or unavailable TLS refuses the dedicated caller before resolution", async () => {
    await committed(async (f) => {
      const db = createDeliveryDb({
        ...caller.config,
        ssl: { rejectUnauthorized: true, ca: "UNTRUSTED_TEST_CA" },
      });
      await expect(
        db.resolve(
          evidence(f),
          { media: f.own[0], objectClass: "original", version: null, range: null },
          new AbortController().signal,
        ),
      ).rejects.toThrow("media_delivery_unavailable");
      expect(await audit(f)).toBe(0);
    });
  });
});
