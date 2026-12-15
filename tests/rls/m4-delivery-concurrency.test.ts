import { Client, type PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { DATABASE_URL } from "./config";
import { afterAll, describe, expect, it } from "vitest";
import { claims } from "../fixtures/m3-media";
import {
  admin,
  closeDb,
  committed,
  final,
  originalSql,
  resolve,
  resolveSql,
  server,
  type DeliveryFixture,
} from "../fixtures/m4-delivery";

afterAll(closeDb);
const revokeSql = "select public.revoke_session_membership($1,$2,'M4 synthetic revoke')";
async function begin(db: PoolClient) {
  await db.query("begin");
  await db.query("set local statement_timeout='15s'");
}
async function leader(db: PoolClient, f: DeliveryFixture) {
  await claims(db, f.actors.leader);
  await db.query("set local role authenticated");
}
async function pid(db: PoolClient) {
  return (await db.query("select pg_backend_pid() pid")).rows[0].pid as number;
}
async function blocked(waiter: number, blocker: number) {
  await expect
    .poll(
      async () =>
        (await admin.query("select $2::int=any(pg_blocking_pids($1)) blocked", [waiter, blocker]))
          .rows[0].blocked,
      { timeout: 5000 },
    )
    .toBe(true);
}
function settled<T>(p: Promise<T>) {
  return p.then(
    (value) => ({ value, error: undefined }),
    (error) => ({ value: undefined, error }),
  );
}
async function pair(run: (a: PoolClient, b: PoolClient) => Promise<void>) {
  const a = await admin.connect(),
    b = await admin.connect();
  try {
    await run(a, b);
  } finally {
    await a.query("rollback");
    await b.query("rollback");
    a.release();
    b.release();
  }
}
async function prepare(f: DeliveryFixture) {
  const db = await admin.connect();
  try {
    await begin(db);
    const p = await resolve(db, f);
    await db.query("commit");
    return p;
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function auditCount(request: string) {
  return (
    await admin.query(
      "select count(*)::int n from private.media_original_release_events where request_id=$1",
      [request],
    )
  ).rows[0].n as number;
}

describe("M4-A deterministic commit ordering with independent DB connections", () => {
  it("real DB logins enforce role separation and cannot forge it with JWT GUCs", async () => {
    await committed(async (f) => {
      const suffix = randomUUID().replaceAll("-", "");
      const ordinaryRole = `m4a_client_${suffix}`,
        trustedRole = `m4a_server_${suffix}`;
      const password = randomUUID(); // Synthetic local credential, never a service credential.
      // pg's connection-string credentials override separate config.user.
      // Construct each URL and assert the real session identity below.
      const loginUrl = (role: string) => {
        const url = new URL(DATABASE_URL);
        url.username = role;
        url.password = password;
        return url.toString();
      };
      const ordinary = new Client({ connectionString: loginUrl(ordinaryRole) });
      const delivery = new Client({ connectionString: loginUrl(trustedRole) });
      await admin.query(`create role ${ordinaryRole} login noinherit password '${password}';
        create role ${trustedRole} login noinherit password '${password}';
        grant authenticated to ${ordinaryRole}; grant media_delivery_server to ${trustedRole}`);
      try {
        await Promise.all([ordinary.connect(), delivery.connect()]);
        expect((await ordinary.query("select session_user")).rows[0].session_user).toBe(
          ordinaryRole,
        );
        expect((await delivery.query("select session_user")).rows[0].session_user).toBe(
          trustedRole,
        );
        await ordinary.query("set role authenticated");
        await ordinary.query("select set_config('request.jwt.claims',$1,false)", [
          JSON.stringify({
            sub: f.actors.creator.id,
            role: "media_delivery_server",
            is_anonymous: false,
          }),
        ]);
        await expect(
          ordinary.query(resolveSql, [f.actors.creator.id, false, f.own[0], "original", null]),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(ordinary.query("set role media_delivery_server")).rejects.toMatchObject({
          code: "42501",
        });
        await delivery.query("set role media_delivery_server");
        await expect(
          delivery.query("select * from private.media_delivery_preparations"),
        ).rejects.toMatchObject({ code: "42501" });
        const p = (
          await delivery.query(resolveSql, [f.actors.creator.id, false, f.own[0], "original", null])
        ).rows[0].payload;
        expect(Object.keys(p).sort()).toEqual(["request_id", "storage_bucket", "storage_path"]);
        await delivery.query(originalSql, [p.request_id, f.actors.creator.id, false]);
        expect(await auditCount(p.request_id)).toBe(1);
      } finally {
        await Promise.all([ordinary.end(), delivery.end()]);
        await admin.query(`drop role ${ordinaryRole}; drop role ${trustedRole}`);
      }
    });
  });
  it("revoke commits during final Survey wait: final sees fresh state and refuses", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await pair(async (a, b) => {
        await begin(b);
        await leader(b, f);
        await b.query(revokeSql, [f.survey, f.actors.creator.participant]);
        await begin(a);
        await server(a);
        const [ap, bp] = await Promise.all([pid(a), pid(b)]);
        const authorization = settled(
          a.query(originalSql, [p.request_id, f.actors.creator.id, false]),
        );
        await blocked(ap, bp);
        await b.query("commit");
        expect((await authorization).error).toMatchObject({ code: "42501" });
        await a.query("rollback");
        expect(await auditCount(p.request_id)).toBe(0);
      });
    });
  });
  it.each(["membership", "credential"])(
    "%s expiry during Survey lock wait uses fresh wall clock",
    async (kind) => {
      await committed(async (f) => {
        const p = await prepare(f);
        await pair(async (a, b) => {
          await begin(b);
          await b.query("select id from public.surveys where id=$1 for update", [f.survey]);
          const expires =
            kind === "membership"
              ? (
                  await b.query(
                    `update public.session_memberships set valid_until=clock_timestamp()+interval '2 seconds'
          where survey_id=$1 and participant_id=$2 returning valid_until`,
                    [f.survey, f.actors.creator.participant],
                  )
                ).rows[0].valid_until
              : (await b.query("select clock_timestamp()+interval '2 seconds' expires")).rows[0]
                  .expires;
          await begin(a);
          await server(a);
          const [ap, bp] = await Promise.all([pid(a), pid(b)]);
          const authorization = settled(
            kind === "membership"
              ? a.query(originalSql, [p.request_id, f.actors.creator.id, false])
              : a.query("select private.authorize_original_media_delivery($1,$2,false,$3)", [
                  p.request_id,
                  f.actors.creator.id,
                  expires,
                ]),
          );
          await blocked(ap, bp);
          // Explicit clock predicate while the barrier is held. No arbitrary sleep
          // substitutes for proof that the final operation is waiting and expired.
          await expect
            .poll(
              async () =>
                (await admin.query("select clock_timestamp()>=$1::timestamptz expired", [expires]))
                  .rows[0].expired,
              { timeout: 5000 },
            )
            .toBe(true);
          await b.query("commit");
          expect((await authorization).error).toMatchObject({ code: "42501" });
          await a.query("rollback");
          expect(await auditCount(p.request_id)).toBe(0);
        });
      });
    },
  );
  it("L commits before ordinary revoke; SQL success alone is invisible and subsequent requests refuse", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await pair(async (a, b) => {
        await begin(a);
        const decision = await final(a, p.request_id, f.actors.creator);
        expect(decision.request_id).toBe(p.request_id);
        expect(await auditCount(p.request_id)).toBe(0); // Not yet L: no body release permitted.
        await begin(b);
        await leader(b, f);
        const [ap, bp] = await Promise.all([pid(a), pid(b)]);
        const revocation = settled(b.query(revokeSql, [f.survey, f.actors.creator.participant]));
        await blocked(bp, ap);
        await a.query("commit");
        expect((await revocation).error).toBeUndefined();
        await b.query("commit");
        expect(await auditCount(p.request_id)).toBe(1);
        await begin(a);
        await server(a);
        await expect(
          a.query(resolveSql, [f.actors.creator.id, false, f.own[0], "original", null]),
        ).rejects.toMatchObject({ code: "42501" });
        await a.query("rollback");
        await begin(a);
        await server(a);
        await expect(
          a.query(originalSql, [p.request_id, f.actors.creator.id, false]),
        ).rejects.toMatchObject({ code: "42501" });
      });
    });
  });
  it("binding revocation commits before final authorization and no longer resolves", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await pair(async (a, b) => {
        await begin(b);
        await b.query(
          "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='M4 fixture' where auth_subject=$1",
          [f.actors.creator.id],
        );
        await b.query("commit");
        await begin(a);
        await server(a);
        await expect(
          a.query(originalSql, [p.request_id, f.actors.creator.id, false]),
        ).rejects.toMatchObject({ code: "42501" });
        await a.query("rollback");
        expect(await auditCount(p.request_id)).toBe(0);
      });
    });
  });
  it("binding revoke waits for final commit; the next request has no identity fallback", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await pair(async (a, b) => {
        await begin(a);
        await final(a, p.request_id, f.actors.creator);
        await begin(b);
        const [ap, bp] = await Promise.all([pid(a), pid(b)]);
        const revoke = settled(
          b.query(
            "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='M4 fixture' where auth_subject=$1",
            [f.actors.creator.id],
          ),
        );
        await blocked(bp, ap);
        await a.query("commit");
        expect((await revoke).error).toBeUndefined();
        await b.query("commit");
        expect(await auditCount(p.request_id)).toBe(1);
        await begin(a);
        await server(a);
        await expect(
          a.query(resolveSql, [f.actors.creator.id, false, f.own[0], "original", null]),
        ).rejects.toMatchObject({ code: "42501" });
      });
    });
  });
  it("audit INSERT failure rolls back consumption and yields no committed authorization", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      // Inject a scoped mandatory-audit failure only in this isolated local DB.
      await admin.query(`create function private.m4a_test_audit_failure() returns trigger language plpgsql set search_path='' as $$
        begin if new.request_id='${p.request_id}'::uuid then raise exception 'synthetic_audit_failure'; end if; return new; end; $$;
        create trigger m4a_test_audit_failure before insert on private.media_original_release_events
        for each row execute function private.m4a_test_audit_failure()`);
      try {
        await pair(async (a) => {
          await begin(a);
          await server(a);
          await expect(
            a.query(originalSql, [p.request_id, f.actors.creator.id, false]),
          ).rejects.toMatchObject({ message: "synthetic_audit_failure" });
          await a.query("rollback");
          expect(await auditCount(p.request_id)).toBe(0);
          expect(
            (
              await admin.query(
                "select count(*)::int n from private.media_delivery_preparations where request_id=$1",
                [p.request_id],
              )
            ).rows[0].n,
          ).toBe(1);
        });
      } finally {
        await admin.query(
          "drop trigger m4a_test_audit_failure on private.media_original_release_events; drop function private.m4a_test_audit_failure()",
        );
      }
    });
  });
  it("rollback after SQL success leaves no audit commit, and duplicate final calls consume once", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await pair(async (a, b) => {
        await begin(a);
        await final(a, p.request_id, f.actors.creator);
        await a.query("rollback");
        expect(await auditCount(p.request_id)).toBe(0);
        await begin(a);
        await final(a, p.request_id, f.actors.creator);
        await begin(b);
        await server(b);
        const [ap, bp] = await Promise.all([pid(a), pid(b)]);
        const duplicate = settled(b.query(originalSql, [p.request_id, f.actors.creator.id, false]));
        await blocked(bp, ap);
        await a.query("commit");
        expect((await duplicate).error).toMatchObject({ code: "42501" });
        await b.query("rollback");
        expect(await auditCount(p.request_id)).toBe(1);
      });
    });
  });
  it("mandatory audit failure at COMMIT invalidates a successful SQL return", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await admin.query(`create function private.m4a_test_commit_failure() returns trigger language plpgsql set search_path='' as $$
        begin if new.request_id='${p.request_id}'::uuid then raise exception 'synthetic_audit_commit_failure'; end if; return new; end; $$;
        create constraint trigger m4a_test_commit_failure after insert on private.media_original_release_events
        deferrable initially deferred for each row execute function private.m4a_test_commit_failure()`);
      try {
        await pair(async (a) => {
          await begin(a);
          const decision = await final(a, p.request_id, f.actors.creator);
          expect(decision.request_id).toBe(p.request_id);
          expect(await auditCount(p.request_id)).toBe(0);
          await expect(a.query("commit")).rejects.toMatchObject({
            message: "synthetic_audit_commit_failure",
          });
          await a.query("rollback");
          expect(await auditCount(p.request_id)).toBe(0);
          expect(
            (
              await admin.query(
                "select count(*)::int n from private.media_delivery_preparations where request_id=$1",
                [p.request_id],
              )
            ).rows[0].n,
          ).toBe(1);
        });
      } finally {
        await admin.query(
          "drop trigger m4a_test_commit_failure on private.media_original_release_events; drop function private.m4a_test_commit_failure()",
        );
      }
    });
  });
  it("independent requests share state locks, commit distinct events and do not deadlock", async () => {
    await committed(async (f) => {
      const first = await prepare(f),
        second = await prepare(f);
      await pair(async (a, b) => {
        await Promise.all([begin(a), begin(b)]);
        const decisions = await Promise.all([
          final(a, first.request_id, f.actors.creator),
          final(b, second.request_id, f.actors.creator),
        ]);
        expect(new Set(decisions.map((d) => d.request_id)).size).toBe(2);
        await Promise.all([a.query("commit"), b.query("commit")]);
        expect(await auditCount(first.request_id)).toBe(1);
        expect(await auditCount(second.request_id)).toBe(1);
      });
    });
  });
  it("reverse Observation-trigger lock path fails closed with NOWAIT instead of deadlocking", async () => {
    await committed(async (f) => {
      const p = await prepare(f);
      await pair(async (a, b) => {
        await begin(a);
        await a.query("select id from public.surveys where id=$1 for share", [f.survey]);
        await begin(b);
        await claims(b, f.actors.creator);
        const [ap, bp] = await Promise.all([pid(a), pid(b)]);
        const update = settled(
          b.query("update public.observations set notes='M4 synthetic update' where id=$1", [
            f.observation,
          ]),
        );
        await blocked(bp, ap);
        await server(a);
        await expect(
          a.query(originalSql, [p.request_id, f.actors.creator.id, false]),
        ).rejects.toMatchObject({ code: "42501" });
        await a.query("rollback");
        expect((await update).error).toBeUndefined();
        await b.query("commit");
        expect(await auditCount(p.request_id)).toBe(0);
      });
    });
  });
});
