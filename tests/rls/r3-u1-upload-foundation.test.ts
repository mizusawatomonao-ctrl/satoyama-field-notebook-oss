import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { claims } from "../fixtures/m3-media";
import { nativeMetadataFixture, uploadFixture, type UploadFixture } from "../fixtures/r3-upload";
import { admin, closeDb } from "./db";

afterAll(closeDb);
async function rollback(run: (db: PoolClient, f: UploadFixture) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await uploadFixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function rejected(db: PoolClient, run: () => Promise<unknown>, code: string) {
  await db.query("savepoint deny");
  try {
    await expect(run()).rejects.toMatchObject({ code });
  } finally {
    await db.query("rollback to savepoint deny");
  }
}
async function asUser(db: PoolClient, f: UploadFixture, other = false) {
  await claims(db, other ? f.actors.other : f.actors.creator);
  await db.query("set local role authenticated");
}
async function insertObject(db: PoolClient, f: UploadFixture, key = f.reservation.storage_path) {
  return db.query("insert into storage.objects(bucket_id,name) values('v2-media',$1)", [key]);
}
async function attribute(
  db: PoolClient,
  f: UploadFixture,
  media: string,
  participant = f.actors.creator.participant,
) {
  return db.query(
    `insert into private.media_creator_attributions
    (media_asset_id,participant_id,source_kind,source_reservation_id)
    values($1,$2,'native_v2_reservation',$3)`,
    [media, participant, f.reservation.id],
  );
}

describe("R3-U1 inactive native Media foundation", () => {
  it("starts with an empty private bucket and ledger, no issuer/finalizer, no application role membership", async () => {
    expect(
      (await admin.query("select public,file_size_limit from storage.buckets where id='v2-media'"))
        .rows,
    ).toEqual([{ public: false, file_size_limit: "47185920" }]);
    expect(
      (await admin.query("select count(*)::int n from private.media_upload_reservations")).rows[0]
        .n,
    ).toBe(0);
    expect(
      (await admin.query("select count(*)::int n from storage.objects where bucket_id='v2-media'"))
        .rows[0].n,
    ).toBe(0);
    expect(
      (
        await admin.query(`select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and proname ~ '(media.*reserv|media.*finaliz)'`)
      ).rows,
    ).toEqual([]);
    const role = (
      await admin.query(`select rolcanlogin,rolinherit,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb
      from pg_roles where rolname='media_upload_policy_reader'`)
    ).rows[0];
    expect(Object.values(role)).toEqual(Array(6).fill(false));
    expect(
      (
        await admin.query(`select 1 from pg_auth_members where
      roleid='media_upload_policy_reader'::regrole and member in
      ('authenticated'::regrole,'anon'::regrole,'service_role'::regrole)`)
      ).rows,
    ).toEqual([]);
  });

  it("preserves the three legacy and INSERT-only v2 PERMISSIVE policies across the G1 stage", async () => {
    const policies = (
      await admin.query(`select policyname,cmd,roles::text[] roles,qual,with_check from pg_policies
      where schemaname='storage' and tablename='objects' and permissive='PERMISSIVE' order by policyname`)
    ).rows;
    const previewSchema = process.env.RLS_PREVIEW_SCHEMA === "true";
    const restrictions = (
      await admin.query(`select policyname,cmd,roles::text[] roles,with_check from pg_policies
      where schemaname='storage' and tablename='objects' and permissive='RESTRICTIVE' order by policyname`)
    ).rows;
    const embargo = previewSchema || process.env.RLS_CONTRACT_PHASE === "after-g1";
    expect(restrictions.map((p) => [p.policyname, p.cmd, p.roles])).toEqual([
      ...(embargo
        ? ["delete", "insert", "select", "update"].map((cmd) => [
            "m5_g1_media_" + cmd + "_embargo",
            cmd.toUpperCase(),
            ["authenticated"],
          ])
        : []),
      ...(previewSchema ? [["r3_original_cutover", "INSERT", ["authenticated"]]] : []),
    ]);
    if (previewSchema)
      expect(restrictions.at(-1)!.with_check).toContain("original_admission_open()");
    expect(policies.map((p) => [p.policyname, p.cmd])).toEqual([
      ...(previewSchema
        ? [
            ["owner_preview_storage_create", "INSERT"],
            ["owner_preview_storage_read", "SELECT"],
          ]
        : []),
      ["private_buckets_insert_own_folder", "INSERT"],
      ["private_buckets_select_own_folder", "SELECT"],
      ["private_buckets_update_own_folder", "UPDATE"],
      ["v2_media_reserved_standard_upload", "INSERT"],
    ]);
    const generationSchema = previewSchema
      ? (
          await admin.query<{ installed: boolean }>(
            "select to_regclass('private.owner_preview_generation') is not null as installed",
          )
        ).rows[0].installed
      : false;
    for (const p of policies.filter((p) => p.policyname.startsWith("owner_preview_storage_"))) {
      expect(p.roles).toEqual(["anon"]);
      const expression = p.with_check ?? p.qual;
      expect(expression).toContain("v2-previews");
      expect(expression).toContain(
        generationSchema && p.cmd === "INSERT"
          ? "owner_preview_admit_upload(name)"
          : "owner_preview_worker_key(name)",
      );
      expect(expression).toContain("storage.object.upload");
      if (p.cmd === "SELECT") expect(expression).toContain("storage.object.get_authenticated");
    }
    for (const p of policies.filter((p) => p.policyname.startsWith("private_buckets_"))) {
      expect(p.roles).toEqual(["authenticated"]);
      expect(`${p.qual}${p.with_check}`).toContain("source-documents");
      expect(`${p.qual}${p.with_check}`).not.toContain("v2-media");
    }
    const fn = (
      await admin.query(`select p.prosecdef,p.proconfig,p.proowner::regrole::text owner,
      has_function_privilege('anon',p.oid,'EXECUTE') anon_execute,
      has_schema_privilege('authenticated','media_upload','USAGE') schema_usage,
      has_function_privilege('authenticated',p.oid,'EXECUTE') policy_execute
      from pg_proc p where p.oid='media_upload.may_insert_reserved_object(text,text)'::regprocedure`)
    ).rows[0];
    expect(fn).toEqual({
      prosecdef: true,
      proconfig: ['search_path=""'],
      owner: "media_upload_policy_reader",
      anon_execute: false,
      schema_usage: false,
      policy_execute: true,
    });
  });

  it("allows only a current creator's exact reserved key and operation; not folder ownership", async () =>
    rollback(async (db, f) => {
      await asUser(db, f);
      await db.query("select set_config('storage.operation','storage.object.upload',true)");
      await insertObject(db, f);
      await rejected(db, () => insertObject(db, f), "23505");
      await rejected(
        db,
        () => insertObject(db, f, `${f.actors.creator.id}/arbitrary.jpg`),
        "42501",
      );
      await db.query("reset role");
      await asUser(db, f, true);
      await rejected(db, () => insertObject(db, f), "42501");
    }));

  it.each([
    "storage.tus.upload.create",
    "storage.object.upload.sign",
    "storage.s3.upload",
    "storage.object.copy",
    "",
    "object",
  ])("rejects operation %s even with a valid reservation", async (operation) =>
    rollback(async (db, f) => {
      await asUser(db, f);
      await db.query("select set_config('storage.operation',$1,true)", [operation]);
      await rejected(db, () => insertObject(db, f), "42501");
    }),
  );

  it.each([
    "update private.media_upload_reservations set expires_at=clock_timestamp()-interval '1 second',created_at=clock_timestamp()-interval '1 hour' where id=$1",
    "update private.media_upload_reservations set state='revoked',revoked_at=clock_timestamp() where id=$1",
    "update private.media_upload_reservations set binding_epoch=binding_epoch+1 where id=$1",
    "update public.session_memberships set generation=generation+1 where survey_id=$2 and participant_id=$3",
    "update public.session_memberships set role='viewer' where survey_id=$2 and participant_id=$3",
    "update public.session_memberships set valid_until=clock_timestamp()-interval '1 second',valid_from=clock_timestamp()-interval '1 hour' where survey_id=$2 and participant_id=$3",
    "update public.surveys set archived_at=clock_timestamp() where id=$2",
    "update public.observations set archived_at=clock_timestamp() where id=$4",
    "update public.sites set archived_at=clock_timestamp() where id=$5",
    "update public.programs set state='archived',archived_at=clock_timestamp(),archived_by_participant_id=$3,archive_reason='fixture' where id=$6",
    "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where id=$7",
  ])("rechecks live evidence after trusted fixture mutation: %s", async (sql) =>
    rollback(async (db, f) => {
      // Some invalid combinations deliberately bypass guards; the upload predicate
      // must independently fail closed. These writes only seed local test evidence.
      await db.query("set local session_replication_role='replica'");
      // Supply only referenced parameters (pg rejects unused parameter type holes).
      const params = [
        f.reservation.id,
        f.survey,
        f.actors.creator.participant,
        f.observation,
        f.site,
        f.program,
        f.binding.id,
      ];
      const used = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      const values: unknown[] = [];
      const rewritten = sql.replace(/\$(\d+)/g, (_, i: string) => {
        values.push(params[Number(i) - 1]);
        return `$${values.length}`;
      });
      expect(used.length).toBeGreaterThan(0);
      await db.query(rewritten, values);
      await db.query("set local session_replication_role='origin'");
      await asUser(db, f);
      await db.query("select set_config('storage.operation','storage.object.upload',true)");
      await rejected(db, () => insertObject(db, f), "42501");
    }),
  );

  it("denies direct private-table DML, helper calls, subject arguments, role escalation and forged claims", async () =>
    rollback(async (db, f) => {
      await asUser(db, f);
      for (const sql of [
        "select * from private.media_upload_reservations",
        "update private.media_upload_reservations set state='finalized'",
        "delete from private.media_upload_reservations",
        "insert into private.media_upload_reservations(id) values(gen_random_uuid())",
        "select media_upload.may_insert_reserved_object('v2-media',null)",
        "select media_upload.may_insert_reserved_object(null,null)",
      ])
        await rejected(db, () => db.query(sql), "42501");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({
          sub: f.actors.other.id,
          role: "authenticated",
          is_anonymous: false,
          participant_id: f.actors.creator.participant,
          binding_id: f.binding.id,
          binding_epoch: 1,
          user_metadata: { participant_id: f.actors.creator.participant },
        }),
      ]);
      await db.query("select set_config('storage.operation','storage.object.upload',true)");
      await rejected(db, () => insertObject(db, f), "42501");
      // A superuser session can SET ROLE even after assuming authenticated.
      // Change session authorization too, so the shim exercises the API role.
      const sessionSuperuser = (
        await db.query("select rolsuper from pg_roles where rolname=session_user")
      ).rows[0].rolsuper as boolean;
      if (sessionSuperuser) await db.query("set local session authorization authenticated");
      try {
        await rejected(db, () => db.query("set local role media_upload_policy_reader"), "42501");
      } finally {
        if (sessionSuperuser) await db.query("reset session authorization");
      }
    }));

  it("rejects duplicate operation/key, invalid binding/parent/digest/size and success/reuse transitions", async () =>
    rollback(async (db, f) => {
      for (const [overrides, code] of [
        [{ operation_id: f.reservation.operation_id }, "23505"],
        [{ id: f.reservation.id, storage_path: f.reservation.storage_path }, "23505"],
        [{ binding_epoch: 99 }, "23514"],
        [{ survey_id: f.second }, "23514"],
        [{ participant_id: f.actors.other.participant }, "23514"],
        [{ expected_sha256: "unknown" }, "23514"],
        [{ expected_size_bytes: 0 }, "23514"],
        [{ state: "finalized" }, "23514"],
      ] as const)
        await rejected(db, () => f.reserve(overrides), code);
      for (const sql of [
        "update private.media_upload_reservations set state='finalized' where id=$1",
        "update private.media_upload_reservations set state='upload_observed' where id=$1",
        "update private.media_upload_reservations set state='expired' where id=$1",
        "update private.media_upload_reservations set binding_epoch=2 where id=$1",
        "delete from private.media_upload_reservations where id=$1",
      ])
        await rejected(db, () => db.query(sql, [f.reservation.id]), "42501");
      await db.query("update private.media_upload_reservations set state='revoked' where id=$1", [
        f.reservation.id,
      ]);
      await rejected(
        db,
        () =>
          db.query("update private.media_upload_reservations set state='reserved' where id=$1", [
            f.reservation.id,
          ]),
        "42501",
      );
    }));

  it("accepts native finalized evidence without a dummy legacy owner, retains legacy rows and immutability", async () =>
    rollback(async (db, f) => {
      const legacyBefore = (
        await db.query("select * from private.media_creator_attributions where media_asset_id=$1", [
          f.own[0],
        ])
      ).rows;
      const native = await nativeMetadataFixture(db, f);
      await attribute(db, f, native);
      expect(
        (
          await db.query(
            "select source_legacy_owner_id,source_reservation_id from private.media_creator_attributions where media_asset_id=$1",
            [native],
          )
        ).rows,
      ).toEqual([{ source_legacy_owner_id: null, source_reservation_id: f.reservation.id }]);
      for (const id of [native, f.own[0]]) {
        await rejected(
          db,
          () =>
            db.query(
              "update private.media_creator_attributions set recorded_at=now() where media_asset_id=$1",
              [id],
            ),
          "42501",
        );
        await rejected(
          db,
          () =>
            db.query("delete from private.media_creator_attributions where media_asset_id=$1", [
              id,
            ]),
          "42501",
        );
      }
      expect(
        (
          await db.query(
            "select * from private.media_creator_attributions where media_asset_id=$1",
            [f.own[0]],
          )
        ).rows,
      ).toEqual(legacyBefore);
    }));

  it("rejects unfinished/mismatched native evidence and mixed native/legacy source shapes", async () =>
    rollback(async (db, f) => {
      const native = await nativeMetadataFixture(db, f, false);
      await rejected(db, () => attribute(db, f, native), "23514");
      await db.query("set local session_replication_role='replica'");
      await db.query("update private.media_upload_reservations set state='finalized' where id=$1", [
        f.reservation.id,
      ]);
      await db.query("set local session_replication_role='origin'");
      await rejected(db, () => attribute(db, f, native, f.actors.other.participant), "23514");
      await rejected(
        db,
        () =>
          db.query(
            `insert into private.media_creator_attributions
          (media_asset_id,participant_id,source_kind,source_legacy_owner_id)
          values($1,$2,'legacy_owner_mapping',$3)`,
            [native, f.actors.creator.participant, f.actors.creator.id],
          ),
        "23514",
      );
      await rejected(
        db,
        () =>
          db.query(
            `insert into private.media_creator_attributions
      (media_asset_id,participant_id,source_kind,source_reservation_id,source_legacy_owner_id)
      values($1,$2,'native_v2_reservation',$3,$4)`,
            [native, f.actors.creator.participant, f.reservation.id, f.actors.creator.id],
          ),
        "23514",
      );
      await rejected(
        db,
        () =>
          db.query(
            `insert into private.media_creator_attributions
      (media_asset_id,participant_id,source_kind) values($1,$2,'legacy_owner_mapping')`,
            [native, f.actors.creator.participant],
          ),
        "23514",
      );
    }));

  it("keeps v1 in media and denies v2 raw INSERT/UPDATE/SELECT; ordinary v2 Observation writes still work", async () =>
    rollback(async (db, f) => {
      const frozen = (
        await db.query("select to_regprocedure('private.guard_g0_v1_write()') is not null g0")
      ).rows[0].g0;
      await asUser(db, f);
      const sql = `insert into public.media_assets(observation_id,client_sync_id,media_type,storage_bucket,storage_path,mime_type,file_size_bytes)
      values($1,$2,'image','v2-media',$3,'image/jpeg',45)`;
      await rejected(
        db,
        () => db.query(sql, [f.legacyObservation, randomUUID(), f.reservation.storage_path]),
        frozen ? "42501" : "23514",
      );
      await rejected(
        db,
        () => db.query(sql, [f.observation, randomUUID(), f.reservation.storage_path]),
        "42501",
      );
      expect(
        (await db.query("update public.media_assets set display_order=4 where id=$1", [f.own[0]]))
          .rowCount,
      ).toBe(0);
      expect(
        (await db.query("select id from public.media_assets where id=$1", [f.own[0]])).rows,
      ).toEqual([]);
      expect(
        (
          await db.query(
            "update public.observations set current_vernacular_name='R3 regression' where id=$1",
            [f.observation],
          )
        ).rowCount,
      ).toBe(1);
    }));
});
