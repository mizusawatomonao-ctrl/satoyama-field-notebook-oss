import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { type Label } from "../fixtures/m3-media";
import {
  admin,
  closeDb,
  denied,
  derivativeSql,
  final,
  originalSql,
  resolve,
  resolveSql,
  rollback,
  server,
  trusted,
  user,
} from "../fixtures/m4-delivery";

afterAll(closeDb);
describe("M4-A exact protected delivery", () => {
  it("resolves only server fields, independently authorizes/audits originals, consumes once", async () => {
    await rollback(async (db, f) => {
      const prepared = await resolve(db, f);
      expect(Object.keys(prepared).sort()).toEqual([
        "request_id",
        "storage_bucket",
        "storage_path",
      ]);
      await db.query("reset role");
      expect((await db.query("select * from private.media_original_release_events")).rows).toEqual(
        [],
      );
      await db.query("set local synchronous_commit=off");
      const decision = await final(db, prepared.request_id, f.actors.creator);
      expect(Object.keys(decision).sort()).toEqual(["authorized_at", "request_id"]);
      expect(decision.request_id).toBe(prepared.request_id);
      expect((await db.query("show synchronous_commit")).rows[0].synchronous_commit).toBe("on");
      await db.query("reset role");
      const event = (await db.query("select * from private.media_original_release_events")).rows[0];
      expect(event).toMatchObject({
        request_id: prepared.request_id,
        media_asset_id: f.own[0],
        protected_object_id: f.objects[f.own[0]],
        observation_id: f.observation,
        survey_id: f.survey,
        creator_participant_id: f.actors.creator.participant,
        membership_generation: "1",
      });
      expect(Object.keys(event).sort()).toEqual([
        "authorized_at",
        "creator_participant_id",
        "media_asset_id",
        "membership_generation",
        "observation_id",
        "protected_object_id",
        "request_id",
        "survey_id",
      ]);
      for (const secret of [
        prepared.storage_path,
        f.actors.creator.id,
        "filename",
        "EXIF",
        "gps",
        "binding",
        "storage",
      ])
        expect(JSON.stringify(event)).not.toContain(secret);
      expect((await db.query("select * from private.media_delivery_preparations")).rows).toEqual(
        [],
      );
      await server(db);
      await denied(db, originalSql, [prepared.request_id, f.actors.creator.id, false]);
    });
  });
  it("derivative version is exact, cannot call original boundary and never falls back", async () => {
    await rollback(async (db, f) => {
      const p = await resolve(db, f, f.actors.creator, f.own[0], "preview", 1);
      expect(p.storage_path).toBe("M3_PRIVATE_DERIVATIVE");
      await denied(db, originalSql, [p.request_id, f.actors.creator.id, false]);
      expect((await final(db, p.request_id, f.actors.creator, false)).request_id).toBe(
        p.request_id,
      );
      for (const [cls, version] of [
        ["preview", 2],
        ["thumbnail", 1],
        ["poster", 1],
        ["preview", null],
        ["original", 1],
        ["unreviewed", 1],
      ] as const)
        await denied(db, resolveSql, [f.actors.creator.id, false, f.own[0], cls, version]);
      const original = await resolve(db, f);
      await denied(db, derivativeSql, [original.request_id, f.actors.creator.id, false]);
      await db.query("reset role");
      expect((await db.query("select * from private.media_original_release_events")).rows).toEqual(
        [],
      );
    });
  });
  it.each([
    "other",
    "legacyOwner",
    "viewer",
    "leader",
    "siteViewer",
    "siteSteward",
    "administrator",
    "outsider",
    "expired",
    "revoked",
    "scheduled",
  ] as Label[])("%s has no creator/contributor bypass", async (label) => {
    await rollback(async (db, f) => {
      await server(db);
      await denied(db, resolveSql, [f.actors[label].id, false, f.own[0], "original", null]);
      await denied(db, resolveSql, [
        f.actors[label].id,
        false,
        f.mediaByActor[label],
        "original",
        null,
      ]);
    });
  });
  it.each([
    "membership",
    "binding",
    "anonymous",
    "participant",
    "epoch",
    "parent",
    "media-parent",
    "v1",
    "archived-observation",
    "archived-media",
    "object",
    "key",
    "derivative-path",
  ])("final rechecks %s after resolution", async (kind) => {
    await rollback(async (db, f) => {
      const p = await resolve(
        db,
        f,
        f.actors.creator,
        f.own[0],
        kind === "derivative-path" ? "preview" : "original",
        kind === "derivative-path" ? 1 : null,
      );
      if (kind === "membership")
        await trusted(
          db,
          "update public.session_memberships set valid_until=clock_timestamp() where survey_id=$1 and participant_id=$2",
          [f.survey, f.actors.creator.participant],
        );
      if (kind === "binding")
        await trusted(
          db,
          "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where auth_subject=$1",
          [f.actors.creator.id],
        );
      if (kind === "anonymous")
        await trusted(db, "update auth.users set is_anonymous=true where id=$1", [
          f.actors.creator.id,
        ]);
      if (kind === "participant")
        await trusted(db, "update public.participants set status='disabled' where id=$1", [
          f.actors.creator.participant,
        ]);
      if (kind === "epoch")
        await trusted(
          db,
          "update public.participant_auth_bindings set binding_epoch=binding_epoch+1 where auth_subject=$1",
          [f.actors.creator.id],
        );
      if (kind === "parent") {
        await trusted(db, "update public.observations set survey_id=$1 where id=$2", [
          f.second,
          f.observation,
        ]);
        await trusted(
          db,
          `insert into public.session_memberships(survey_id,participant_id,role,generation,granted_by_participant_id,grant_reason)
            values($1,$2,'contributor',1,$2,'fixture')`,
          [f.second, f.actors.creator.participant],
        );
      }
      if (kind === "media-parent")
        await trusted(db, "update public.media_assets set observation_id=$1 where id=$2", [
          f.legacyObservation,
          f.own[0],
        ]);
      if (kind === "v1")
        await trusted(db, "update public.surveys set authz_version=1 where id=$1", [f.survey]);
      if (kind === "archived-observation")
        await trusted(
          db,
          "update public.observations set archived_at=clock_timestamp() where id=$1",
          [f.observation],
        );
      if (kind === "archived-media")
        await trusted(
          db,
          "update public.media_assets set archived_at=clock_timestamp() where id=$1",
          [f.own[0]],
        );
      if (kind === "object")
        await trusted(
          db,
          "update private.protected_media_objects set media_asset_id=$1 where id=$2",
          [randomUUID(), f.objects[f.own[0]]],
        );
      if (kind === "key")
        await trusted(
          db,
          "update private.protected_media_object_keys set storage_path='wrong' where protected_media_object_id=$1",
          [f.objects[f.own[0]]],
        );
      if (kind === "derivative-path")
        await trusted(
          db,
          "update public.media_derivatives set storage_path='changed' where media_asset_id=$1",
          [f.own[0]],
        );
      await server(db);
      await denied(db, kind === "derivative-path" ? derivativeSql : originalSql, [
        p.request_id,
        f.actors.creator.id,
        false,
      ]);
      await db.query("reset role");
      expect((await db.query("select * from private.media_original_release_events")).rows).toEqual(
        [],
      );
    });
  });
  it("archive/end preserves valid creator read and original and derivative registrations are mandatory", async () => {
    await rollback(async (db, f) => {
      await trusted(
        db,
        "update public.surveys set ended_at=clock_timestamp(),archived_at=clock_timestamp() where id=$1",
        [f.survey],
      );
      const p = await resolve(db, f);
      await final(db, p.request_id, f.actors.creator);
      await trusted(
        db,
        "delete from private.protected_media_object_keys where protected_media_object_id=$1",
        [f.derivative],
      );
      await server(db);
      await denied(db, resolveSql, [f.actors.creator.id, false, f.own[0], "preview", 1]);
      await trusted(
        db,
        "delete from private.protected_media_object_keys where protected_media_object_id=$1",
        [f.objects[f.own[1]]],
      );
      await server(db);
      await denied(db, resolveSql, [f.actors.creator.id, false, f.own[1], "original", null]);
      await denied(db, resolveSql, [f.actors.creator.id, false, randomUUID(), "original", null]);
      await denied(db, originalSql, [randomUUID(), f.actors.creator.id, false]);
    });
  });
  it("prepared request cannot switch verified user or anonymous claim", async () => {
    await rollback(async (db, f) => {
      const p = await resolve(db, f);
      await denied(db, originalSql, [p.request_id, f.actors.other.id, false]);
      await denied(db, originalSql, [p.request_id, f.actors.creator.id, true]);
      await denied(db, originalSql, [p.request_id, f.actors.creator.id, null]);
    });
  });
  it.each(["original", "preview"])(
    "requires the logical %s registration, not just raw records",
    async (objectClass) => {
      await rollback(async (db, f) => {
        const object = objectClass === "original" ? f.objects[f.own[0]] : f.derivative;
        await trusted(
          db,
          "delete from private.protected_media_object_keys where protected_media_object_id=$1",
          [object],
        );
        await trusted(db, "delete from private.protected_media_objects where id=$1", [object]);
        await server(db);
        await denied(db, resolveSql, [
          f.actors.creator.id,
          false,
          f.own[0],
          objectClass,
          objectClass === "original" ? null : 1,
        ]);
      });
    },
  );
  it("clients and service_role cannot resolve keys, finalize, forge audits, or assume the server role", async () => {
    await rollback(async (db, f) => {
      const p = await resolve(db, f);
      for (const role of ["authenticated", "anon", "service_role"]) {
        await user(db, f.actors.creator);
        await db.query("reset role");
        await db.query(`set local role ${role}`);
        await denied(db, resolveSql, [f.actors.creator.id, false, f.own[0], "original", null]);
        await denied(db, originalSql, [p.request_id, f.actors.creator.id, false]);
        await denied(db, derivativeSql, [p.request_id, f.actors.creator.id, false]);
        await denied(db, "select * from private.media_delivery_preparations", []);
        await denied(db, "select * from private.media_original_release_events", []);
        await denied(
          db,
          "insert into private.media_original_release_events(request_id) values($1)",
          [randomUUID()],
        );
      }
      await server(db);
      await denied(db, "select * from public.media_assets", []);
      await denied(db, "select * from private.media_original_release_events", []);
      await denied(
        db,
        "select private.finish_media_delivery($1,$2,false,true,'2099-01-01'::timestamptz)",
        [p.request_id, f.actors.creator.id],
      );
    });
  });
  it("audit row mutation and truncation are rejected, including for the owner", async () => {
    await rollback(async (db, f) => {
      const p = await resolve(db, f);
      await final(db, p.request_id, f.actors.creator);
      await db.query("reset role");
      await denied(
        db,
        "update private.media_original_release_events set authorized_at=clock_timestamp() where request_id=$1",
        [p.request_id],
      );
      await denied(db, "delete from private.media_original_release_events where request_id=$1", [
        p.request_id,
      ]);
      await denied(db, "truncate private.media_original_release_events", []);
    });
  });
  it("rejects retained repeatable-read snapshots", async () => {
    const db = await admin.connect();
    try {
      await db.query("begin isolation level repeatable read");
      await server(db);
      await denied(db, resolveSql, [randomUUID(), false, randomUUID(), "original", null]);
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
  it.each([null, "2000-01-01", "infinity"])(
    "rejects missing, expired or nonfinite verified credential deadline: %s",
    async (expiry) => {
      await rollback(async (db, f) => {
        const p = await resolve(db, f);
        await denied(db, "select private.resolve_media_delivery($1,false,$2,'original',null,$3)", [
          f.actors.creator.id,
          f.own[0],
          expiry,
        ]);
        await denied(db, "select private.authorize_original_media_delivery($1,$2,false,$3)", [
          p.request_id,
          f.actors.creator.id,
          expiry,
        ]);
      });
    },
  );
  it("catalog has closed function/table ACLs, postgres ownership, empty paths and volatile operations", async () => {
    const functions = (
      await admin.query(`select p.proname,p.prosecdef,p.provolatile,p.proconfig,
      pg_get_userbyid(p.proowner) owner,
      has_function_privilege('anon',p.oid,'execute') anon,
      has_function_privilege('authenticated',p.oid,'execute') authenticated,
      has_function_privilege('service_role',p.oid,'execute') service,
      has_function_privilege('media_delivery_server',p.oid,'execute') server,
      exists(select 1 from aclexplode(p.proacl) a where grantee=0 and privilege_type='EXECUTE') public
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
      and p.proname in ('lock_media_delivery_state','finish_media_delivery','resolve_media_delivery',
      'authorize_original_media_delivery','authorize_derivative_media_delivery','discard_media_delivery')`)
    ).rows;
    expect(functions).toHaveLength(6);
    for (const f of functions) {
      expect(f).toMatchObject({
        owner: "postgres",
        provolatile: "v",
        proconfig: ['search_path=""'],
        anon: false,
        authenticated: false,
        service: false,
        public: false,
      });
      const entry = !["lock_media_delivery_state", "finish_media_delivery"].includes(f.proname);
      expect(f.prosecdef).toBe(entry);
      expect(f.server).toBe(entry);
    }
    const tables = (
      await admin.query(`select c.relname,c.relrowsecurity,pg_get_userbyid(c.relowner) owner,
      (select count(*) from pg_policy p where p.polrelid=c.oid)::int policies
      from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='private'
      and c.relname in ('media_delivery_preparations','media_original_release_events')`)
    ).rows;
    expect(tables).toHaveLength(2);
    for (const t of tables)
      expect(t).toMatchObject({ relrowsecurity: true, owner: "postgres", policies: 0 });
    for (const role of ["anon", "authenticated", "service_role", "authenticator"])
      expect(
        (
          await admin.query("select exists(select 1 from pg_roles where rolname=$1) present", [
            role,
          ])
        ).rows[0].present
          ? (
              await admin.query("select pg_has_role($1,'media_delivery_server','MEMBER') member", [
                role,
              ])
            ).rows[0].member
          : false,
      ).toBe(false);
  });
});
