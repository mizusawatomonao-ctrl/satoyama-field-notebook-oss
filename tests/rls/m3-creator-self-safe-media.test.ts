import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { creatorSafeMediaSchema } from "../../src/lib/media/creator-safe-media-contract";
import { claims, mediaFixture, type Actor, type Label } from "../fixtures/m3-media";
import { admin, closeDb } from "./db";

const rpc = "public.get_observation_media_creator_safe";
const helper = "private.can_read_media_creator_self_v2";
const migrationPath =
  "supabase/migrations/0034_media_creator_self_safe_authorization_foundation.sql";
type Fixture = Awaited<ReturnType<typeof mediaFixture>>;
async function rollback(run: (db: PoolClient, f: Fixture) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await mediaFixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function as(db: PoolClient, actor: Actor | null) {
  await db.query("reset role");
  await claims(db, actor);
  await db.query(`set local role ${actor ? "authenticated" : "anon"}`);
}
async function read(db: PoolClient, id: string | null) {
  return (await db.query(`select ${rpc}($1) payload`, [id])).rows[0].payload;
}
async function rejected(db: PoolClient, sql: string, args: unknown[], message?: string) {
  await db.query("savepoint denied");
  try {
    await expect(db.query(sql, args)).rejects.toMatchObject({
      code: "42501",
      ...(message ? { message } : {}),
    });
  } finally {
    await db.query("rollback to savepoint denied");
  }
}
async function trusted(db: PoolClient, sql: string, args: unknown[]) {
  await db.query("reset role");
  await db.query("set local session_replication_role='replica'");
  await db.query(sql, args);
  await db.query("set local session_replication_role='origin'");
}
afterAll(closeDb);

describe("M3 creator self + current contributor", () => {
  it("returns exactly five fields in deterministic display/timestamp/UUID order without disclosure", async () => {
    await rollback(async (db, f) => {
      const protectedId = (
        await db.query(
          `insert into private.protected_media_objects(media_asset_id,object_class) values($1,'original') returning id`,
          [f.own[0]],
        )
      ).rows[0].id;
      const readinessId = (
        await db.query(
          `insert into private.cutover_readiness_artifacts(survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at) values($1,$2,1,1,$3,now()) returning id`,
          [f.survey, f.program, "ef".repeat(32)],
        )
      ).rows[0].id;
      await as(db, f.actors.creator);
      const payload = await read(db, f.observation);
      expect(creatorSafeMediaSchema.parse(payload)).toEqual(f.expected);
      expect(payload).toHaveLength(4);
      expect(await read(db, f.observation)).toEqual(payload);
      for (const row of payload)
        expect(Object.keys(row).sort()).toEqual([
          "display_order",
          "media_asset_id",
          "media_role",
          "media_type",
          "observation_id",
        ]);
      const serialized = JSON.stringify(payload);
      for (const secret of [
        ...f.secrets,
        protectedId,
        readinessId,
        "ef".repeat(32),
        "storage_path",
        "storage_bucket",
        "owner_id",
        "auth_uid",
        "participant",
        "binding_id",
        "filename",
        "checksum",
        "EXIF",
        "gps",
        "source_media_asset_id",
        "source_legacy_owner_id",
        "client_sync_id",
        "derivative",
        "metadata_extraction",
        "raw_tags",
        "readiness",
        "protected",
        "manifest",
        "captured_at",
        "upload_status",
        "mime_type",
        "created_at",
        "updated_at",
      ])
        expect(serialized).not.toContain(secret);
    });
  });
  it.each(["other", "legacyOwner"] as Label[])(
    "%s contributor has no attribution and gets []",
    async (label) => {
      await rollback(async (db, f) => {
        await as(db, f.actors[label]);
        expect(await read(db, f.observation)).toEqual([]);
      });
    },
  );
  it.each([
    "viewer",
    "leader",
    "siteViewer",
    "siteSteward",
    "administrator",
    "outsider",
    "expired",
    "revoked",
    "scheduled",
  ] as Label[])(
    "%s with its own attribution cannot bypass effective contributor membership",
    async (label) => {
      await rollback(async (db, f) => {
        // Every negative actor has its own immutable attribution in this fixture.
        expect(
          (
            await db.query(
              "select 1 from private.media_creator_attributions where media_asset_id=$1",
              [f.mediaByActor[label]],
            )
          ).rowCount,
        ).toBe(1);
        await as(db, f.actors[label]);
        for (const id of [f.observation, randomUUID(), null])
          await rejected(db, `select ${rpc}($1)`, [id], "observation_media_unavailable");
      });
    },
  );
  it("attribution alone does not authorize, and removing effective membership revokes immediately", async () => {
    await rollback(async (db, f) => {
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(f.expected);
      await trusted(
        db,
        "delete from public.session_memberships where survey_id=$1 and participant_id=$2",
        [f.survey, f.actors.creator.participant],
      );
      await as(db, f.actors.creator);
      await rejected(db, `select ${rpc}($1)`, [f.observation], "observation_media_unavailable");
    });
  });
  it("uses immutable recorded attribution even when legacy/Auth ownership differs", async () => {
    await rollback(async (db, f) => {
      await trusted(db, "update public.media_assets set owner_id=$1 where id=any($2::uuid[])", [
        f.actors.other.id,
        f.own,
      ]);
      await trusted(db, "update public.surveys set owner_id=$1 where id=$2", [
        f.actors.other.id,
        f.survey,
      ]);
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(f.expected);
      await as(db, f.actors.other);
      expect(await read(db, f.observation)).toEqual([]);
    });
  });
  it("Session end/archive preserves already valid creator read", async () => {
    await rollback(async (db, f) => {
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(f.expected);
      await trusted(db, "update public.surveys set ended_at=now(),archived_at=now() where id=$1", [
        f.survey,
      ]);
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(f.expected);
    });
  });
  it("current Observation → Survey controls access immediately after trusted re-parent", async () => {
    await rollback(async (db, f) => {
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(f.expected);
      await trusted(db, "update public.observations set survey_id=$1 where id=$2", [
        f.second,
        f.observation,
      ]);
      await as(db, f.actors.creator);
      await rejected(db, `select ${rpc}($1)`, [f.observation], "observation_media_unavailable");
      await db.query("reset role");
      await claims(db, f.actors.creator);
      expect((await db.query(`select ${helper}($1) allowed`, [f.own[0]])).rows[0].allowed).toBe(
        false,
      );
      await trusted(
        db,
        `insert into public.session_memberships(survey_id,participant_id,role,generation,granted_by_participant_id,grant_reason) values($1,$2,'contributor',1,$2,'fixture')`,
        [f.second, f.actors.creator.participant],
      );
      await trusted(
        db,
        "delete from public.session_memberships where survey_id=$1 and participant_id=$2",
        [f.survey, f.actors.creator.participant],
      );
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(f.expected);
    });
  });
  it("archived Observation is unavailable and archived Media is omitted", async () => {
    await rollback(async (db, f) => {
      await trusted(db, "update public.media_assets set archived_at=now() where id=$1", [f.own[0]]);
      await as(db, f.actors.creator);
      expect(await read(db, f.observation)).toEqual(
        f.expected.filter((e) => e.media_asset_id !== f.own[0]),
      );
      await trusted(db, "update public.observations set archived_at=now() where id=$1", [
        f.observation,
      ]);
      await as(db, f.actors.creator);
      await rejected(db, `select ${rpc}($1)`, [f.observation], "observation_media_unavailable");
    });
  });
  it("raw v2 assets, extractions and derivatives remain closed even to the creator", async () => {
    await rollback(async (db, f) => {
      for (const actor of [f.actors.creator, f.actors.other, f.actors.viewer]) {
        await as(db, actor);
        for (const table of ["media_assets", "media_metadata_extractions", "media_derivatives"])
          expect(
            (
              await db.query(
                `select * from public.${table} where ${table === "media_assets" ? "observation_id" : "media_asset_id"}=$1`,
                [table === "media_assets" ? f.observation : f.own[0]],
              )
            ).rows,
          ).toEqual([]);
        await rejected(db, `select ${helper}($1)`, [f.own[0]]);
        await rejected(db, "select * from private.media_creator_attributions", []);
      }
      await as(db, null);
      await rejected(db, `select ${rpc}($1)`, [f.observation]);
      await rejected(db, `select ${helper}($1)`, [f.own[0]]);
    });
  });
  it("M3 RPC denies v1 while existing v1 owner raw Media remains readable", async () => {
    await rollback(async (db, f) => {
      await trusted(db, "update public.observations set survey_id=$1 where id=$2", [
        f.legacy,
        f.observation,
      ]);
      await as(db, f.actors.creator);
      await rejected(db, `select ${rpc}($1)`, [f.observation], "observation_media_unavailable");
      expect(
        (await db.query("select id from public.media_assets where id=any($1::uuid[])", [f.own]))
          .rowCount,
      ).toBe(4);
      for (const table of ["media_metadata_extractions", "media_derivatives"])
        expect(
          (await db.query(`select * from public.${table} where media_asset_id=$1`, [f.own[0]]))
            .rowCount,
        ).toBe(1);
    });
  });
});

describe("M3 catalog and unchanged boundaries", () => {
  it("has exact owner, STABLE, search_path, security mode and ACL", async () => {
    const { rows } = await admin.query(
      `select n.nspname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.provolatile,p.proconfig,
      has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
      exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') public,
      (select jsonb_agg(pg_get_userbyid(a.grantee) order by a.grantee) from aclexplode(p.proacl) a where a.privilege_type='EXECUTE') grantees
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.oid in ($1::regprocedure,$2::regprocedure)`,
      [`${rpc}(uuid)`, `${helper}(uuid)`],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.owner).toBe("postgres");
      expect(row.provolatile).toBe("s");
      expect(row.proconfig).toEqual(['search_path=""']);
      expect(row.public).toBe(false);
      expect(row.anon).toBe(false);
      expect(row.authenticated).toBe(row.nspname === "public");
      expect(row.prosecdef).toBe(row.nspname === "public");
      expect(row.grantees.sort()).toEqual(
        row.nspname === "public" ? ["authenticated", "postgres"] : ["postgres"],
      );
    }
  });
  it("before/after migration preserves all existing function definitions, outputs, table ACL/RLS, Storage policies and M1 rows", async () => {
    await rollback(async (db, f) => {
      await db.query(`drop function ${rpc}(uuid)`);
      await db.query(`drop function ${helper}(uuid)`);
      const snapshot = async () =>
        (
          await db.query(`select jsonb_build_object(
        'functions',(select jsonb_agg(jsonb_build_array(n.nspname,p.proname,pg_get_functiondef(p.oid),p.proacl) order by p.oid) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private') and p.prokind='f' and p.proname not in ('get_observation_media_creator_safe','can_read_media_creator_self_v2')),
        'tables',(select jsonb_agg(jsonb_build_array(c.oid,c.relacl,c.relrowsecurity,c.relforcerowsecurity) order by c.oid) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private','storage') and c.relkind='r'),
        'policies',(select jsonb_agg(to_jsonb(p) order by p.oid) from pg_policy p),
        'attribution',(select jsonb_agg(to_jsonb(a) order by a.media_asset_id) from private.media_creator_attributions a),
        'protected',(select count(*) from private.protected_media_objects),
        'readiness',(select count(*) from private.cutover_readiness_artifacts),
        'completions',(select count(*) from private.legacy_survey_cutover_completions)) snapshot`)
        ).rows[0].snapshot;
      const before = await snapshot();
      await claims(db, f.actors.viewer);
      const outputs = async () =>
        (
          await db.query(
            "select public.get_session_viewer_safe($1) session,public.get_observation_viewer_safe($2) observation",
            [f.survey, f.observation],
          )
        ).rows;
      const priorOutput = await outputs();
      const migration = await readFile(migrationPath, "utf8");
      expect(migration).not.toMatch(
        /\b(insert\s+into|update\s+public|delete\s+from|create\s+policy|alter\s+table)\b/i,
      );
      await db.query(migration.replace(/^begin;\s*$/m, "").replace(/^commit;\s*$/m, ""));
      expect(await snapshot()).toEqual(before);
      expect(await outputs()).toEqual(priorOutput);
      const def = (
        await db.query(
          "select pg_get_functiondef('public.upgrade_survey_authorization(uuid,uuid,text,uuid)'::regprocedure) def",
        )
      ).rows[0].def;
      // G0 closes ordinary upgrades; the current M7 implementation requires its
      // separate trusted transition gate. Neither permits an ordinary upgrade.
      expect(def).toMatch(
        /cutover_media_requires_pr6|legacy_v1_read_only|trusted_m7_operation_required/,
      );
    });
  });
});
