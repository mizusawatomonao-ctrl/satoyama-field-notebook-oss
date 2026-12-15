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
let areaA: string;
let subareaA: string;
let areaB: string;

async function createSite(user: TestUser, name: string): Promise<string> {
  const res = await queryAs<{ id: string }>(
    user,
    `insert into public.sites (name) values ($1) returning id`,
    [name],
  );
  return res.rows[0].id;
}

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
  siteA = await createSite(userA, "Alice site");
  siteA2 = await createSite(userA, "Alice second site");
  siteB = await createSite(userB, "Bob site");
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("locations", () => {
  it("owner can build an area → sub-area hierarchy", async () => {
    const area = await queryAs<{ id: string }>(
      userA,
      `insert into public.locations (site_id, location_type, code, name) values ($1, 'area', 'A', 'Area A') returning id`,
      [siteA],
    );
    areaA = area.rows[0].id;
    const sub = await queryAs<{ id: string }>(
      userA,
      `insert into public.locations (site_id, parent_location_id, location_type, code, name)
       values ($1, $2, 'subarea', 'A-1', 'Sub-area A-1') returning id`,
      [siteA, areaA],
    );
    subareaA = sub.rows[0].id;
    expect(subareaA).toBeTruthy();

    const b = await queryAs<{ id: string }>(
      userB,
      `insert into public.locations (site_id, location_type, code, name) values ($1, 'area', 'B', 'Area B') returning id`,
      [siteB],
    );
    areaB = b.rows[0].id;
  });

  it("a user cannot INSERT a location into another user's site", async () => {
    const code = await expectRejected(
      userB,
      `insert into public.locations (site_id, location_type, name) values ($1, 'monitoring_point', 'intruder')`,
      [siteA],
    );
    expect(code).toBe("42501");
  });

  it("a user can SELECT only locations of their own sites", async () => {
    const a = await queryAs<{ id: string }>(
      userA,
      `select id from public.locations order by created_at`,
    );
    expect(a.rows.map((r) => r.id)).toEqual([areaA, subareaA]);

    const b = await queryAs<{ id: string }>(userB, `select id from public.locations`);
    expect(b.rows.map((r) => r.id)).toEqual([areaB]);

    const bReadsA = await queryAs(userB, `select id from public.locations where site_id = $1`, [
      siteA,
    ]);
    expect(bReadsA.rowCount).toBe(0);
  });

  it("a user cannot UPDATE another user's location", async () => {
    const res = await queryAs(userB, `update public.locations set name = 'pwned' where id = $1`, [
      areaA,
    ]);
    expect(res.rowCount).toBe(0);
    const { rows } = await admin.query(`select name from public.locations where id = $1`, [areaA]);
    expect(rows[0].name).toBe("Area A");
  });

  it("parent must belong to the same site (same owner, different site)", async () => {
    const code = await expectRejected(
      userA,
      `insert into public.locations (site_id, parent_location_id, name) values ($1, $2, 'wrong parent')`,
      [siteA2, areaA],
    );
    expect(code).toBe("23503");
  });

  it("parent belonging to another user's site is not usable", async () => {
    const code = await expectRejected(
      userA,
      `insert into public.locations (site_id, parent_location_id, name) values ($1, $2, 'cross-owner parent')`,
      [siteA, areaB],
    );
    // Structural validation sees the parent independently of caller RLS, but
    // reports the same error as for an unavailable parent UUID.
    expect(code).toBe("23503");
  });

  it("cycles and self-parenting are rejected", async () => {
    expect(
      await expectRejected(
        userA,
        `update public.locations set parent_location_id = $2 where id = $1`,
        [areaA, subareaA],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `update public.locations set parent_location_id = $1 where id = $1`,
        [areaA],
      ),
    ).toBe("23514");
  });

  it("a location cannot be moved to another site", async () => {
    expect(
      await expectRejected(userA, `update public.locations set site_id = $2 where id = $1`, [
        subareaA,
        siteA2,
      ]),
    ).toBe("23514");
  });

  it("codes are unique among active locations of a site and reusable after archiving", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.locations (site_id, location_type, code, name) values ($1, 'area', 'A', 'duplicate A')`,
        [siteA],
      ),
    ).toBe("23505");

    // Same code in a different site is fine.
    const other = await queryAs(
      userA,
      `insert into public.locations (site_id, location_type, code, name) values ($1, 'area', 'A', 'Area A of site 2')`,
      [siteA2],
    );
    expect(other.rowCount).toBe(1);

    await queryAs(userA, `update public.locations set archived_at = now() where id = $1`, [
      subareaA,
    ]);
    const reused = await queryAs(
      userA,
      `insert into public.locations (site_id, parent_location_id, location_type, code, name)
       values ($1, $2, 'subarea', 'A-1', 'new A-1')`,
      [siteA, areaA],
    );
    expect(reused.rowCount).toBe(1);
  });

  it("physical DELETE is not granted", async () => {
    expect(await expectRejected(userA, `delete from public.locations where id = $1`, [areaA])).toBe(
      "42501",
    );
  });
});
