import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, it, expect } from "vitest";
import { admin, closeDb } from "../fixtures/m4-delivery";
import {
  evidence,
  finalizationFixture,
  reserveSql,
  inspectSql,
  finishSql,
  type FinalizationFixture,
} from "../fixtures/r3-finalization";
import { originalBytes, originalDigest } from "../fixtures/r3-upload";
import type { Reservation } from "../../src/lib/media/native-v2/contract";

afterAll(closeDb);
async function fixture(
  run: (db: PoolClient, f: FinalizationFixture, r: Reservation) => Promise<void>,
) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    const f = await finalizationFixture(db);
    await db.query("set local role media_upload_server");
    const r = (
      await db.query(reserveSql, [
        ...evidence(f.actor),
        f.observation,
        randomUUID(),
        originalBytes.length,
        "image/jpeg",
        originalDigest,
      ])
    ).rows[0].payload;
    await db.query("reset role");
    // Synthetic expired history only. Product migration never changes expiry.
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 minute' where id=$1",
      [r.id],
    );
    await db.query("set local session_replication_role='origin'");
    await db.query("set local role media_upload_server");
    await run(db, f, r);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
const ref = (f: FinalizationFixture, r: Reservation) => [
  ...evidence(f.actor),
  r.id,
  r.operation_id,
];
const matched = (f: FinalizationFixture, r: Reservation) => [
  ...ref(f, r),
  "matched",
  originalBytes.length,
  "image/jpeg",
  originalDigest,
];
async function reject(db: PoolClient, sql: string, args: unknown[]) {
  await db.query("savepoint refusal");
  await expect(db.query(sql, args)).rejects.toMatchObject({ code: "42501" });
  await db.query("rollback to savepoint refusal");
}

it("recovers expired uploaded bytes once with identical intent, reservation, key and immutable receipt", async () =>
  fixture(async (db, f, r) => {
    const checked = (await db.query(inspectSql, ref(f, r))).rows[0].payload;
    const recovered = (
      await db.query(reserveSql, [
        ...evidence(f.actor),
        f.observation,
        r.operation_id,
        originalBytes.length,
        "image/jpeg",
        originalDigest,
      ])
    ).rows[0].payload;
    expect(recovered).toEqual(checked.reservation);
    expect(Date.parse(recovered.expires_at)).toBeLessThan(Date.now());
    await db.query("reset role");
    await db.query("insert into storage.objects(bucket_id,name) values($1,$2)", [
      r.storage_bucket,
      r.storage_path,
    ]);
    await db.query("set local role media_upload_server");
    const first = (await db.query(finishSql, matched(f, r))).rows[0].payload;
    expect(first.receipt).toMatchObject({
      reservation_id: r.id,
      operation_id: r.operation_id,
      verified_sha256: originalDigest,
    });
    expect(first.reservation.expires_at).toBe(recovered.expires_at);
    expect((await db.query(finishSql, matched(f, r))).rows[0].payload).toEqual(first);
    expect((await db.query(inspectSql, ref(f, r))).rows[0].payload).toEqual(first);
    await db.query("reset role");
    expect(
      (
        await db.query("select count(*)::int n from public.media_assets where client_sync_id=$1", [
          r.operation_id,
        ])
      ).rows[0].n,
    ).toBe(1);
  }));

it("keeps expired absence uncertain without extending INSERT, preserves late-arrival lineage and rejects mismatch", async () =>
  fixture(async (db, f, r) => {
    const before = (await db.query(inspectSql, ref(f, r))).rows[0].payload.reservation;
    const missing = (await db.query(finishSql, [...ref(f, r), "missing", null, null, null])).rows[0]
      .payload;
    expect(missing.receipt).toBeNull();
    expect(missing.reservation.state).toBe("uncertain");
    expect(missing.reservation.expires_at).toBe(before.expires_at);
    // A late INSERT already authorized before expiration can become visible.
    // Never rekey, delete the old operation, or finalize an absent/mismatched row.
    await reject(db, finishSql, matched(f, r));
    await db.query("reset role");
    await db.query("insert into storage.objects(bucket_id,name) values($1,$2)", [
      r.storage_bucket,
      r.storage_path,
    ]);
    await db.query("set local role media_upload_server");
    const conflict = (
      await db.query(finishSql, [
        ...ref(f, r),
        "matched",
        originalBytes.length,
        "image/jpeg",
        "0".repeat(64),
      ])
    ).rows[0].payload;
    expect(conflict.receipt).toBeNull();
    expect((await db.query(finishSql, matched(f, r))).rows[0].payload.receipt.operation_id).toBe(
      r.operation_id,
    );
  }));

it.each([
  "update public.session_memberships set role='viewer' where survey_id=$1",
  "update public.session_memberships set generation=generation+1 where survey_id=$1",
  "update public.surveys set ended_at=clock_timestamp() where id=$1",
  "update public.surveys set archived_at=clock_timestamp() where id=$1",
  "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where id=$2",
  "update public.device_installations set state='retired',retired_at=clock_timestamp() where binding_id=$2",
])("expired recovery fails closed on lifecycle change: %s", async (sql) =>
  fixture(async (db, f, r) => {
    await db.query("reset role");
    await db.query("set local session_replication_role='replica'");
    const params: unknown[] = [];
    const values = [f.survey, f.binding.id];
    const rewritten = sql.replace(/\$(\d+)/g, (_, n) => {
      params.push(values[Number(n) - 1]);
      return `$${params.length}`;
    });
    await db.query(rewritten, params);
    await db.query("set local session_replication_role='origin'");
    await db.query("set local role media_upload_server");
    await reject(db, inspectSql, ref(f, r));
    await reject(db, finishSql, matched(f, r));
  }),
);

it("expired recovery refuses another Account, forged binding, expired Auth and differing original intent", async () =>
  fixture(async (db, f, r) => {
    const other = await f.identity("other");
    await db.query("set local role media_upload_server");
    await reject(db, inspectSql, [...evidence(other), r.id, r.operation_id]);
    const binding = JSON.parse(f.actor.binding);
    binding[4]++;
    await reject(db, inspectSql, [
      f.actor.subject,
      f.actor.expiresAt,
      JSON.stringify(binding),
      r.id,
      r.operation_id,
    ]);
    await reject(db, inspectSql, [
      f.actor.subject,
      "2000-01-01",
      f.actor.binding,
      r.id,
      r.operation_id,
    ]);
    await reject(db, reserveSql, [
      ...evidence(f.actor),
      f.observation,
      r.operation_id,
      originalBytes.length,
      "image/jpeg",
      "0".repeat(64),
    ]);
  }));
