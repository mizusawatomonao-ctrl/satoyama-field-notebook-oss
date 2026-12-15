import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "../fixtures/m4-delivery";
import {
  evidence,
  finalizationFixture,
  finishSql,
  inspectSql,
  reserveSql,
  type FinalizationFixture,
} from "../fixtures/r3-finalization";
import { originalBytes, originalDigest } from "../fixtures/r3-upload";
import type { Reservation } from "../../src/lib/media/native-v2/contract";

afterAll(closeDb);
async function rollback(run: (db: PoolClient, f: FinalizationFixture) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await finalizationFixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function server(db: PoolClient) {
  await db.query("reset role");
  await db.query("set local role media_upload_server");
}
async function reserve(db: PoolClient, f: FinalizationFixture, operation: string = randomUUID()) {
  await server(db);
  return (
    await db.query(reserveSql, [
      ...evidence(f.actor),
      f.observation,
      operation,
      originalBytes.length,
      "image/jpeg",
      originalDigest,
    ])
  ).rows[0].payload as Reservation;
}
async function object(db: PoolClient, r: Reservation) {
  await db.query("reset role");
  await db.query("insert into storage.objects(bucket_id,name) values($1,$2)", [
    r.storage_bucket,
    r.storage_path,
  ]);
  await server(db);
}
const ref = (f: FinalizationFixture, r: Reservation) => [
  ...evidence(f.actor),
  r.id,
  r.operation_id,
];
async function rejected(db: PoolClient, sql: string, values: unknown[] = [], code = "42501") {
  await db.query("savepoint rejected");
  try {
    await expect(db.query(sql, values)).rejects.toMatchObject({ code });
  } finally {
    await db.query("rollback to savepoint rejected");
  }
}

describe("R3-U2 dedicated reservation and atomic finalization", () => {
  it("keeps functions private, minimal, postgres-owned and raw ledgers closed", async () => {
    const funcs = (
      await admin.query(`select p.proname,p.prosecdef,p.proconfig,p.proowner::regrole::text owner,
      has_function_privilege('authenticated',p.oid,'EXECUTE') jwt,
      has_function_privilege('service_role',p.oid,'EXECUTE') service,
      has_function_privilege('media_upload_server',p.oid,'EXECUTE') server
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
      and p.proname in ('reserve_native_media_upload','inspect_native_media_upload','finish_native_media_upload','lock_native_media_upload')`)
    ).rows;
    expect(funcs).toHaveLength(4);
    for (const f of funcs)
      expect(f).toMatchObject({
        owner: "postgres",
        proconfig: ['search_path=""'],
        jwt: false,
        service: false,
        prosecdef: f.proname !== "lock_native_media_upload",
        server: f.proname !== "lock_native_media_upload",
      });
    for (const role of ["anon", "authenticated", "service_role", "media_upload_server"])
      for (const table of [
        "media_upload_reservations",
        "media_upload_receipts",
        "media_upload_finalization_gate",
      ])
        expect(
          (
            await admin.query(
              "select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') yes",
              [role, `private.${table}`],
            )
          ).rows[0].yes,
        ).toBe(false);
  });

  it("issues exact server keys, reuses only identical intent and atomically returns one immutable receipt", async () =>
    rollback(async (db, f) => {
      const r = await reserve(db, f);
      expect(r.storage_path).toBe(`${f.actor.subject}/native-v2/${r.id}`);
      expect(await reserve(db, f, r.operation_id)).toEqual(r);
      await rejected(db, reserveSql, [
        ...evidence(f.actor),
        f.observation,
        r.operation_id,
        originalBytes.length + 1,
        "image/jpeg",
        originalDigest,
      ]);
      await object(db, r);
      const args = [...ref(f, r), "matched", originalBytes.length, "image/jpeg", originalDigest];
      const first = (await db.query(finishSql, args)).rows[0].payload;
      expect(first.reservation.state).toBe("finalized");
      expect((await db.query(finishSql, args)).rows[0].payload).toEqual(first);
      expect((await db.query(inspectSql, ref(f, r))).rows[0].payload).toEqual(first);
      await db.query("reset role");
      const facts = (
        await db.query(
          `select ma.owner_id,ma.observation_id,ma.storage_bucket,ma.storage_path,
      a.participant_id,a.source_kind,a.source_legacy_owner_id,a.source_reservation_id,
      po.object_class,k.storage_path key from public.media_assets ma
      join private.media_creator_attributions a on a.media_asset_id=ma.id
      join private.protected_media_objects po on po.media_asset_id=ma.id
      join private.protected_media_object_keys k on k.protected_media_object_id=po.id where ma.id=$1`,
          [first.receipt.media_asset_id],
        )
      ).rows[0];
      expect(facts).toMatchObject({
        owner_id: f.actor.subject,
        observation_id: f.observation,
        storage_bucket: "v2-media",
        storage_path: r.storage_path,
        participant_id: f.actors.creator.participant,
        source_kind: "native_v2_reservation",
        source_legacy_owner_id: null,
        source_reservation_id: r.id,
        object_class: "original",
        key: r.storage_path,
      });
      expect(
        (await db.query("select count(*)::int n from private.media_upload_finalization_gate"))
          .rows[0].n,
      ).toBe(0);
      await rejected(
        db,
        "update private.media_upload_receipts set operation_id=gen_random_uuid() where reservation_id=$1",
        [r.id],
      );
      await rejected(db, "delete from private.media_upload_receipts where reservation_id=$1", [
        r.id,
      ]);
      // M4 can resolve and audit exactly this registered original, creator only.
      await db.query("set local role media_delivery_server");
      const prepared = (
        await db.query(
          "select private.resolve_media_delivery($1,false,$2,'original',null,'2099-01-01') payload",
          [f.actor.subject, first.receipt.media_asset_id],
        )
      ).rows[0].payload;
      expect(prepared).toMatchObject({ storage_bucket: "v2-media", storage_path: r.storage_path });
      await db.query("select private.authorize_original_media_delivery($1,$2,false,'2099-01-01')", [
        prepared.request_id,
        f.actor.subject,
      ]);
      await rejected(
        db,
        "select private.resolve_media_delivery($1,false,$2,'original',null,'2099-01-01')",
        [f.actors.other.id, first.receipt.media_asset_id],
      );
      await db.query("reset role");
      expect(
        (
          await db.query(
            "select count(*)::int n from private.media_original_release_events where media_asset_id=$1",
            [first.receipt.media_asset_id],
          )
        ).rows[0].n,
      ).toBe(1);
    }));

  it("keeps parent owner when native creator differs, without dummy legacy attribution", async () =>
    rollback(async (db, f) => {
      await db.query("set local session_replication_role='replica'");
      await db.query("update public.observations set owner_id=$1 where id=$2", [
        f.actors.legacyOwner.id,
        f.observation,
      ]);
      await db.query("set local session_replication_role='origin'");
      const r = await reserve(db, f);
      await object(db, r);
      const x = (
        await db.query(finishSql, [
          ...ref(f, r),
          "matched",
          originalBytes.length,
          "image/jpeg",
          originalDigest,
        ])
      ).rows[0].payload;
      await db.query("reset role");
      expect(
        (
          await db.query("select owner_id from public.media_assets where id=$1", [
            x.receipt.media_asset_id,
          ])
        ).rows[0].owner_id,
      ).toBe(f.actors.legacyOwner.id);
    }));

  it.each(["other", "viewer", "administrator", "outsider", "expired", "revoked"] as const)(
    "refuses %s issuance and receipt access",
    async (label) =>
      rollback(async (db, f) => {
        const r = await reserve(db, f);
        const other = await f.identity(label);
        await server(db);
        await rejected(db, reserveSql, [
          ...evidence(other),
          f.observation,
          randomUUID(),
          originalBytes.length,
          "image/jpeg",
          originalDigest,
        ]);
        await rejected(db, inspectSql, [...evidence(other), r.id, r.operation_id]);
        await rejected(db, finishSql, [
          ...evidence(other),
          r.id,
          r.operation_id,
          "matched",
          originalBytes.length,
          "image/jpeg",
          originalDigest,
        ]);
      }),
  );

  it.each([
    "update public.session_memberships set status='revoked',revoked_at=clock_timestamp(),revoked_by_participant_id=granted_by_participant_id,revoke_reason='fixture' where survey_id=$1",
    "update public.session_memberships set generation=generation+1 where survey_id=$1",
    "update public.session_memberships set role='viewer' where survey_id=$1",
    "update public.surveys set ended_at=clock_timestamp() where id=$1",
    "update public.surveys set archived_at=clock_timestamp() where id=$1",
    "update public.observations set archived_at=clock_timestamp() where survey_id=$1",
    "update public.observations set creator_participant_id=(select id from public.participants where id <> observations.creator_participant_id limit 1) where survey_id=$1",
    "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where id=$2",
    "update public.device_installations set state='retired',retired_at=clock_timestamp() where binding_id=$2",
    "update private.media_upload_reservations set state='revoked',revoked_at=clock_timestamp() where id=$3",
  ])("rechecks revocation/parent/lifecycle under locks: %s", async (sql) =>
    rollback(async (db, f) => {
      const r = await reserve(db, f);
      await object(db, r);
      await db.query("reset role");
      await db.query("set local session_replication_role='replica'");
      const all = [f.survey, f.binding.id, r.id],
        params: unknown[] = [];
      const rewritten = sql.replace(/\$(\d+)/g, (_, n) => {
        params.push(all[Number(n) - 1]);
        return `$${params.length}`;
      });
      await db.query(rewritten, params);
      await db.query("set local session_replication_role='origin'");
      await server(db);
      await rejected(db, finishSql, [
        ...ref(f, r),
        "matched",
        originalBytes.length,
        "image/jpeg",
        originalDigest,
      ]);
    }),
  );

  it("records uncertainty, allows full retry only on confirmed absence, never finalizes mismatches", async () =>
    rollback(async (db, f) => {
      const r = await reserve(db, f);
      const finish = (
        outcome: string,
        size: number | null = null,
        mime: string | null = null,
        digest: string | null = null,
      ) => db.query(finishSql, [...ref(f, r), outcome, size, mime, digest]);
      expect((await finish("uncertain")).rows[0].payload.reservation.state).toBe("uncertain");
      expect((await finish("missing")).rows[0].payload.reservation.state).toBe("reserved");
      await object(db, r);
      expect((await finish("missing")).rows[0].payload.reservation.state).toBe("uncertain");
      for (const [size, mime, digest] of [
        [originalBytes.length, "image/jpeg", "00".repeat(32)],
        [1, "image/jpeg", originalDigest],
        [originalBytes.length, "video/mp4", originalDigest],
      ] as const) {
        const result = (await finish("matched", size, mime, digest)).rows[0].payload;
        expect(result.receipt).toBeNull();
        expect(result.reservation.state).toBe("uncertain");
      }
      // A new successful byte verification may resolve uncertainty; still one Media.
      expect(
        (await finish("matched", originalBytes.length, "image/jpeg", originalDigest)).rows[0]
          .payload.receipt,
      ).toBeTruthy();
    }));

  it("checks reservation expiry at the installed historical or recovery contract", async () =>
    rollback(async (db, f) => {
      const r = await reserve(db, f);
      await object(db, r);
      await db.query("reset role");
      // CI deliberately tests the unchanged 0042 contract before applying later migrations.
      const recovery = !(
        await db.query(
          "select pg_get_functiondef('private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid)'::regprocedure) definition",
        )
      ).rows[0].definition.includes("r.expires_at <= clock_timestamp()");
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 second' where id=$1",
        [r.id],
      );
      await db.query("set local session_replication_role='origin'");
      await server(db);
      const args = [...ref(f, r), "matched", originalBytes.length, "image/jpeg", originalDigest];
      if (recovery)
        expect((await db.query(finishSql, args)).rows[0].payload.receipt.operation_id).toBe(
          r.operation_id,
        );
      else await rejected(db, finishSql, args);
    }));

  it("rejects forged binding, expired verified JWT, operation mismatch and unregistered Media access", async () =>
    rollback(async (db, f) => {
      const r = await reserve(db, f);
      await rejected(db, inspectSql, [
        f.actor.subject,
        "2000-01-01",
        f.actor.binding,
        r.id,
        r.operation_id,
      ]);
      const binding = JSON.parse(f.actor.binding);
      binding[4]++;
      await rejected(db, inspectSql, [
        f.actor.subject,
        f.actor.expiresAt,
        JSON.stringify(binding),
        r.id,
        r.operation_id,
      ]);
      await rejected(db, inspectSql, [...evidence(f.actor), r.id, randomUUID()]);
      await db.query("reset role");
      await db.query("set local role media_delivery_server");
      await rejected(
        db,
        "select private.resolve_media_delivery($1,false,$2,'original',null,'2099-01-01')",
        [f.actor.subject, r.id],
      );
    }));
});
