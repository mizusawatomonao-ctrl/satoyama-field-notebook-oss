import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { admin, closeDb } from "../fixtures/m4-delivery";
import { evidence, finalizationFixture, reserveSql } from "../fixtures/r3-finalization";
import { originalBytes, originalDigest } from "../fixtures/r3-upload";
import {
  cleanupFinalizationFixture,
  dedicatedUploadCaller,
  allFixtureRequests,
} from "../fixtures/r3-server";
import type { Reservation } from "../../src/lib/media/native-v2/contract";

afterAll(closeDb);
const resumeSql = "select private.resume_native_media_upload($1,$2,$3,$4,$5,$6,$7) payload";
const finishSql =
  "select private.finish_native_media_upload_bound($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) payload";
async function seed(db: PoolClient) {
  const f = await finalizationFixture(db),
    session = randomUUID();
  await db.query("insert into auth.sessions(id,user_id) values($1,$2)", [session, f.actor.subject]);
  await db.query("set local role media_upload_server");
  const r: Reservation = (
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
  await db.query("set local session_replication_role='replica'");
  await db.query(
    "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 minute',state='uncertain' where id=$1",
    [r.id],
  );
  await db.query("set local session_replication_role='origin'");
  return { f, session, r, request: randomUUID(), actor: { ...f.actor, authSessionId: session } };
}
type Fixture = Awaited<ReturnType<typeof seed>>;
const ref = (x: Fixture) => [...evidence(x.actor), x.r.id, x.r.operation_id];
async function resume(db: PoolClient, x: Fixture, id = x.request) {
  await db.query("reset role");
  await db.query("set local role media_upload_server");
  return (await db.query(resumeSql, [...ref(x), id, x.session])).rows[0].payload;
}
async function rollback(run: (db: PoolClient, x: Fixture) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await seed(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function reject(db: PoolClient, sql: string, args: unknown[] = [], code = "42501") {
  await db.query("savepoint refusal");
  await expect(db.query(sql, args)).rejects.toMatchObject({ code });
  await db.query("rollback to savepoint refusal");
}
async function insert(
  db: PoolClient,
  x: Fixture,
  key = x.r.storage_path,
  operation = "storage.object.upload",
) {
  await db.query("reset role");
  await db.query("select set_config('request.jwt.claims',$1,true)", [
    JSON.stringify({
      sub: x.actor.subject,
      role: "authenticated",
      is_anonymous: false,
      session_id: x.session,
      exp: Date.now() / 1000 + 3600,
    }),
  ]);
  await db.query("set local role authenticated");
  await db.query("select set_config('storage.operation',$1,true)", [operation]);
  return db.query("insert into storage.objects(bucket_id,name) values('v2-media',$1)", [key]);
}
async function cleanup(x: Fixture) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await db.query("set local session_replication_role='replica'");
    await db.query("delete from private.media_upload_resume_permits where reservation_id=$1", [
      x.r.id,
    ]);
    await db.query("commit");
  } finally {
    db.release();
  }
  await cleanupFinalizationFixture(x.f);
}

it("keeps permit/issuer private with only bounded boolean policy execution", async () => {
  for (const role of [
    "anon",
    "authenticated",
    "service_role",
    "media_upload_server",
    "media_upload_policy_reader",
  ]) {
    expect(
      (
        await admin.query(
          "select has_table_privilege($1,'private.media_upload_resume_permits','SELECT,INSERT,UPDATE,DELETE') yes",
          [role],
        )
      ).rows[0].yes,
    ).toBe(false);
    expect(
      (
        await admin.query(
          "select has_table_privilege($1,'private.media_upload_resume_context_gate','SELECT,INSERT,UPDATE,DELETE') yes",
          [role],
        )
      ).rows[0].yes,
    ).toBe(false);
    for (const signature of [
      "private.inspect_native_media_upload_pre_resume(uuid,timestamptz,jsonb,uuid,uuid)",
      "private.begin_native_media_resume_context(uuid,timestamptz,jsonb,uuid,uuid,uuid)",
      "private.lock_native_media_resume_session(uuid,timestamptz,uuid)",
    ])
      expect(
        (await admin.query("select has_function_privilege($1,$2,'EXECUTE') yes", [role, signature]))
          .rows[0].yes,
      ).toBe(false);
  }
  for (const role of ["anon", "authenticated", "service_role"])
    expect(
      (
        await admin.query(
          "select has_function_privilege($1,'private.resume_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,uuid,uuid)','EXECUTE') yes",
          [role],
        )
      ).rows[0].yes,
    ).toBe(false);
  expect(
    (
      await admin.query(
        "select count(*)::int n from pg_policies where schemaname='storage' and permissive='PERMISSIVE' and policyname='v2_media_reserved_standard_upload'",
      )
    ).rows[0].n,
  ).toBe(1);
});

it("issues one immutable <=15m permit, replays lost acknowledgments, preserves original expiry/key/state", async () =>
  rollback(async (db, x) => {
    await db.query("reset role");
    const before = (
      await db.query(
        "select to_jsonb(r) row from private.media_upload_reservations r where id=$1",
        [x.r.id],
      )
    ).rows[0].row;
    const first = await resume(db, x),
      permit = first.resume_permit;
    expect(permit).toMatchObject({
      request_id: x.request,
      reservation_id: x.r.id,
      auth_session_id: x.session,
      full_binding: JSON.parse(x.actor.binding),
    });
    expect(Date.parse(permit.expires_at) - Date.parse(permit.issued_at)).toBeLessThanOrEqual(
      15 * 60 * 1000,
    );
    expect(await resume(db, x)).toEqual(first);
    await reject(db, "select private.inspect_native_media_upload($1,$2,$3,$4,$5)", ref(x));
    await reject(db, "select private.finish_native_media_upload($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
      ...ref(x),
      "matched",
      originalBytes.length,
      "image/jpeg",
      originalDigest,
    ]);
    expect((await resume(db, x, randomUUID())).resume_permit).toBeUndefined();
    await db.query("reset role");
    expect(
      (
        await db.query(
          "select to_jsonb(r) row from private.media_upload_reservations r where id=$1",
          [x.r.id],
        )
      ).rows[0].row,
    ).toEqual(before);
    await reject(
      db,
      "update private.media_upload_resume_permits set expires_at=expires_at+interval '1 minute' where id=$1",
      [permit.id],
    );
    await reject(db, "delete from private.media_upload_resume_permits where id=$1", [permit.id]);
    await reject(db, "truncate private.media_upload_resume_permits");
    await insert(db, x);
    await db.query("reset role");
    await db.query("set local role media_upload_server");
    const finalized = (
      await db.query(finishSql, [
        ...ref(x),
        "matched",
        originalBytes.length,
        "image/jpeg",
        originalDigest,
        x.session,
      ])
    ).rows[0].payload;
    expect(finalized.receipt.operation_id).toBe(x.r.operation_id);
    await db.query("reset role");
    expect(
      (await db.query("select count(*)::int n from private.media_upload_resume_context_gate"))
        .rows[0].n,
    ).toBe(0);
    await db.query("set local role media_upload_server");
    expect((await resume(db, x)).receipt).toEqual(finalized.receipt);
  }));

it("never extends expired requests; a new explicit nonce retains both permits", async () =>
  rollback(async (db, x) => {
    const p = (await resume(db, x)).resume_permit;
    await db.query("reset role");
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update private.media_upload_resume_permits set issued_at=statement_timestamp()-interval '20 minutes',expires_at=statement_timestamp()-interval '5 minutes' where id=$1",
      [p.id],
    );
    await db.query("set local session_replication_role='origin'");
    const old = (await resume(db, x)).resume_permit;
    expect(old.id).toBe(p.id);
    expect(Date.parse(old.expires_at)).toBeLessThan(Date.now());
    await db.query("savepoint expired");
    await expect(insert(db, x)).rejects.toMatchObject({ code: "42501" });
    await db.query("rollback to savepoint expired");
    const next = (await resume(db, x, randomUUID())).resume_permit;
    expect(next.id).not.toBe(old.id);
    await db.query("reset role");
    expect(
      (
        await db.query(
          "select count(*)::int n from private.media_upload_resume_permits where reservation_id=$1",
          [x.r.id],
        )
      ).rows[0].n,
    ).toBe(2);
  }));

it("rechecks Storage row absence under the reservation lock, and bounds permits by verified Auth expiry", async () =>
  rollback(async (db, x) => {
    await db.query("insert into storage.objects(bucket_id,name) values('v2-media',$1)", [
      x.r.storage_path,
    ]);
    expect((await resume(db, x)).resume_permit).toBeUndefined();
    await db.query("reset role");
    await db.query("set local session_replication_role='replica'");
    await db.query("delete from storage.objects where name=$1", [x.r.storage_path]);
    await db.query("set local session_replication_role='origin'");
    const until = new Date(Date.now() + 60_000).toISOString();
    x.actor.expiresAt = until;
    expect(Date.parse((await resume(db, x)).resume_permit.expires_at)).toBe(Date.parse(until));
  }));

it.each([
  "delete from auth.sessions where id=$3",
  "update auth.sessions set not_after=clock_timestamp()-interval '1 second' where id=$3",
  "update public.session_memberships set role='viewer' where survey_id=$1",
  "update public.session_memberships set generation=generation+1 where survey_id=$1",
  "update public.surveys set ended_at=clock_timestamp() where id=$1",
  "update public.surveys set archived_at=clock_timestamp() where id=$1",
  "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where id=$2",
  "update public.device_installations set state='retired',retired_at=clock_timestamp() where binding_id=$2",
])("denies issue/INSERT/finalization after current authority loss: %s", async (sql) =>
  rollback(async (db, x) => {
    await resume(db, x);
    await db.query("reset role");
    await db.query("set local session_replication_role='replica'");
    const values = [x.f.survey, x.f.binding.id, x.session],
      params: unknown[] = [];
    const rewritten = sql.replace(/\$(\d+)/g, (_, n) => {
      params.push(values[Number(n) - 1]);
      return `$${params.length}`;
    });
    await db.query(rewritten, params);
    await db.query("set local session_replication_role='origin'");
    await db.query("set local role media_upload_server");
    await reject(db, resumeSql, [...ref(x), randomUUID(), x.session]);
    await reject(db, finishSql, [
      ...ref(x),
      "matched",
      originalBytes.length,
      "image/jpeg",
      originalDigest,
      x.session,
    ]);
    await db.query("savepoint denied_insert");
    await expect(insert(db, x)).rejects.toMatchObject({ code: "42501" });
    await db.query("rollback to savepoint denied_insert");
  }),
);

it("denies expired JWT, another Account/binding, arbitrary keys, and forbidden Storage operations", async () =>
  rollback(async (db, x) => {
    await resume(db, x);
    const binding = JSON.parse(x.actor.binding);
    binding[4]++;
    await reject(db, resumeSql, [
      x.actor.subject,
      x.actor.expiresAt,
      JSON.stringify(binding),
      x.r.id,
      x.r.operation_id,
      randomUUID(),
      x.session,
    ]);
    await reject(db, resumeSql, [
      x.actor.subject,
      "2000-01-01",
      x.actor.binding,
      x.r.id,
      x.r.operation_id,
      randomUUID(),
      x.session,
    ]);
    const other = await x.f.identity("other");
    await db.query("set local role media_upload_server");
    await reject(db, resumeSql, [
      ...evidence(other),
      x.r.id,
      x.r.operation_id,
      randomUUID(),
      x.session,
    ]);
    for (const operation of [
      "storage.tus.upload.create",
      "storage.object.upload.sign",
      "storage.s3.upload",
      "storage.object.copy",
    ]) {
      await db.query("savepoint operation");
      await expect(insert(db, x, x.r.storage_path, operation)).rejects.toMatchObject({
        code: "42501",
      });
      await db.query("rollback to savepoint operation");
    }
    await db.query("savepoint key");
    await expect(insert(db, x, `${x.actor.subject}/arbitrary`)).rejects.toMatchObject({
      code: "42501",
    });
    await db.query("rollback to savepoint key");
  }));

it("serializes simultaneous resume requests and produces only one permit", async () => {
  const db = await admin.connect();
  let x: Fixture | undefined;
  const caller = await dedicatedUploadCaller();
  try {
    await db.query("begin");
    x = await seed(db);
    await db.query("commit");
    const ref = { reservationId: x.r.id, operationId: x.r.operation_id };
    const competing = await allFixtureRequests([
      caller.db.resume!(x.actor, ref, x.request, AbortSignal.timeout(5000)),
      caller.db.resume!(x.actor, ref, randomUUID(), AbortSignal.timeout(5000)),
    ]);
    const admitted = competing.filter((result) => result.resume_permit);
    expect(admitted).toHaveLength(1);
    const nonce = admitted[0].resume_permit!.request_id;
    const first = await allFixtureRequests([
      caller.db.resume!(x.actor, ref, nonce, AbortSignal.timeout(5000)),
      caller.db.resume!(x.actor, ref, nonce, AbortSignal.timeout(5000)),
    ]);
    expect(first[0].resume_permit).toEqual(first[1].resume_permit);
    expect(
      (
        await admin.query(
          "select count(*)::int n from private.media_upload_resume_permits where reservation_id=$1",
          [x.r.id],
        )
      ).rows[0].n,
    ).toBe(1);
  } finally {
    await db.query("rollback");
    db.release();
    if (x) await cleanup(x);
    await caller.close();
  }
});
