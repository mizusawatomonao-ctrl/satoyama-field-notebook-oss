import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb, deleteTestUsers } from "../rls/db";
import { claims } from "../fixtures/m3-media";

afterAll(closeDb);
async function fixture(db: PoolClient) {
  const owner = { id: randomUUID(), email: `g0-${randomUUID()}@test.local` };
  await db.query(
    `insert into auth.users(id,email,email_confirmed_at,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
    values($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
    [owner.id, owner.email],
  );
  const participant = (
    await db.query(
      "select participant_id from public.participant_auth_bindings where auth_subject=$1",
      [owner.id],
    )
  ).rows[0].participant_id;
  await claims(db, owner);
  const site = (
    await db.query("insert into public.sites(name) values('retained site') returning id")
  ).rows[0].id;
  const location = (
    await db.query(
      "insert into public.locations(site_id,name) values($1,'retained location') returning id",
      [site],
    )
  ).rows[0].id;
  const survey = randomUUID(),
    observation = randomUUID(),
    media = randomUUID();
  // Pre-existing records, seeded only by the disposable test administrator.
  // Restore all production guards BEFORE any assertion or user operation.
  await db.query("set local session_replication_role='replica'");
  await db.query(
    `insert into public.surveys(id,site_id,location_id,creator_participant_id) values($1,$2,$3,$4)`,
    [survey, site, location, participant],
  );
  await db.query(
    `insert into public.observations(id,survey_id,location_id,creator_participant_id,notes) values($1,$2,$3,$4,'retained scientific note')`,
    [observation, survey, location, participant],
  );
  await db.query(
    `insert into public.media_assets(id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,checksum_sha256)
    values($1,$2,$3,'image',$4,'image/jpeg',3,$5)`,
    [media, observation, randomUUID(), `${owner.id}/original.jpg`, "a".repeat(64)],
  );
  await db.query("set local session_replication_role='origin'");
  return { owner, participant, site, location, survey, observation, media };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function rollback(run: (db: PoolClient, f: Fixture) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await fixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function denied(db: PoolClient, sql: string, args: unknown[] = []) {
  await db.query("savepoint attempt");
  try {
    await expect(db.query(sql, args)).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.query("rollback to savepoint attempt");
  }
}
async function user(db: PoolClient, f: Fixture) {
  await claims(db, f.owner);
  await db.query("set local role authenticated");
}

describe("M5-G0 current schema: no ordinary v1 writer or migration exception", () => {
  it("waits for the parent scope lock and refuses the ordinary writer after release", async () => {
    const setup = await admin.connect();
    let f: Fixture;
    try {
      await setup.query("begin");
      f = await fixture(setup);
      await setup.query("commit");
    } finally {
      await setup.query("rollback");
      setup.release();
    }
    const holder = await admin.connect();
    const writer = await admin.connect();
    try {
      await holder.query("begin");
      await holder.query("select id from public.surveys where id=$1 for update", [f.survey]);
      await writer.query("begin");
      await writer.query("set local statement_timeout='10s'");
      await user(writer, f);
      const pid = (await writer.query("select pg_backend_pid() pid")).rows[0].pid;
      const pending = writer
        .query("update public.observations set notes='must not save' where id=$1", [f.observation])
        .then(
          () => null,
          (error: { code: string }) => error.code,
        );
      await expect
        .poll(
          async () =>
            (await admin.query("select cardinality(pg_blocking_pids($1)) n", [pid])).rows[0].n,
        )
        .toBeGreaterThan(0);
      await holder.query("commit");
      expect(await pending).toBe("42501");
      await writer.query("rollback");
      expect(
        (await admin.query("select notes from public.observations where id=$1", [f.observation]))
          .rows[0].notes,
      ).toBe("retained scientific note");
    } finally {
      await holder.query("rollback");
      await writer.query("rollback");
      holder.release();
      writer.release();
      await deleteTestUsers([f.owner]);
    }
  });
  it("rejects owner DML on both original and reassigned/version endpoints; preserves rows and digest", () =>
    rollback(async (db, f) => {
      const before = (
        await db.query(
          "select to_jsonb(s) s,to_jsonb(o) o,to_jsonb(m) m from public.surveys s join public.observations o on o.survey_id=s.id join public.media_assets m on m.observation_id=o.id where s.id=$1",
          [f.survey],
        )
      ).rows;
      await user(db, f);
      for (const [sql, args] of [
        ["insert into public.surveys(site_id) values($1)", [f.site]],
        ["update public.surveys set notes='changed' where id=$1", [f.survey]],
        ["update public.surveys set ended_at=now() where id=$1", [f.survey]],
        ["insert into public.observations(survey_id) values($1)", [f.survey]],
        ["update public.observations set notes='changed' where id=$1", [f.observation]],
        [
          "insert into public.media_assets(observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes) values($1,$2,'image','forbidden','image/jpeg',1)",
          [f.observation, randomUUID()],
        ],
        [
          "update public.media_assets set upload_status='uploaded',uploaded_at=now() where id=$1",
          [f.media],
        ],
        [
          "insert into public.media_metadata_extractions(media_asset_id,extractor,extractor_version) values($1,'g0','1')",
          [f.media],
        ],
        [
          "insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size) values($1,'preview',1,'path','image/webp',1,1,1)",
          [f.media],
        ],
        ["select public.correct_observation_place($1,null,'reason')", [f.observation]],
        ["select public.correct_observation_time($1,now(),'manual','reason')", [f.observation]],
        ["select public.correct_survey_place($1,$2,null,'reason')", [f.survey, f.site]],
      ] as [string, unknown[]][])
        await denied(db, sql, args);
      await db.query("select set_config('satoyama.authz_cutover','on',true)");
      await denied(db, "update public.surveys set authz_version=2 where id=$1", [f.survey]);
      for (const table of ["surveys", "observations", "media_assets"])
        await denied(db, `delete from public.${table} where id=$1`, [
          f[table === "surveys" ? "survey" : table === "observations" ? "observation" : "media"],
        ]);
      const after = (
        await db.query(
          "select to_jsonb(s) s,to_jsonb(o) o,to_jsonb(m) m from public.surveys s join public.observations o on o.survey_id=s.id join public.media_assets m on m.observation_id=o.id where s.id=$1",
          [f.survey],
        )
      ).rows;
      expect(after).toEqual(before);
    }));
  it("closes every v1-only RPC, including empty Surveys and indirect privileged calls", () =>
    rollback(async (db, f) => {
      await user(db, f);
      const request = randomUUID();
      for (const name of [
        "archive_survey_v1",
        "restore_survey_v1",
        "archive_observation_v1",
        "restore_observation_v1",
      ])
        await denied(db, `select public.${name}($1,'reason',$2)`, [
          name.includes("observation") ? f.observation : f.survey,
          request,
        ]);
      await denied(db, "select public.upgrade_survey_authorization($1,$2,$3)", [
        f.survey,
        randomUUID(),
        "reason",
      ]);
      await denied(db, "select public.correct_observation_survey_v1($1,$2,$3,'reason',$4)", [
        f.observation,
        f.survey,
        randomUUID(),
        request,
      ]);
      await denied(
        db,
        "select public.correct_survey_time_v1($1,now(),now(),'reason',$2,'receipt',false)",
        [f.survey, request],
      );
      await db.query("reset role");
      await denied(db, "select public.upgrade_survey_authorization($1,$2,'reason')", [
        f.survey,
        randomUUID(),
      ]);
      await denied(db, "update public.observations set notes='definer cannot bypass' where id=$1", [
        f.observation,
      ]);
      expect(
        (await db.query("select count(*)::int n from private.g0_site_preservation_gate")).rows[0].n,
      ).toBe(0);
    }));
  it("checks both move endpoints and both historical/current history parents under a definer", () =>
    rollback(async (db, f) => {
      const program = (
        await db.query(
          "insert into public.programs(name,created_by_participant_id) values('G0 synthetic endpoint',$1) returning id",
          [f.participant],
        )
      ).rows[0].id;
      await db.query("set local session_replication_role='replica'");
      const v2 = (
        await db.query(
          "insert into public.surveys(site_id,program_id,authz_version,creator_participant_id) values($1,$2,2,$3) returning id",
          [f.site, program, f.participant],
        )
      ).rows[0].id;
      const observation = (
        await db.query(
          "insert into public.observations(survey_id,creator_participant_id) values($1,$2) returning id",
          [v2, f.participant],
        )
      ).rows[0].id;
      await db.query("set local session_replication_role='origin'");
      await denied(db, "update public.observations set survey_id=$1 where id=$2", [
        v2,
        f.observation,
      ]);
      await denied(db, "update public.observations set survey_id=$1 where id=$2", [
        f.survey,
        observation,
      ]);
      await denied(db, "update public.media_assets set observation_id=$1 where id=$2", [
        observation,
        f.media,
      ]);
      await denied(
        db,
        "insert into public.v1_archive_state_events(entity_kind,survey_id,observation_id,new_archived_at,changed_by,reason,request_id) values('observation',$1,$2,now(),$3,'mixed parent must not bypass',$4)",
        [f.survey, observation, f.owner.id, randomUUID()],
      );
    }));
  it("protects referenced parents without blocking unrelated Site/Location changes or role revocation", () =>
    rollback(async (db, f) => {
      await user(db, f);
      await denied(db, "update public.sites set name='changed' where id=$1", [f.site]);
      await denied(db, "update public.sites set name=name where id=$1", [f.site]);
      await denied(db, "update public.locations set name='changed' where id=$1", [f.location]);
      await denied(
        db,
        "insert into private.g0_site_preservation_gate values(pg_current_xact_id(),pg_backend_pid(),$1)",
        [f.site],
      );
      const unrelated = (
        await db.query(
          "insert into public.locations(site_id,name) values($1,'new unrelated location') returning id",
          [f.site],
        )
      ).rows[0].id;
      expect(
        (
          await db.query(
            "update public.locations set name='still unrelated' where id=$1 returning id",
            [unrelated],
          )
        ).rowCount,
      ).toBe(1);
    }));
  it("also freezes Site/Location evidence referenced only by old place history", () =>
    rollback(async (db, f) => {
      const previousSite = (
        await db.query("insert into public.sites(name) values('historical site') returning id")
      ).rows[0].id;
      const previousLocation = (
        await db.query(
          "insert into public.locations(site_id,name) values($1,'historical location') returning id",
          [previousSite],
        )
      ).rows[0].id;
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "insert into public.place_change_events(owner_id,entity_type,observation_id,old_site_id,new_site_id,old_location_id,new_location_id,changed_by,reason) values($1,'observation',$2,$3,$4,$5,$6,$1,'preserved cross-place history')",
        [f.owner.id, f.observation, previousSite, f.site, previousLocation, f.location],
      );
      await db.query("set local session_replication_role='origin'");
      await user(db, f);
      await denied(db, "update public.sites set name='lost historical label' where id=$1", [
        previousSite,
      ]);
      await denied(db, "update public.locations set name='lost historical label' where id=$1", [
        previousLocation,
      ]);
      expect(
        (
          await db.query("select reason from public.place_change_events where observation_id=$1", [
            f.observation,
          ])
        ).rows[0].reason,
      ).toBe("preserved cross-place history");
    }));
  it("retains the existing complete-review Site-only upgrade, protected originals and no lingering gate", () =>
    rollback(async (db, f) => {
      const siteReview = (
        await db.query(
          "select jsonb_build_object('reviewed',true,'name','safe site','description',null,'habitat_types','[]'::jsonb,'updated_at',updated_at) review from public.sites where id=$1",
          [f.site],
        )
      ).rows[0].review;
      const locations = (
        await db.query(
          "select jsonb_agg(jsonb_build_object('id',id,'reviewed',true,'name','safe location','code',null,'location_type',location_type,'parent_location_id',parent_location_id,'updated_at',updated_at)) review from public.locations where site_id=$1",
          [f.site],
        )
      ).rows[0].review;
      await user(db, f);
      await db.query("select public.upgrade_site_authorization($1,$2,$3,'reviewed preservation')", [
        f.site,
        JSON.stringify(siteReview),
        JSON.stringify(locations),
      ]);
      await db.query("reset role");
      expect(
        (
          await db.query(
            "select legacy_name from private.site_sensitive_details where site_id=$1",
            [f.site],
          )
        ).rows[0].legacy_name,
      ).toBe("retained site");
      expect(
        (await db.query("select count(*)::int n from private.g0_site_preservation_gate")).rows[0].n,
      ).toBe(0);
      expect(
        (await db.query("select authz_version from public.surveys where id=$1", [f.survey])).rows[0]
          .authz_version,
      ).toBe(1);
    }));
});
