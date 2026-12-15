import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  asUser,
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

let owner: TestUser;
let outsider: TestUser;
let administrator: TestUser;
let source: string;
let target: string;
let crossSite: string;
let otherOwnerSurvey: string;
let location: string;
let crossLocation: string;
let observation: string;
let media: string;
let derivativePath: string;
let v2Survey: string;
let v2Observation: string;
let programId: string;
let officialSiteId: string;
let outsiderParticipantId: string;
let administratorParticipantId: string;

const rpc = (
  user: TestUser,
  observationId: string,
  oldSurveyId: string,
  newSurveyId: string,
  requestId: string,
  reason = "Field notes identify the correct survey",
) =>
  queryAs<{ id: string }>(
    user,
    `select public.correct_observation_survey_v1($1,$2,$3,$4,$5) as id`,
    [observationId, oldSurveyId, newSurveyId, reason, requestId],
  );

beforeAll(async () => {
  [owner, outsider, administrator] = await Promise.all([
    createTestUser("survey-correction-owner"),
    createTestUser("survey-correction-outsider"),
    createTestUser("survey-correction-administrator"),
  ]);
  const site = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.sites(name) values('source site') returning id`,
    )
  ).rows[0].id;
  const anotherSite = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.sites(name) values('another site') returning id`,
    )
  ).rows[0].id;
  location = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.locations(site_id, name) values($1,'source location') returning id`,
      [site],
    )
  ).rows[0].id;
  crossLocation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.locations(site_id, name) values($1,'destination location') returning id`,
      [anotherSite],
    )
  ).rows[0].id;
  const createSurvey = async (user: TestUser, siteId: string) =>
    (
      await queryAs<{ id: string }>(
        user,
        `insert into public.surveys(site_id) values($1) returning id`,
        [siteId],
      )
    ).rows[0].id;
  source = await createSurvey(owner, site);
  target = await createSurvey(owner, site);
  await queryAs(
    owner,
    `update public.surveys
     set started_at='2026-09-01T00:00:00Z'
     where id=$1`,
    [target],
  );
  await queryAs(
    owner,
    `update public.surveys
     set ended_at='2026-09-01T02:00:00Z'
     where id=$1`,
    [target],
  );
  crossSite = await createSurvey(owner, anotherSite);
  const outsiderSite = (
    await queryAs<{ id: string }>(
      outsider,
      `insert into public.sites(name) values('outsider site') returning id`,
    )
  ).rows[0].id;
  otherOwnerSurvey = await createSurvey(outsider, outsiderSite);
  observation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.observations(survey_id, location_id, observed_at)
       values($1,$2,'2026-09-01T00:00:00Z') returning id`,
      [source, location],
    )
  ).rows[0].id;
  media = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.media_assets
        (observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes)
       values($1,$2,'image',$3,'image/jpeg',100) returning id`,
      [observation, randomUUID(), `${owner.id}/observations/${observation}/original.jpg`],
    )
  ).rows[0].id;
  derivativePath = `${owner.id}/observations/${observation}/derived/${media}/v1/preview.webp`;
  await queryAs(
    owner,
    `insert into public.media_derivatives
      (media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
     values($1,'preview',1,$2,'image/webp',480,360,100)`,
    [media, derivativePath],
  );

  administratorParticipantId = (
    await admin.query<{ id: string }>(
      `select participant_id as id from public.participant_auth_bindings where auth_subject=$1`,
      [administrator.id],
    )
  ).rows[0].id;
  outsiderParticipantId = (
    await admin.query<{ id: string }>(
      `select participant_id as id from public.participant_auth_bindings where auth_subject=$1`,
      [outsider.id],
    )
  ).rows[0].id;
  const ownerParticipant = (
    await admin.query<{ id: string }>(
      `select participant_id as id from public.participant_auth_bindings where auth_subject=$1`,
      [owner.id],
    )
  ).rows[0].id;
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'test')`,
    [administratorParticipantId],
  );
  programId = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('survey correction fixture','test') as id`,
    )
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'test')`, [
    programId,
    ownerParticipant,
  ]);
  officialSiteId = (
    await queryAs<{ id: string }>(owner, `select public.create_site_v2('official site') as id`)
  ).rows[0].id;
  v2Survey = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_official_survey
       ($1,$2,null,now(),'Asia/Tokyo',null,null,'test',gen_random_uuid()) as id`,
      [programId, officialSiteId],
    )
  ).rows[0].id;
  v2Observation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.observations(survey_id) values($1) returning id`,
      [v2Survey],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([owner, outsider, administrator]);
  await closeDb();
});

describe("v1 observation survey correction", () => {
  it("lists only active, same-owner v1 targets with a compatible location", async () => {
    const rows = await queryAs<{ survey_id: string; started_at: Date; ended_at: Date | null }>(
      owner,
      `select survey_id,started_at,ended_at from public.list_v1_observation_survey_targets($1)`,
      [observation],
    );
    expect(rows.rows.map((row) => row.survey_id)).toContain(target);
    expect(rows.rows.map((row) => row.survey_id)).not.toContain(crossSite);
    expect(rows.rows.map((row) => row.survey_id)).not.toContain(v2Survey);
    expect(rows.rows.map((row) => row.survey_id)).not.toContain(otherOwnerSurvey);
    const endedTarget = rows.rows.find((row) => row.survey_id === target);
    expect(endedTarget?.started_at.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(endedTarget?.ended_at?.toISOString()).toBe("2026-09-01T02:00:00.000Z");
    expect(
      await expectRejected(
        outsider,
        `select * from public.list_v1_observation_survey_targets($1)`,
        [observation],
      ),
    ).toBe("P0002");
  });

  it("denies direct UPDATE, including a spoofed transaction setting, and cross-site movement", async () => {
    expect(
      await expectRejected(owner, `update public.observations set survey_id=$2 where id=$1`, [
        observation,
        target,
      ]),
    ).toBe("23514");
    await expect(
      asUser(owner, async (q) => {
        await q(`select set_config('satoyama.change_reason','spoof',true)`);
        await q(`update public.observations set survey_id=$2 where id=$1`, [observation, target]);
      }),
    ).rejects.toMatchObject({ code: "23514" });
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'cross site',$4)`,
        [observation, source, crossSite, randomUUID()],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        outsider,
        `select public.correct_observation_survey_v1($1,$2,$3,'theirs',$4)`,
        [observation, source, target, randomUUID()],
      ),
    ).toBe("P0002");
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'other owner',$4)`,
        [observation, source, otherOwnerSurvey, randomUUID()],
      ),
    ).toBe("42501");
  });

  it("denies v2 as source or destination even for its owner", async () => {
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'v2 target',$4)`,
        [observation, source, v2Survey, randomUUID()],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'v2 source',$4)`,
        [v2Observation, v2Survey, target, randomUUID()],
      ),
    ).toBe("42501");
  });

  it("requires a reason and rejects archived v1 targets", async () => {
    expect(
      await expectRejected(owner, `select public.correct_observation_survey_v1($1,$2,$3,'  ',$4)`, [
        observation,
        source,
        target,
        randomUUID(),
      ]),
    ).toBe("22023");
    const archived = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id)
         select site_id from public.surveys where id=$1 returning id`,
        [source],
      )
    ).rows[0].id;
    await queryAs(
      owner,
      `select public.archive_survey_v1($1,'test archived target',gen_random_uuid())`,
      [archived],
    );
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'archived',$4)`,
        [observation, source, archived, randomUUID()],
      ),
    ).toBe("42501");
    const targets = await queryAs<{ survey_id: string }>(
      owner,
      `select survey_id from public.list_v1_observation_survey_targets($1)`,
      [observation],
    );
    expect(targets.rows.map((row) => row.survey_id)).not.toContain(archived);
  });

  it("moves across Sites only after two explicit, audited place corrections", async () => {
    const otherObservation = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.observations(survey_id,location_id)
         values($1,$2) returning id`,
        [source, location],
      )
    ).rows[0].id;
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'wrong visit',$4)`,
        [otherObservation, source, crossSite, randomUUID()],
      ),
    ).toBe("23514");
    await queryAs(
      owner,
      `select public.correct_observation_place($1,null,'clear location for cross-Site correction')`,
      [otherObservation],
    );
    await rpc(owner, otherObservation, source, crossSite, randomUUID());
    await queryAs(
      owner,
      `select public.correct_observation_place($1,$2,'destination field note')`,
      [otherObservation, crossLocation],
    );
    const current = await admin.query<{ survey_id: string; location_id: string }>(
      `select survey_id,location_id from public.observations where id=$1`,
      [otherObservation],
    );
    expect(current.rows).toEqual([{ survey_id: crossSite, location_id: crossLocation }]);
    const placeHistory = await queryAs<{ reason: string }>(
      owner,
      `select reason from public.place_change_events
       where observation_id=$1 order by changed_at`,
      [otherObservation],
    );
    expect(placeHistory.rows.map((row) => row.reason)).toEqual([
      "clear location for cross-Site correction",
      "destination field note",
    ]);
  });

  it("moves once, preserves provenance and media identities, and retries with one history row", async () => {
    const before = (
      await admin.query(
        `select id,owner_id,observer_id,creator_participant_id,created_at,observed_at,location_id
         from public.observations where id=$1`,
        [observation],
      )
    ).rows[0];
    const mediaBefore = (
      await admin.query(
        `select id,observation_id,storage_bucket,storage_path,client_sync_id
         from public.media_assets where id=$1`,
        [media],
      )
    ).rows[0];
    const request = randomUUID();
    const first = await rpc(owner, observation, source, target, request);
    const retry = await rpc(owner, observation, source, target, request);
    expect(retry.rows[0].id).toBe(first.rows[0].id);
    const after = (
      await admin.query(
        `select id,owner_id,observer_id,creator_participant_id,created_at,observed_at,location_id,survey_id
         from public.observations where id=$1`,
        [observation],
      )
    ).rows[0];
    expect(after.survey_id).toBe(target);
    expect(
      Object.fromEntries(Object.entries(after).filter(([key]) => key !== "survey_id")),
    ).toEqual(before);
    expect(
      (
        await admin.query(
          `select id,observation_id,storage_bucket,storage_path,client_sync_id
         from public.media_assets where id=$1`,
          [media],
        )
      ).rows[0],
    ).toEqual(mediaBefore);
    expect(
      (
        await admin.query(
          `select storage_path from public.media_derivatives where media_asset_id=$1`,
          [media],
        )
      ).rows[0].storage_path,
    ).toBe(derivativePath);
    const history = await queryAs<{
      old_survey_id: string;
      new_survey_id: string;
      reason: string;
      changed_by: string;
      changed_at: string;
    }>(
      owner,
      `select old_survey_id,new_survey_id,reason,changed_by,changed_at
       from public.observation_survey_change_events where observation_id=$1`,
      [observation],
    );
    expect(history.rows).toMatchObject([
      {
        old_survey_id: source,
        new_survey_id: target,
        reason: "Field notes identify the correct survey",
        changed_by: owner.id,
      },
    ]);
    expect(new Date(history.rows[0].changed_at).getTime()).toBeGreaterThan(0);
    expect(
      (
        await queryAs(
          outsider,
          `select * from public.observation_survey_change_events where observation_id=$1`,
          [observation],
        )
      ).rows,
    ).toEqual([]);
    expect(
      await expectRejected(
        owner,
        `update public.observation_survey_change_events set reason='erase' where observation_id=$1`,
        [observation],
      ),
    ).toBe("42501");
  });

  it("serializes identical concurrent requests and rejects stale competing requests", async () => {
    const next = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id)
       select site_id from public.surveys where id=$1 returning id`,
        [source],
      )
    ).rows[0].id;
    const request = randomUUID();
    const [one, two] = await Promise.all([
      rpc(owner, observation, target, next, request),
      rpc(owner, observation, target, next, request),
    ]);
    expect(one.rows[0].id).toBe(two.rows[0].id);
    const count = await admin.query<{ n: string }>(
      `select count(*) as n from public.observation_survey_change_events
       where observation_id=$1 and request_id=$2`,
      [observation, request],
    );
    expect(Number(count.rows[0].n)).toBe(1);
    expect(
      await expectRejected(
        owner,
        `select public.correct_observation_survey_v1($1,$2,$3,'stale',$4)`,
        [observation, target, source, randomUUID()],
      ),
    ).toBe("23514");
  });

  it("hides direct history from every v2 member after cutover while preserving the exact retry receipt", async () => {
    const oldSurvey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [officialSiteId],
      )
    ).rows[0].id;
    const newSurvey = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [officialSiteId],
      )
    ).rows[0].id;
    const movedObservation = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.observations(survey_id) values($1) returning id`,
        [oldSurvey],
      )
    ).rows[0].id;
    const requestId = randomUUID();
    const receipt = await rpc(owner, movedObservation, oldSurvey, newSurvey, requestId);
    const historySql = `select old_survey_id,new_survey_id,changed_by,reason
       from public.observation_survey_change_events where observation_id=$1`;
    expect((await queryAs(owner, historySql, [movedObservation])).rowCount).toBe(1);

    await queryAs(
      owner,
      `select public.upgrade_survey_authorization($1,$2,'v2 cutover after correction')`,
      [newSurvey, programId],
    );
    await queryAs(
      owner,
      `select public.grant_session_membership($1,$2,'viewer',null,null,'viewer test')`,
      [newSurvey, outsiderParticipantId],
    );
    await queryAs(
      owner,
      `select public.grant_session_membership($1,$2,'contributor',null,null,'contributor test')`,
      [newSurvey, administratorParticipantId],
    );
    for (const user of [owner, outsider, administrator]) {
      expect(
        (await queryAs(user, `select id from public.observations where id=$1`, [movedObservation]))
          .rowCount,
      ).toBe(user === outsider ? 0 : 1);
      expect(
        (await queryAs(user, `select public.get_observation_viewer_safe($1)`, [movedObservation]))
          .rowCount,
      ).toBe(1);
      expect((await queryAs(user, historySql, [movedObservation])).rows).toEqual([]);
    }
    expect((await rpc(owner, movedObservation, oldSurvey, newSurvey, requestId)).rows[0].id).toBe(
      receipt.rows[0].id,
    );
  });
});
