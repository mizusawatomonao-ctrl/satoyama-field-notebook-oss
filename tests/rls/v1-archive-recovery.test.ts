import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  asUser,
  closeDb,
  createTestUser,
  deleteTestUsers,
  queryAs,
  type TestUser,
  type UserQuery,
} from "./db";

let owner: TestUser;
let other: TestUser;
let administrator: TestUser;
let guest: TestUser;
let program: string;
let officialSite: string;
let v2Survey: string;
let v2Observation: string;
const additionalUsers: TestUser[] = [];

const operations = [
  "archive_observation_v1",
  "restore_observation_v1",
  "archive_survey_v1",
  "restore_survey_v1",
] as const;
type Operation = (typeof operations)[number];
const rpc = (
  op: Operation,
  target: string | null,
  request: string | null = randomUUID(),
  reason: string | null = "原記録と照合",
  actor: TestUser | null = owner,
) =>
  queryAs<{ id: string }>(actor, `select public.${op}($1,$2,$3) as id`, [target, reason, request]);
const ownerQ: UserQuery = (sql, params) => queryAs(owner, sql, params);
async function fixture(withObservation = true, q: UserQuery = ownerQ) {
  const site = (await q("insert into public.sites(name) values('UX-A1 fixture') returning id"))
    .rows[0].id as string;
  const survey = (await q("insert into public.surveys(site_id) values($1) returning id", [site]))
    .rows[0].id as string;
  const observation = withObservation
    ? ((
        await q(
          `insert into public.observations(survey_id,
    current_scientific_name,current_vernacular_name,count_value,count_basis,notes)
    values($1,'Test species','試験記録',3,'exact','retained scientific content') returning id`,
          [survey],
        )
      ).rows[0].id as string)
    : null;
  return { site, survey, observation: observation! };
}
async function events(target: string) {
  return (
    await admin.query(
      `select * from public.v1_archive_state_events
    where survey_id=$1 or observation_id=$1 order by changed_at,id`,
      [target],
    )
  ).rows;
}
async function archiveState(kind: "survey" | "observation", id: string) {
  return (
    await admin.query(
      `select archived_at from public.${kind === "survey" ? "surveys" : "observations"} where id=$1`,
      [id],
    )
  ).rows[0].archived_at as Date | null;
}
async function waitForLock(application: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const waiting = await admin.query(
      `select 1 from pg_stat_activity
      where application_name=$1 and wait_event_type='Lock'`,
      [application],
    );
    if (waiting.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("expected operation to wait on the scope lock");
}

async function historicalFixture(sql: string, params: unknown[]) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await db.query("set local session_replication_role='replica'");
    await db.query(sql, params);
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
}
async function retainedState(f: Awaited<ReturnType<typeof fixture>>) {
  return (
    await admin.query(
      `select
      (select to_jsonb(s) from public.surveys s where id=$1) as survey,
      (select to_jsonb(o) from public.observations o where id=$2) as observation,
      (select jsonb_agg(e order by id) from public.place_change_events e
        where survey_id=$1 or observation_id=$2) as places,
      (select jsonb_agg(e order by id) from public.observation_time_change_events e
        where observation_id=$2) as times,
      (select jsonb_agg(e order by id) from public.observation_survey_change_events e
        where observation_id=$2) as corrections,
      (select jsonb_agg(e order by id) from public.v1_archive_state_events e
        where survey_id=$1 or observation_id=$2) as archives`,
      [f.survey, f.observation],
    )
  ).rows[0];
}
async function assertNoGate() {
  expect((await admin.query("select * from private.v1_archive_transition_gate")).rows).toEqual([]);
}

beforeAll(async () => {
  [owner, other, administrator] = await Promise.all([
    createTestUser("archive-owner"),
    createTestUser("archive-other"),
    createTestUser("archive-admin"),
  ]);
  guest = { id: randomUUID(), email: `archive-guest-${randomUUID()}@rls-test.local` };
  // Anonymous provisioning is deliberately closed in production. Like the
  // identity hostile suite, create only this synthetic Auth row without its
  // bootstrap trigger, then use the real participant/binding constraints.
  const guestSetup = await admin.connect();
  try {
    await guestSetup.query("begin");
    await guestSetup.query("set local session_replication_role='replica'");
    await guestSetup.query(
      `insert into auth.users(id,email,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
      values($1,$2,true,'{}','{}','authenticated','authenticated')`,
      [guest.id, guest.email],
    );
    await guestSetup.query("set local session_replication_role='origin'");
    const participant = (
      await guestSetup.query(`insert into public.participants(origin_kind,current_kind,status)
      values('guest','guest','active') returning id`)
    ).rows[0].id;
    await guestSetup.query(
      `insert into public.participant_auth_bindings(auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch)
      values($1,$1,$2,'anonymous',1)`,
      [guest.id, participant],
    );
    await guestSetup.query("commit");
  } catch (error) {
    await guestSetup.query("rollback");
    throw error;
  } finally {
    guestSetup.release();
  }
  const participants = (
    await admin.query(
      `select auth_subject,participant_id from public.participant_auth_bindings
    where auth_subject=any($1::uuid[])`,
      [[owner.id, administrator.id]],
    )
  ).rows;
  const participant = (user: TestUser) =>
    participants.find((row) => row.auth_subject === user.id)!.participant_id;
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'test')`,
    [participant(administrator)],
  );
  program = (
    await queryAs(administrator, `select public.create_program('archive fixture','test') as id`)
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'test')`, [
    program,
    participant(owner),
  ]);
  officialSite = (
    await queryAs(owner, `select public.create_site_v2('archive official fixture') as id`)
  ).rows[0].id;
  v2Survey = (
    await queryAs(
      owner,
      `select public.create_official_survey($1,$2,null,now(),
    'Asia/Tokyo',null,null,'test',gen_random_uuid()) as id`,
      [program, officialSite],
    )
  ).rows[0].id;
  v2Observation = (
    await ownerQ("insert into public.observations(survey_id) values($1) returning id", [v2Survey])
  ).rows[0].id;
});
afterAll(async () => {
  await deleteTestUsers([owner, other, administrator, guest, ...additionalUsers]);
  await closeDb();
});

describe("UX-A1 receipts with UX-A3 restrictive archive/recovery", () => {
  it("archives/restores Observation once per request, recording server time, actor and Survey context", async () => {
    const f = await fixture();
    const request = randomUUID();
    const start = (await admin.query("select clock_timestamp() as at")).rows[0].at as Date;
    const first = await rpc(
      "archive_observation_v1",
      f.observation,
      request,
      " \t誤って登録した\n ",
    );
    expect(
      (await rpc("archive_observation_v1", f.observation, request, "誤って登録した")).rows,
    ).toEqual(first.rows);
    const archived = await archiveState("observation", f.observation);
    const end = (await admin.query("select clock_timestamp() as at")).rows[0].at as Date;
    expect(archived!.getTime()).toBeGreaterThanOrEqual(start.getTime());
    expect(archived!.getTime()).toBeLessThanOrEqual(end.getTime());
    const history = await events(f.observation);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: first.rows[0].id,
      entity_kind: "observation",
      survey_id: f.survey,
      observation_id: f.observation,
      old_archived_at: null,
      new_archived_at: archived,
      changed_at: archived,
      changed_by: owner.id,
      reason: "誤って登録した",
      request_id: request,
    });
    await expect(rpc("archive_observation_v1", f.observation)).rejects.toMatchObject({
      message: "archive_recovery_already_archived",
    });
    const restoreRequest = randomUUID();
    const restored = await rpc("restore_observation_v1", f.observation, restoreRequest);
    expect((await rpc("restore_observation_v1", f.observation, restoreRequest)).rows).toEqual(
      restored.rows,
    );
    expect(await archiveState("observation", f.observation)).toBeNull();
    expect(await events(f.observation)).toMatchObject([
      history[0],
      {
        id: restored.rows[0].id,
        old_archived_at: archived,
        new_archived_at: null,
        survey_id: f.survey,
      },
    ]);
    await expect(rpc("restore_observation_v1", f.observation)).rejects.toMatchObject({
      message: "archive_recovery_not_archived",
    });
    // Replay proves the earlier transition, even after a later restore.
    expect(
      (await rpc("archive_observation_v1", f.observation, request, "誤って登録した")).rows,
    ).toEqual(first.rows);
    expect(await archiveState("observation", f.observation)).toBeNull();
  });

  it.each([false, true])(
    "Survey archive/restore preserves ended=%s and all other fields",
    async (ended) => {
      const f = await fixture(false);
      if (ended)
        await ownerQ(
          "update public.surveys set ended_at=started_at + interval '1 hour' where id=$1",
          [f.survey],
        );
      const snapshot = async () =>
        (
          await admin.query(
            "select to_jsonb(s)-'archived_at'-'updated_at' as row from public.surveys s where id=$1",
            [f.survey],
          )
        ).rows[0].row;
      const before = await snapshot();
      const request = randomUUID();
      const receipt = await rpc("archive_survey_v1", f.survey, request);
      expect((await rpc("archive_survey_v1", f.survey, request)).rows).toEqual(receipt.rows);
      expect(await snapshot()).toEqual(before);
      const archived = await archiveState("survey", f.survey);
      expect(await events(f.survey)).toMatchObject([
        {
          entity_kind: "survey",
          observation_id: null,
          old_archived_at: null,
          new_archived_at: archived,
          changed_by: owner.id,
        },
      ]);
      await expect(rpc("archive_survey_v1", f.survey)).rejects.toMatchObject({
        message: "archive_recovery_already_archived",
      });
      const restoreRequest = randomUUID();
      const restored = await rpc("restore_survey_v1", f.survey, restoreRequest);
      expect((await rpc("restore_survey_v1", f.survey, restoreRequest)).rows).toEqual(
        restored.rows,
      );
      expect(await snapshot()).toEqual(before);
      expect(await archiveState("survey", f.survey)).toBeNull();
      expect(await events(f.survey)).toHaveLength(2);
      await expect(rpc("restore_survey_v1", f.survey)).rejects.toMatchObject({
        message: "archive_recovery_not_archived",
      });
    },
  );

  it("PD-4 rejects every active Observation without mutation/event, then allows archive after individual archive", async () => {
    const f = await fixture();
    const request = randomUUID();
    await expect(rpc("archive_survey_v1", f.survey, request)).rejects.toMatchObject({
      message: "archive_recovery_active_observations",
      code: "23514",
    });
    expect(await archiveState("survey", f.survey)).toBeNull();
    expect(await events(f.survey)).toEqual([]);
    await rpc("archive_observation_v1", f.observation);
    await rpc("archive_survey_v1", f.survey, request);
    await expect(rpc("restore_observation_v1", f.observation)).rejects.toMatchObject({
      message: "archive_recovery_lifecycle_conflict",
    });
    expect(await events(f.observation)).toHaveLength(1);
    await rpc("restore_survey_v1", f.survey);
    await rpc("restore_observation_v1", f.observation);
  });

  it("PD-4 allows archive after the active Observation was explicitly moved", async () => {
    const f = await fixture();
    const target = (
      await ownerQ("insert into public.surveys(site_id) values($1) returning id", [f.site])
    ).rows[0].id;
    await ownerQ("select public.correct_observation_survey_v1($1,$2,$3,'正しい調査へ',$4)", [
      f.observation,
      f.survey,
      target,
      randomUUID(),
    ]);
    await rpc("archive_survey_v1", f.survey);
    await rpc("archive_observation_v1", f.observation);
    expect((await events(f.observation))[0].survey_id).toBe(target);
  });

  it.each(operations)(
    "%s denies foreign/missing IDs, global admin, anon, Guest and v2",
    async (op) => {
      const f = await fixture();
      const id = op.includes("observation") ? f.observation : f.survey;
      for (const actor of [other, administrator, null]) {
        for (const target of [id, randomUUID()]) {
          await expect(rpc(op, target, randomUUID(), "test", actor)).rejects.toMatchObject({
            code: "42501",
          });
        }
      }
      const foreign = await rpc(op, id, randomUUID(), "test", other).catch(
        (error: Error) => error.message,
      );
      const missing = await rpc(op, randomUUID(), randomUUID(), "test", other).catch(
        (error: Error) => error.message,
      );
      expect(foreign).toBe(missing);
      await expect(
        queryAs(guest, `select public.${op}($1,'test',$2)`, [id, randomUUID()], {
          is_anonymous: true,
        }),
      ).rejects.toMatchObject({ message: "archive_recovery_unavailable" });
      await expect(
        rpc(op, op.includes("observation") ? v2Observation : v2Survey),
      ).rejects.toMatchObject({ message: "archive_recovery_v1_required" });
    },
  );

  it.each(operations)(
    "%s validates canonical human reason and explicit UUID inputs",
    async (op) => {
      const f = await fixture();
      const id = op.includes("observation") ? f.observation : f.survey;
      for (const reason of [null, "", " \t\n ", "x".repeat(2001)])
        await expect(rpc(op, id, randomUUID(), reason)).rejects.toMatchObject({
          message: "archive_recovery_reason_required",
          code: "22023",
        });
      await expect(rpc(op, id, null)).rejects.toMatchObject({
        message: "archive_recovery_invalid_request",
      });
      await expect(rpc(op, null)).rejects.toMatchObject({
        message: "archive_recovery_invalid_request",
      });
      await expect(
        queryAs(owner, `select public.${op}($1,'test','not-a-uuid')`, [id]),
      ).rejects.toMatchObject({ code: "22P02" });
      expect(await events(f.survey)).toEqual([]);
    },
  );

  it.each(["survey", "observation"] as const)(
    "%s receipt rejects changed reason/action/target/entity and cross-actor replay",
    async (kind) => {
      const f = await fixture(false);
      const a = await fixture();
      const b = await fixture();
      const target = kind === "survey" ? f.survey : a.observation;
      const archive: Operation = kind === "survey" ? "archive_survey_v1" : "archive_observation_v1";
      const restore: Operation = kind === "survey" ? "restore_survey_v1" : "restore_observation_v1";
      const request = randomUUID();
      await rpc(archive, target, request);
      for (const run of [
        () => rpc(archive, target, request, "different reason"),
        () => rpc(restore, target, request),
        () => rpc(archive, kind === "survey" ? b.survey : b.observation, request),
        () =>
          rpc(
            kind === "survey" ? "archive_observation_v1" : "archive_survey_v1",
            kind === "survey" ? b.observation : f.survey,
            request,
          ),
      ]) {
        await expect(run()).rejects.toMatchObject({
          message: "archive_recovery_request_conflict",
          code: "23505",
        });
      }
      await expect(rpc(archive, target, request, "原記録と照合", other)).rejects.toMatchObject({
        message: "archive_recovery_unavailable",
      });
      expect(await events(target)).toHaveLength(1);
    },
  );

  it("preserves complete scientific rows, media, derivatives, extractions and nonempty correction histories", async () => {
    const f = await fixture();
    await ownerQ("update public.observations set notes='active v1 edit' where id=$1", [
      f.observation,
    ]);
    const location = (
      await ownerQ(
        "insert into public.locations(site_id,name) values($1,'retained place') returning id",
        [f.site],
      )
    ).rows[0].id;
    await ownerQ("select public.correct_survey_place($1,$2,$3,'survey place correction')", [
      f.survey,
      f.site,
      location,
    ]);
    await ownerQ("select public.correct_observation_place($1,$2,'observation place correction')", [
      f.observation,
      location,
    ]);
    await ownerQ(
      "select public.correct_observation_time($1,'2026-08-27T02:00:00Z','manual','time correction')",
      [f.observation],
    );
    const target = (
      await ownerQ("insert into public.surveys(site_id) values($1) returning id", [f.site])
    ).rows[0].id;
    await ownerQ("select public.correct_observation_survey_v1($1,$2,$3,'survey correction',$4)", [
      f.observation,
      f.survey,
      target,
      randomUUID(),
    ]);
    const media = (
      await ownerQ(
        `insert into public.media_assets(observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,captured_at,captured_at_source)
      values($1,$2,'image',$3,'image/jpeg',123,'2026-08-27T01:00:00Z','exif') returning id`,
        [f.observation, randomUUID(), `${owner.id}/archive/original.jpg`],
      )
    ).rows[0].id;
    await ownerQ(
      `insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
      values($1,'preview',1,$2,'image/webp',480,360,100)`,
      [media, `${owner.id}/archive/preview.webp`],
    );
    await ownerQ(
      `insert into public.media_metadata_extractions(media_asset_id,extractor,extractor_version,datetime_original_raw,raw_tags)
      values($1,'test','1','2026:08:27 10:00:00','{"DateTimeOriginal":"preserved"}')`,
      [media],
    );
    const snapshot = async () =>
      (
        await admin.query(
          `select
      (select to_jsonb(o)-'archived_at'-'updated_at' from public.observations o where id=$1) as observation,
      (select jsonb_agg(to_jsonb(s)-'archived_at'-'updated_at' order by id) from public.surveys s where id=any($2::uuid[])) as surveys,
      (select jsonb_agg(ma order by id) from public.media_assets ma where observation_id=$1) as media,
      (select jsonb_agg(d order by kind,profile_version) from public.media_derivatives d where media_asset_id=$3) as derivatives,
      (select jsonb_agg(e order by id) from public.media_metadata_extractions e where media_asset_id=$3) as extractions,
      (select jsonb_agg(p order by id) from public.place_change_events p where observation_id=$1 or survey_id=any($2::uuid[])) as places,
      (select jsonb_agg(t order by id) from public.observation_time_change_events t where observation_id=$1) as times,
      (select jsonb_agg(c order by id) from public.observation_survey_change_events c where observation_id=$1) as corrections`,
          [f.observation, [f.survey, target], media],
        )
      ).rows[0];
    const before = await snapshot();
    for (const value of Object.values(before)) expect(value).not.toBeNull();
    await rpc("archive_observation_v1", f.observation);
    await rpc("archive_survey_v1", target);
    expect(await snapshot()).toEqual(before);
    await rpc("restore_survey_v1", target);
    await rpc("restore_observation_v1", f.observation);
    expect(await snapshot()).toEqual(before);
  });

  it("restores explicitly constructed historical archives without fabricating archive reasons/history", async () => {
    const f = await fixture();
    // Impossible after UX-A3: model historical state only, with fixture triggers
    // disabled in this tightly scoped transaction, never as a runtime bypass.
    await historicalFixture("update public.observations set archived_at=now() where id=$1", [
      f.observation,
    ]);
    await historicalFixture("update public.surveys set archived_at=now() where id=$1", [f.survey]);
    expect(await events(f.survey)).toEqual([]);
    await rpc("restore_survey_v1", f.survey);
    await rpc("restore_observation_v1", f.observation);
    expect(await events(f.observation)).toMatchObject([{ new_archived_at: null }]);
  });

  it("retains Site lifecycle protection for open Survey restore and permits ended history", async () => {
    for (const ended of [false, true]) {
      const f = await fixture(false);
      if (ended)
        await ownerQ("update public.surveys set ended_at=started_at where id=$1", [f.survey]);
      await rpc("archive_survey_v1", f.survey);
      await ownerQ("update public.sites set archived_at=now() where id=$1", [f.site]);
      if (ended) await rpc("restore_survey_v1", f.survey);
      else {
        await expect(rpc("restore_survey_v1", f.survey)).rejects.toMatchObject({
          message: "archive_recovery_lifecycle_conflict",
        });
        expect(await events(f.survey)).toHaveLength(1);
      }
    }
  });

  it("rejects Observation restore on an archived Site without changing the retained record", async () => {
    const f = await fixture();
    await ownerQ("update public.surveys set ended_at=started_at where id=$1", [f.survey]);
    await rpc("archive_observation_v1", f.observation);
    await rpc("archive_survey_v1", f.survey);
    await ownerQ("update public.sites set archived_at=now() where id=$1", [f.site]);
    await rpc("restore_survey_v1", f.survey);
    await expect(rpc("restore_observation_v1", f.observation)).rejects.toMatchObject({
      message: "archive_recovery_lifecycle_conflict",
    });
    expect(await events(f.observation)).toHaveLength(1);
  });

  it("denies direct history INSERT/UPDATE/DELETE, private helpers and scientific DELETE", async () => {
    const f = await fixture();
    await rpc("archive_observation_v1", f.observation);
    for (const actor of [owner, other, administrator, null]) {
      for (const sql of [
        "insert into public.v1_archive_state_events(entity_kind,survey_id,observation_id,new_archived_at,changed_by,reason,request_id) values('observation',$1,$2,now(),$3,'spoof',gen_random_uuid())",
        "update public.v1_archive_state_events set reason='spoof' where survey_id=$1 and observation_id=$2 and changed_by=$3",
        "delete from public.v1_archive_state_events where survey_id=$1 and observation_id=$2 and changed_by=$3",
      ])
        await expect(
          queryAs(actor, sql, [f.survey, f.observation, owner.id]),
        ).rejects.toMatchObject({ code: "42501" });
    }
    await expect(
      admin.query(
        "update public.v1_archive_state_events set reason='spoof' where observation_id=$1",
        [f.observation],
      ),
    ).rejects.toMatchObject({ message: "archive_recovery_history_append_only" });
    await expect(
      admin.query("delete from public.v1_archive_state_events where observation_id=$1", [
        f.observation,
      ]),
    ).rejects.toMatchObject({ message: "archive_recovery_history_append_only" });
    await expect(
      ownerQ("select private.change_v1_archive_state('observation',$1,true,'spoof',$2)", [
        f.observation,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    for (const table of ["surveys", "observations", "media_assets"])
      await expect(
        ownerQ(`delete from public.${table} where id=$1`, [f.survey]),
      ).rejects.toMatchObject({ code: "42501" });
  });

  it("history is current-v1-owner-only and disappears from raw v2 reads after cutover", async () => {
    const survey = (
      await ownerQ("insert into public.surveys(site_id) values($1) returning id", [officialSite])
    ).rows[0].id;
    const observation = (
      await ownerQ("insert into public.observations(survey_id) values($1) returning id", [survey])
    ).rows[0].id;
    const request = randomUUID();
    await rpc("archive_observation_v1", observation, request);
    await rpc("archive_survey_v1", survey);
    await rpc("restore_survey_v1", survey);
    await rpc("restore_observation_v1", observation);
    const sql = "select * from public.v1_archive_state_events where survey_id=$1";
    expect((await ownerQ(sql, [survey])).rowCount).toBe(4);
    for (const actor of [other, administrator])
      expect((await queryAs(actor, sql, [survey])).rows).toEqual([]);
    await ownerQ("select public.upgrade_survey_authorization($1,$2,'cutover fixture')", [
      survey,
      program,
    ]);
    const otherParticipant = (
      await admin.query(
        "select participant_id from public.participant_auth_bindings where auth_subject=$1",
        [other.id],
      )
    ).rows[0].participant_id;
    await ownerQ("select public.grant_session_membership($1,$2,'viewer',null,null,'test')", [
      survey,
      otherParticipant,
    ]);
    const adminParticipant = (
      await admin.query(
        "select participant_id from public.participant_auth_bindings where auth_subject=$1",
        [administrator.id],
      )
    ).rows[0].participant_id;
    await ownerQ("select public.grant_session_membership($1,$2,'contributor',null,null,'test')", [
      survey,
      adminParticipant,
    ]);
    for (const actor of [owner, other, administrator])
      expect((await queryAs(actor, sql, [survey])).rows).toEqual([]);
    await expect(rpc("archive_observation_v1", observation, request)).rejects.toMatchObject({
      message: "archive_recovery_v1_required",
    });
    expect(await events(observation)).toHaveLength(2);
  });

  it.each(["survey", "observation"] as const)(
    "serializes identical and competing %s archive requests",
    async (kind) => {
      const f = await fixture(kind === "observation");
      const id = kind === "survey" ? f.survey : f.observation;
      const op: Operation = kind === "survey" ? "archive_survey_v1" : "archive_observation_v1";
      const request = randomUUID();
      const [one, two] = await Promise.all([rpc(op, id, request), rpc(op, id, request)]);
      expect(one.rows).toEqual(two.rows);
      expect(await events(id)).toHaveLength(1);
      await rpc(kind === "survey" ? "restore_survey_v1" : "restore_observation_v1", id);
      const results = await Promise.allSettled([rpc(op, id), rpc(op, id)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find((r) => r.status === "rejected")).toMatchObject({
        reason: { message: "archive_recovery_already_archived" },
      });
      expect(await events(id)).toHaveLength(3);
    },
  );

  it("Survey archive rechecks an Observation insertion that committed while it waited", async () => {
    const f = await fixture(false);
    let release!: () => void;
    let inserted!: () => void;
    const ready = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writer = asUser(owner, async (q) => {
      await q("insert into public.observations(survey_id) values($1)", [f.survey]);
      inserted();
      await hold;
    });
    await ready;
    const application = `ux-a1-${randomUUID()}`;
    const archive = asUser(owner, async (q) => {
      await q("select set_config('application_name',$1,true)", [application]);
      return q("select public.archive_survey_v1($1,'test',$2)", [f.survey, randomUUID()]);
    });
    const denied = expect(archive).rejects.toMatchObject({
      message: "archive_recovery_active_observations",
    });
    try {
      await waitForLock(application);
    } finally {
      release();
    }
    await writer;
    await denied;
    expect(await archiveState("survey", f.survey)).toBeNull();
    expect(await events(f.survey)).toEqual([]);
  });

  it("does not deadlock with a legacy child-first UPDATE and returns a bounded lifecycle conflict", async () => {
    const f = await fixture();
    const blocker = await admin.connect();
    await blocker.query("begin");
    await blocker.query("select 1 from public.observations where id=$1 for update", [
      f.observation,
    ]);
    try {
      await expect(rpc("archive_observation_v1", f.observation)).rejects.toMatchObject({
        message: "archive_recovery_lifecycle_conflict",
        code: "23514",
      });
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
    expect(await archiveState("observation", f.observation)).toBeNull();
    expect(await events(f.observation)).toEqual([]);
  });

  it("re-authorizes when binding revocation wins the canonical identity lock", async () => {
    const target = await createTestUser("archive-binding-race");
    additionalUsers.push(target);
    const q: UserQuery = (sql, params) => queryAs(target, sql, params);
    const f = await fixture(false, q);
    const revoker = await admin.connect();
    const application = `ux-a1-${randomUUID()}`;
    let pending: Promise<unknown> | undefined;
    try {
      await revoker.query("begin");
      await revoker.query(
        `update public.participant_auth_bindings
        set revoked_at=clock_timestamp(),revoke_reason='archive binding race'
        where auth_subject=$1 and revoked_at is null`,
        [target.id],
      );
      pending = asUser(target, async (query) => {
        await query("select set_config('application_name',$1,true)", [application]);
        return query("select public.archive_survey_v1($1,'test',$2)", [f.survey, randomUUID()]);
      }).then(
        () => "allowed",
        (error: Error) => error.message,
      );
      await waitForLock(application);
      await revoker.query("commit");
      expect(await pending).toBe("archive_recovery_unavailable");
    } finally {
      await revoker.query("rollback");
      revoker.release();
      await pending;
    }
    expect(await archiveState("survey", f.survey)).toBeNull();
    expect(await events(f.survey)).toEqual([]);
  });

  it("uses fresh server archive time after the Survey lock wait", async () => {
    const f = await fixture(false);
    const blocker = await admin.connect();
    const application = `ux-a1-${randomUUID()}`;
    let pending: Promise<unknown> | undefined;
    let beforeRelease: Date;
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from public.surveys where id=$1 for update", [f.survey]);
      pending = asUser(owner, async (q) => {
        await q("select set_config('application_name',$1,true)", [application]);
        return q("select public.archive_survey_v1($1,'test',$2)", [f.survey, randomUUID()]);
      });
      await waitForLock(application);
      beforeRelease = (await blocker.query("select clock_timestamp() as at")).rows[0].at;
      await blocker.query("commit");
      await pending;
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
    expect((await archiveState("survey", f.survey))!.getTime()).toBeGreaterThanOrEqual(
      beforeRelease!.getTime(),
    );
  });
});

describe("UX-A3 structural v1 archive/read-only cutover", () => {
  it.each(["survey", "observation"] as const)(
    "consumes %s authority before another bare transition in the same transaction",
    async (kind) => {
      const f = await fixture(kind === "observation");
      const id = kind === "survey" ? f.survey : f.observation;
      const table = kind === "survey" ? "surveys" : "observations";
      await asUser(owner, async (q) => {
        await q(`select public.archive_${kind}_v1($1,'test archive',$2)`, [id, randomUUID()]);
        await q(`select public.restore_${kind}_v1($1,'test restore',$2)`, [id, randomUUID()]);
        await q("savepoint bare_transition");
        await expect(
          q(`update public.${table} set archived_at=now() where id=$1`, [id]),
        ).rejects.toMatchObject({ message: "archive_recovery_rpc_required" });
        await q("rollback to savepoint bare_transition");
      });
      expect(await archiveState(kind, id)).toBeNull();
      expect(await events(id)).toHaveLength(2);
      await assertNoGate();
    },
  );

  it.each(["survey", "observation"] as const)(
    "rejects bare %s archive, restore, timestamp replacement and archived INSERT",
    async (kind) => {
      const f = await fixture(kind === "observation");
      const table = kind === "survey" ? "surveys" : "observations";
      const id = kind === "survey" ? f.survey : f.observation;
      const update = `update public.${table} set archived_at=clock_timestamp() where id=$1`;
      await expect(ownerQ(update, [id])).rejects.toMatchObject({
        code: "42501",
        message: "archive_recovery_rpc_required",
      });
      await expect(
        ownerQ(
          `insert into public.${table}(${kind === "survey" ? "site_id" : "survey_id"},archived_at)
          values($1,clock_timestamp())`,
          [kind === "survey" ? f.site : f.survey],
        ),
      ).rejects.toMatchObject({ message: "archive_recovery_rpc_required" });
      await expect(
        asUser(owner, async (q) => {
          await q("select set_config('satoyama.archive_restore','on',true)");
          return q(update, [id]);
        }),
      ).rejects.toMatchObject({ message: "archive_recovery_rpc_required" });
      // Valid actor claims: neither postgres nor service_role bypasses the invariant.
      for (const role of ["postgres", "service_role"]) {
        const db = await admin.connect();
        try {
          await db.query("begin");
          if (role === "service_role") await db.query("set local role service_role");
          await db.query("select set_config('request.jwt.claims',$1,true)", [
            JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
          ]);
          await expect(db.query(update, [id])).rejects.toMatchObject({
            message: "archive_recovery_rpc_required",
          });
        } finally {
          await db.query("rollback");
          db.release();
        }
      }
      await rpc(kind === "survey" ? "archive_survey_v1" : "archive_observation_v1", id);
      const before = await retainedState(f);
      for (const value of ["null", "archived_at + interval '1 second'"]) {
        await expect(
          ownerQ(`update public.${table} set archived_at=${value} where id=$1`, [id]),
        ).rejects.toMatchObject({ message: "archive_recovery_rpc_required" });
      }
      expect(await retainedState(f)).toEqual(before);
      await assertNoGate();
    },
  );

  it("rejects archived Survey domain/lifecycle/place and stale writes without history", async () => {
    const f = await fixture(false);
    const location = (
      await ownerQ(
        "insert into public.locations(site_id,name) values($1,'closed survey place') returning id",
        [f.site],
      )
    ).rows[0].id;
    await rpc("archive_survey_v1", f.survey);
    const before = await retainedState(f);
    for (const sql of [
      "update public.surveys set notes='stale edit' where id=$1",
      "update public.surveys set ended_at=started_at where id=$1",
      "update public.surveys set weather='sunny',air_temperature_c=20 where id=$1",
      "update public.surveys set notes=notes where id=$1",
    ]) {
      await expect(ownerQ(sql, [f.survey])).rejects.toMatchObject({
        message: "archived_v1_survey_read_only",
      });
    }
    await expect(
      ownerQ("select public.correct_survey_place($1,$2,$3,'stale place')", [
        f.survey,
        f.site,
        location,
      ]),
    ).rejects.toMatchObject({ message: "archived_v1_survey_read_only" });
    expect(await retainedState(f)).toEqual(before);
  });

  it("rejects archived Observation scientific/place/time/reassignment writes without history", async () => {
    const f = await fixture();
    const location = (
      await ownerQ(
        "insert into public.locations(site_id,name) values($1,'closed observation place') returning id",
        [f.site],
      )
    ).rows[0].id;
    const target = (
      await ownerQ("insert into public.surveys(site_id) values($1) returning id", [f.site])
    ).rows[0].id;
    await rpc("archive_observation_v1", f.observation);
    const before = await retainedState(f);
    for (const sql of [
      "update public.observations set current_scientific_name='changed',count_value=9 where id=$1",
      "update public.observations set notes='stale edit' where id=$1",
      "update public.observations set notes=notes where id=$1",
    ])
      await expect(ownerQ(sql, [f.observation])).rejects.toMatchObject({
        message: "archived_v1_observation_read_only",
      });
    await expect(
      ownerQ("select public.correct_observation_place($1,$2,'stale place')", [
        f.observation,
        location,
      ]),
    ).rejects.toMatchObject({ message: "archived_v1_observation_read_only" });
    await expect(
      ownerQ(
        "select public.correct_observation_time($1,'2026-08-27T04:00Z','manual','stale time')",
        [f.observation],
      ),
    ).rejects.toMatchObject({ message: "archived_v1_observation_read_only" });
    await expect(
      ownerQ("select public.correct_observation_survey_v1($1,$2,$3,'stale Survey',$4)", [
        f.observation,
        f.survey,
        target,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await retainedState(f)).toEqual(before);
  });

  it("closes all active-child writes under a historical archived v1 Survey", async () => {
    const f = await fixture();
    const location = (
      await ownerQ(
        "insert into public.locations(site_id,name) values($1,'historical place') returning id",
        [f.site],
      )
    ).rows[0].id;
    const target = (
      await ownerQ("insert into public.surveys(site_id) values($1) returning id", [f.site])
    ).rows[0].id;
    await historicalFixture("update public.surveys set archived_at=clock_timestamp() where id=$1", [
      f.survey,
    ]);
    expect(await archiveState("observation", f.observation)).toBeNull();
    const before = await retainedState(f);
    for (const run of [
      () => ownerQ("insert into public.observations(survey_id) values($1)", [f.survey]),
      () =>
        ownerQ("update public.observations set notes='stale edit' where id=$1", [f.observation]),
      () =>
        ownerQ("select public.correct_observation_place($1,$2,'stale place')", [
          f.observation,
          location,
        ]),
      () =>
        ownerQ(
          "select public.correct_observation_time($1,'2026-08-27T04:00Z','manual','stale time')",
          [f.observation],
        ),
    ])
      await expect(run()).rejects.toMatchObject({
        code: "23514",
        message: "archived_v1_parent_survey_read_only",
      });
    await expect(
      ownerQ("select public.correct_observation_survey_v1($1,$2,$3,'stale Survey',$4)", [
        f.observation,
        f.survey,
        target,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(rpc("archive_observation_v1", f.observation)).rejects.toMatchObject({
      message: "archive_recovery_lifecycle_conflict",
    });
    expect(await retainedState(f)).toEqual(before);
    await assertNoGate();
  });

  it.each(
    operations.flatMap((op) => (["notes", "updated_at"] as const).map((field) => ({ op, field }))),
  )("$op rejects another BEFORE trigger changing $field", async ({ op, field }) => {
    const kind = op.includes("observation") ? "observation" : "survey";
    const f = await fixture(kind === "observation");
    const table = kind === "survey" ? "surveys" : "observations";
    const id = kind === "survey" ? f.survey : f.observation;
    if (op.startsWith("restore"))
      await rpc(kind === "survey" ? "archive_survey_v1" : "archive_observation_v1", id);
    const before = await retainedState(f);
    const db = await admin.connect();
    try {
      await db.query("begin");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
      ]);
      // Transactional test instrumentation: rollback removes both objects.
      await db.query(`create function pg_temp.ux_a3_mutate() returns trigger
        language plpgsql as $$ begin new.${field} := ${
          field === "notes" ? "'unexpected BEFORE mutation'" : "'2000-01-01T00:00Z'::timestamptz"
        }; return new; end $$`);
      await db.query(`create trigger ${table}_zy_test_mutator before update on public.${table}
        for each row execute function pg_temp.ux_a3_mutate()`);
      await expect(
        db.query(`select public.${op}($1,'test',$2)`, [id, randomUUID()]),
      ).rejects.toMatchObject({ message: "archive_recovery_transition_fields_immutable" });
    } finally {
      await db.query("rollback");
      db.release();
    }
    expect(await retainedState(f)).toEqual(before);
    await assertNoGate();
  });

  it.each(["target", "actor", "entity", "timestamp", "transaction", "action"] as const)(
    "rejects an exact-operation gate mismatched by %s",
    async (mismatch) => {
      const f = await fixture();
      const db = await admin.connect();
      const at = "2026-10-07T00:00:00Z";
      try {
        await db.query("begin");
        await db.query("select set_config('request.jwt.claims',$1,true)", [
          JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
        ]);
        await db.query(
          `insert into private.v1_archive_transition_gate
          (transaction_id,entity_kind,target_id,actor_id,old_archived_at,new_archived_at,request_id,archive)
          values(case when $1 then '1'::xid8 else pg_current_xact_id() end,$2,$3,$4,$5,$6,$7,$8)`,
          [
            mismatch === "transaction",
            mismatch === "entity" ? "survey" : "observation",
            mismatch === "target" ? randomUUID() : f.observation,
            mismatch === "actor" ? other.id : owner.id,
            mismatch === "action" ? at : null,
            mismatch === "action" ? null : mismatch === "timestamp" ? "2026-10-07T00:00:01Z" : at,
            randomUUID(),
            mismatch !== "action",
          ],
        );
        await expect(
          db.query("update public.observations set archived_at=$2 where id=$1", [
            f.observation,
            at,
          ]),
        ).rejects.toMatchObject({ message: "archive_recovery_rpc_required" });
      } finally {
        await db.query("rollback");
        db.release();
      }
      expect(await archiveState("observation", f.observation)).toBeNull();
      expect(await events(f.observation)).toEqual([]);
      await assertNoGate();
    },
  );

  it("keeps gates and guard functions private and guards last among BEFORE mutators", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      const grants = (
        await admin.query(
          `select
        has_table_privilege($1,'private.v1_archive_transition_gate','SELECT') as read,
        has_table_privilege($1,'private.v1_archive_transition_gate','INSERT') as insert,
        has_table_privilege($1,'private.v1_archive_transition_gate','UPDATE') as update,
        has_table_privilege($1,'private.v1_archive_transition_gate','DELETE') as delete,
        has_function_privilege($1,'private.guard_v1_survey_archive_mutation()','EXECUTE') as survey,
        has_function_privilege($1,'private.guard_v1_observation_archive_mutation()','EXECUTE') as observation
        `,
          [role],
        )
      ).rows[0];
      expect(Object.values(grants)).toEqual(Array(6).fill(false));
    }
    await expect(ownerQ("select * from private.v1_archive_transition_gate")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      ownerQ(`insert into private.v1_archive_transition_gate
      (entity_kind,target_id,actor_id,new_archived_at,request_id,archive)
      values('survey',gen_random_uuid(),auth.uid(),now(),gen_random_uuid(),true)`),
    ).rejects.toMatchObject({ code: "42501" });
    expect(
      (
        await admin.query(`select c.relrowsecurity,
      (select count(*)::int from pg_policy where polrelid=c.oid) as policies
      from pg_class c where c.oid='private.v1_archive_transition_gate'::regclass`)
      ).rows[0],
    ).toEqual({ relrowsecurity: true, policies: 0 });
    for (const table of ["surveys", "observations"]) {
      const names = (
        await admin.query(
          `select tgname from pg_trigger
        where tgrelid=$1::regclass and not tgisinternal and (tgtype & 2)=2 order by tgname`,
          ["public." + table],
        )
      ).rows.map((row) => row.tgname);
      expect(names.at(-1)).toBe(
        table === "surveys" ? "surveys_zzz_guard_v1_time" : "observations_zz_guard_v1_archive",
      );
      if (table === "surveys") expect(names.at(-2)).toBe("surveys_zz_guard_v1_archive");
    }
    await assertNoGate();
  });

  it.each(["survey", "observation", "child insert", "historical child update"] as const)(
    "rejects a stale %s writer after waiting for archive commit",
    async (kind) => {
      const childUpdate = kind === "historical child update";
      const observation = kind === "observation";
      const f = await fixture(childUpdate || observation);
      const blocker = await admin.connect();
      const application = "ux-a3-" + randomUUID();
      let pending: Promise<unknown> | undefined;
      const before = await retainedState(f);
      try {
        await blocker.query("begin");
        await blocker.query("select set_config('request.jwt.claims',$1,true)", [
          JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
        ]);
        if (childUpdate) {
          // Historical inconsistent state only; retain the normal writer triggers.
          await blocker.query("set local session_replication_role='replica'");
          await blocker.query(
            "update public.surveys set archived_at=clock_timestamp() where id=$1",
            [f.survey],
          );
          await blocker.query("set local session_replication_role='origin'");
        } else
          await blocker.query(
            `select public.${observation ? "archive_observation_v1" : "archive_survey_v1"}($1,'test',$2)`,
            [observation ? f.observation : f.survey, randomUUID()],
          );
        pending = asUser(owner, async (q) => {
          await q("select set_config('application_name',$1,true)", [application]);
          return kind === "child insert"
            ? q("insert into public.observations(survey_id) values($1)", [f.survey])
            : q(
                `update public.${observation || childUpdate ? "observations" : "surveys"}
                set notes='stale dispatched write' where id=$1`,
                [observation || childUpdate ? f.observation : f.survey],
              );
        }).then(
          () => "allowed",
          (error: Error) => error.message,
        );
        await waitForLock(application);
        await blocker.query("commit");
        expect(await pending).toBe(
          observation
            ? "archived_v1_observation_read_only"
            : kind === "survey"
              ? "archived_v1_survey_read_only"
              : "archived_v1_parent_survey_read_only",
        );
      } finally {
        await blocker.query("rollback");
        blocker.release();
        await pending;
      }
      const after = await retainedState(f);
      expect(after.observation?.notes).toBe(before.observation?.notes);
      expect(after.survey.notes).toBe(before.survey.notes);
      expect(after.places).toEqual(before.places);
      expect(after.times).toEqual(before.times);
      expect(after.corrections).toEqual(before.corrections);
      await assertNoGate();
    },
  );
});
