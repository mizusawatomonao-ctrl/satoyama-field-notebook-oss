import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

/**
 * Phase 3.5: site editing (A) and place corrections with mandatory reason and
 * append-only history (B).
 */

let userA: TestUser;
let userB: TestUser;
let siteA1: string;
let siteA2: string;
let locA1: string; // in siteA1
let locA2: string; // in siteA2
let surveyA: string;
let observationA: string;

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
  const mkSite = async (u: TestUser, name: string) =>
    (
      await queryAs<{ id: string }>(u, `insert into public.sites (name) values ($1) returning id`, [
        name,
      ])
    ).rows[0].id;
  const mkLoc = async (u: TestUser, site: string, code: string) =>
    (
      await queryAs<{ id: string }>(
        u,
        `insert into public.locations (site_id, location_type, code, name) values ($1, 'subarea', $2, $2) returning id`,
        [site, code],
      )
    ).rows[0].id;
  siteA1 = await mkSite(userA, "A地区（誤り）");
  siteA2 = await mkSite(userA, "B地区");
  locA1 = await mkLoc(userA, siteA1, "A-1");
  locA2 = await mkLoc(userA, siteA2, "B-1");
  surveyA = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.surveys (site_id, location_id) values ($1, $2) returning id`,
      [siteA1, locA1],
    )
  ).rows[0].id;
  observationA = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.observations (survey_id, location_id, current_vernacular_name) values ($1, $2, 'カエル') returning id`,
      [surveyA, locA1],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("site editing (A)", () => {
  it("owner can edit name and description; another user's UPDATE affects 0 rows", async () => {
    const ok = await queryAs(
      userA,
      `update public.sites set name = $2, description = $3 where id = $1`,
      [
        siteA1,
        "合成調査地・公開候補試験",
        "NPOてんたの会が所有・管理する谷津環境。里山保全活動および生物多様性の再生・モニタリングを行う。",
      ],
    );
    expect(ok.rowCount).toBe(1);
    const b = await queryAs(userB, `update public.sites set name = 'pwned' where id = $1`, [
      siteA1,
    ]);
    expect(b.rowCount).toBe(0);
    const { rows } = await admin.query(`select name from public.sites where id = $1`, [siteA1]);
    expect(rows[0].name).toBe("合成調査地・公開候補試験");
  });

  it("site edits do not create place-change history", async () => {
    const { rows } = await admin.query(
      `select count(*) as n from public.place_change_events where owner_id = $1`,
      [userA.id],
    );
    expect(Number(rows[0].n)).toBe(0);
  });
});

describe("survey place correction (B)", () => {
  it("a bare UPDATE of the place columns is rejected (reason is mandatory)", async () => {
    expect(
      await expectRejected(userA, `update public.surveys set location_id = null where id = $1`, [
        surveyA,
      ]),
    ).toBe("23514");
    expect(
      await expectRejected(userA, `select public.correct_survey_place($1, $2, null, '   ')`, [
        surveyA,
        siteA1,
      ]),
    ).toBe("23514");
  });

  it("moving the survey to another site is refused while observations still point at old-site locations", async () => {
    expect(
      await expectRejected(
        userA,
        `select public.correct_survey_place($1, $2, $3, 'B地区で実施した調査を誤ってA地区で登録')`,
        [surveyA, siteA2, locA2],
      ),
    ).toBe("23514");
  });

  it("observation place correction records an event with reason and author", async () => {
    await queryAs(userA, `select public.correct_observation_place($1, $2, '地点の入力ミス')`, [
      observationA,
      locA2,
    ]).catch(() => undefined); // locA2 is in another site → rejected by consistency trigger
    // First make the observation site-agnostic, then the survey can move.
    await queryAs(userA, `select public.correct_observation_place($1, null, '地点の入力ミス')`, [
      observationA,
    ]);
    const { rows } = await queryAs<{
      entity_type: string;
      old_location_id: string | null;
      new_location_id: string | null;
      reason: string;
      changed_by: string;
    }>(
      userA,
      `select entity_type, old_location_id, new_location_id, reason, changed_by
         from public.place_change_events where observation_id = $1`,
      [observationA],
    );
    expect(rows).toEqual([
      {
        entity_type: "observation",
        old_location_id: locA1,
        new_location_id: null,
        reason: "地点の入力ミス",
        changed_by: userA.id,
      },
    ]);
  });

  it("owner corrects the survey place; history keeps old and new values, time, user and reason", async () => {
    await queryAs(
      userA,
      `select public.correct_survey_place($1, $2, $3, 'B地区で実施した調査を誤ってA地区で登録')`,
      [surveyA, siteA2, locA2],
    );
    const survey = await admin.query(
      `select site_id, location_id from public.surveys where id = $1`,
      [surveyA],
    );
    expect(survey.rows[0]).toEqual({ site_id: siteA2, location_id: locA2 });
    const { rows } = await queryAs<{
      old_site_id: string;
      new_site_id: string;
      old_location_id: string;
      new_location_id: string;
      reason: string;
      changed_by: string;
      changed_at: Date;
    }>(
      userA,
      `select old_site_id, new_site_id, old_location_id, new_location_id, reason, changed_by, changed_at
         from public.place_change_events where survey_id = $1`,
      [surveyA],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      old_site_id: siteA1,
      new_site_id: siteA2,
      old_location_id: locA1,
      new_location_id: locA2,
      reason: "B地区で実施した調査を誤ってA地区で登録",
      changed_by: userA.id,
    });
    expect(rows[0].changed_at).toBeInstanceOf(Date);
  });

  it("re-applying the same place is rejected as unchanged (no empty history rows)", async () => {
    expect(
      await expectRejected(userA, `select public.correct_survey_place($1, $2, $3, 'dup')`, [
        surveyA,
        siteA2,
        locA2,
      ]),
    ).toBe("23514");
  });

  it("another user cannot correct or see the survey, nor read its history", async () => {
    expect(
      await expectRejected(userB, `select public.correct_survey_place($1, $2, null, 'hijack')`, [
        surveyA,
        siteA2,
      ]),
    ).toBe("P0002");
    const hist = await queryAs(userB, `select id from public.place_change_events`);
    expect(hist.rowCount).toBe(0);
  });

  it("history is append-only for clients: no INSERT / UPDATE / DELETE", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.place_change_events (owner_id, entity_type, survey_id, old_site_id, new_site_id, changed_by, reason)
         values ($1, 'survey', $2, $3, $4, $1, 'forged')`,
        [userA.id, surveyA, siteA1, siteA2],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        userA,
        `update public.place_change_events set reason = 'x' where survey_id = $1`,
        [surveyA],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(userA, `delete from public.place_change_events where survey_id = $1`, [
        surveyA,
      ]),
    ).toBe("42501");
  });

  it("archiving is a separate operation and leaves history untouched", async () => {
    await queryAs(
      userA,
      "select public.archive_observation_v1($1,'test archive',gen_random_uuid())",
      [observationA],
    );
    const res = await queryAs(
      userA,
      `select public.archive_survey_v1($1,'test archive',gen_random_uuid())`,
      [surveyA],
    );
    expect(res.rowCount).toBe(1);
    const { rows } = await admin.query(
      `select count(*) as n from public.place_change_events where survey_id = $1`,
      [surveyA],
    );
    expect(Number(rows[0].n)).toBe(1);
  });
});
