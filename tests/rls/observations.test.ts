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

let userA: TestUser;
let userB: TestUser;
let siteA: string;
let siteA2: string;
let siteB: string;
let locationA: string;
let locationA2: string;
let locationB: string;
let surveyA: string;
let surveyB: string;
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
  const mkLocation = async (u: TestUser, site: string, code: string) =>
    (
      await queryAs<{ id: string }>(
        u,
        `insert into public.locations (site_id, location_type, code, name) values ($1, 'subarea', $2, $2) returning id`,
        [site, code],
      )
    ).rows[0].id;
  const mkSurvey = async (u: TestUser, site: string) =>
    (
      await queryAs<{ id: string }>(
        u,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [site],
      )
    ).rows[0].id;
  siteA = await mkSite(userA, "Alice site");
  siteA2 = await mkSite(userA, "Alice site 2");
  siteB = await mkSite(userB, "Bob site");
  locationA = await mkLocation(userA, siteA, "A-1");
  locationA2 = await mkLocation(userA, siteA2, "Z-1");
  locationB = await mkLocation(userB, siteB, "B-1");
  surveyA = await mkSurvey(userA, siteA);
  surveyB = await mkSurvey(userB, siteB);
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("observations", () => {
  it("owner can add an observation with an explicit count", async () => {
    const res = await queryAs<{ id: string; owner_id: string; identification_status: string }>(
      userA,
      `insert into public.observations
         (survey_id, location_id, observed_at, current_vernacular_name, taxonomic_group, count_value, count_basis, identification_status)
       values ($1, $2, '2026-09-08T00:30:00Z', 'ニホンアマガエル', 'amphibian', 3, 'exact', 'provisional')
       returning id, owner_id, identification_status`,
      [surveyA, locationA],
    );
    expect(res.rows[0].owner_id).toBe(userA.id);
    observationA = res.rows[0].id;
  });

  it("unknown organism with no count is valid and explicit (not_counted)", async () => {
    const res = await queryAs<{
      count_value: number | null;
      count_basis: string;
      presence: string;
    }>(
      userA,
      `insert into public.observations (survey_id, notes) values ($1, '正体不明の鳴き声')
       returning count_value, count_basis, presence`,
      [surveyA],
    );
    expect(res.rows[0]).toEqual({
      count_value: null,
      count_basis: "not_counted",
      presence: "present",
    });
  });

  it("zero is a real zero, missing is never a zero", async () => {
    // 0 with a basis is allowed.
    const zero = await queryAs(
      userA,
      `insert into public.observations (survey_id, current_vernacular_name, count_value, count_basis)
       values ($1, 'ゲンジボタル', 0, 'exact')`,
      [surveyA],
    );
    expect(zero.rowCount).toBe(1);
    // NULL count with a counting basis is rejected …
    expect(
      await expectRejected(
        userA,
        `insert into public.observations (survey_id, count_value, count_basis) values ($1, null, 'exact')`,
        [surveyA],
      ),
    ).toBe("23514");
    // … and a count with basis not_counted is rejected.
    expect(
      await expectRejected(
        userA,
        `insert into public.observations (survey_id, count_value, count_basis) values ($1, 2, 'not_counted')`,
        [surveyA],
      ),
    ).toBe("23514");
  });

  it("absent (searched, not found) cannot carry a positive count", async () => {
    const absent = await queryAs(
      userA,
      `insert into public.observations (survey_id, current_vernacular_name, presence) values ($1, 'カヤネズミ', 'absent')`,
      [surveyA],
    );
    expect(absent.rowCount).toBe(1);
    expect(
      await expectRejected(
        userA,
        `insert into public.observations (survey_id, presence, count_value, count_basis) values ($1, 'absent', 2, 'exact')`,
        [surveyA],
      ),
    ).toBe("23514");
  });

  it("a user cannot add an observation to another user's survey", async () => {
    expect(["42501", "23503"]).toContain(
      await expectRejected(userB, `insert into public.observations (survey_id) values ($1)`, [
        surveyA,
      ]),
    );
    // Rejected by the trigger (survey invisible → 23503) or by RLS (42501).
    expect(["42501", "23503"]).toContain(
      await expectRejected(
        userB,
        `insert into public.observations (owner_id, survey_id) values ($1, $2)`,
        [userA.id, surveyA],
      ),
    );
  });

  it("observation location must belong to the survey site", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.observations (survey_id, location_id) values ($1, $2)`,
        [surveyA, locationA2],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `insert into public.observations (survey_id, location_id) values ($1, $2)`,
        [surveyA, locationB],
      ),
    ).toBe("23503");
  });

  it("a user can SELECT only their own observations", async () => {
    const b = await queryAs<{ id: string }>(userB, `select id from public.observations`);
    expect(b.rows).toEqual([]);
    const bById = await queryAs(userB, `select id from public.observations where id = $1`, [
      observationA,
    ]);
    expect(bById.rowCount).toBe(0);
    const a = await queryAs<{ n: string }>(userA, `select count(*) as n from public.observations`);
    expect(Number(a.rows[0].n)).toBe(4);
  });

  it("a user cannot UPDATE another user's observation", async () => {
    const res = await queryAs(
      userB,
      `update public.observations set notes = 'pwned' where id = $1`,
      [observationA],
    );
    expect(res.rowCount).toBe(0);
    const { rows } = await admin.query(`select notes from public.observations where id = $1`, [
      observationA,
    ]);
    expect(rows[0].notes).toBeNull();
  });

  it("owner can edit, but cannot move the observation to another survey or owner", async () => {
    const ok = await queryAs(
      userA,
      `update public.observations set count_value = 4, count_basis = 'estimate' where id = $1`,
      [observationA],
    );
    expect(ok.rowCount).toBe(1);
    expect(["42501", "23514"]).toContain(
      await expectRejected(userA, `update public.observations set owner_id = $2 where id = $1`, [
        observationA,
        userB.id,
      ]),
    );
    // Own second survey exists on siteA2? Moving between surveys is forbidden by trigger.
    const surveyA2 = (
      await queryAs<{ id: string }>(
        userA,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [siteA2],
      )
    ).rows[0].id;
    expect(
      await expectRejected(userA, `update public.observations set survey_id = $2 where id = $1`, [
        observationA,
        surveyA2,
      ]),
    ).toBe("23514");
  });

  it("DELETE is not granted; archive works", async () => {
    expect(
      await expectRejected(userA, `delete from public.observations where id = $1`, [observationA]),
    ).toBe("42501");
    const archived = await queryAs(
      userA,
      `select public.archive_observation_v1($1,'test archive',gen_random_uuid())`,
      [observationA],
    );
    expect(archived.rowCount).toBe(1);
  });

  it("bob's own survey is unaffected and isolated", async () => {
    const res = await queryAs(
      userB,
      `insert into public.observations (survey_id, location_id, current_vernacular_name) values ($1, $2, 'タヌキ')`,
      [surveyB, locationB],
    );
    expect(res.rowCount).toBe(1);
    const a = await queryAs<{ n: string }>(
      userA,
      `select count(*) as n from public.observations where survey_id = $1`,
      [surveyB],
    );
    expect(Number(a.rows[0].n)).toBe(0);
  });
});
