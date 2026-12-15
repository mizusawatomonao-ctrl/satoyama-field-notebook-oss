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
let locationB: string;
let surveyA: string;

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
  const mk = async (u: TestUser, name: string) =>
    (
      await queryAs<{ id: string }>(u, `insert into public.sites (name) values ($1) returning id`, [
        name,
      ])
    ).rows[0].id;
  siteA = await mk(userA, "Alice site");
  siteA2 = await mk(userA, "Alice site 2");
  siteB = await mk(userB, "Bob site");
  locationA = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.locations (site_id, location_type, code, name) values ($1, 'area', 'A', 'Area A') returning id`,
      [siteA],
    )
  ).rows[0].id;
  locationB = (
    await queryAs<{ id: string }>(
      userB,
      `insert into public.locations (site_id, location_type, code, name) values ($1, 'area', 'B', 'Area B') returning id`,
      [siteB],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("surveys", () => {
  it("owner can start a survey on their own site/location; owner/observer default to caller", async () => {
    const res = await queryAs<{
      id: string;
      owner_id: string;
      observer_id: string;
      time_zone: string;
    }>(
      userA,
      `insert into public.surveys (site_id, location_id, started_at, time_zone)
       values ($1, $2, '2026-09-08T09:00:00+09:00', 'Asia/Tokyo')
       returning id, owner_id, observer_id, time_zone`,
      [siteA, locationA],
    );
    expect(res.rows[0].owner_id).toBe(userA.id);
    expect(res.rows[0].observer_id).toBe(userA.id);
    expect(res.rows[0].time_zone).toBe("Asia/Tokyo");
    surveyA = res.rows[0].id;
  });

  it("started_at is stored as an instant (UTC), independent of the entry zone", async () => {
    const { rows } = await admin.query<{ iso: string }>(
      `select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as iso from public.surveys where id = $1`,
      [surveyA],
    );
    expect(rows[0].iso).toBe("2026-09-08T00:00:00Z");
  });

  it("a user cannot start a survey on another user's site", async () => {
    // Site is invisible under RLS → trigger reports it as missing (23503).
    expect(
      await expectRejected(userB, `insert into public.surveys (site_id) values ($1)`, [siteA]),
    ).toBe("23503");
  });

  it("a user cannot forge owner_id on a survey", async () => {
    expect(["42501", "23503"]).toContain(
      await expectRejected(
        userB,
        `insert into public.surveys (owner_id, site_id) values ($1, $2)`,
        [userA.id, siteA],
      ),
    );
  });

  it("survey location must belong to the survey site", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.surveys (site_id, location_id) values ($1, $2)`,
        [siteA2, locationA],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `insert into public.surveys (site_id, location_id) values ($1, $2)`,
        [siteA, locationB],
      ),
    ).toBe("23503");
  });

  it("a user can SELECT only their own surveys", async () => {
    const a = await queryAs<{ id: string }>(userA, `select id from public.surveys`);
    expect(a.rows.map((r) => r.id)).toEqual([surveyA]);
    const b = await queryAs<{ id: string }>(userB, `select id from public.surveys`);
    expect(b.rows).toEqual([]);
    const bById = await queryAs(userB, `select id from public.surveys where id = $1`, [surveyA]);
    expect(bById.rowCount).toBe(0);
  });

  it("a user cannot UPDATE another user's survey", async () => {
    const res = await queryAs(userB, `update public.surveys set notes = 'pwned' where id = $1`, [
      surveyA,
    ]);
    expect(res.rowCount).toBe(0);
  });

  it("owner can end the survey; ended_at must not precede started_at", async () => {
    expect(
      await expectRejected(
        userA,
        `update public.surveys set ended_at = '2026-09-07T00:00:00Z' where id = $1`,
        [surveyA],
      ),
    ).toBe("23514");
    const ok = await queryAs(
      userA,
      `update public.surveys set ended_at = '2026-09-08T02:00:00Z' where id = $1`,
      [surveyA],
    );
    expect(ok.rowCount).toBe(1);
  });

  it("owner cannot transfer a survey, and DELETE is not granted", async () => {
    // Trigger forbids changing owner_id (23514) before RLS WITH CHECK (42501) is evaluated.
    expect(["42501", "23514"]).toContain(
      await expectRejected(userA, `update public.surveys set owner_id = $2 where id = $1`, [
        surveyA,
        userB.id,
      ]),
    );
    expect(await expectRejected(userA, `delete from public.surveys where id = $1`, [surveyA])).toBe(
      "42501",
    );
  });

  it("anon cannot read surveys", async () => {
    expect(await expectRejected(null, `select id from public.surveys`)).toBe("42501");
  });
});
