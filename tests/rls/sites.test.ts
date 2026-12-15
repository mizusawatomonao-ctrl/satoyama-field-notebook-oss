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

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("sites", () => {
  it("INSERT defaults owner_id to the caller", async () => {
    const res = await queryAs<{ id: string; owner_id: string }>(
      userA,
      `insert into public.sites (name, description, reference_latitude, reference_longitude, habitat_types)
       values ('Alice satoyama', 'test site', 35.68, 139.76, array['paddy','coppice'])
       returning id, owner_id`,
    );
    expect(res.rowCount).toBe(1);
    expect(res.rows[0].owner_id).toBe(userA.id);
    siteA = res.rows[0].id;
  });

  it("INSERT on behalf of another owner is rejected", async () => {
    const code = await expectRejected(
      userB,
      `insert into public.sites (owner_id, name) values ($1, 'forged')`,
      [userA.id],
    );
    expect(code).toBe("42501");
  });

  it("a user can SELECT only their own sites", async () => {
    const a = await queryAs<{ id: string }>(userA, `select id from public.sites`);
    expect(a.rows.map((r) => r.id)).toContain(siteA);

    const b = await queryAs<{ id: string }>(userB, `select id from public.sites`);
    expect(b.rows.map((r) => r.id)).not.toContain(siteA);

    const bById = await queryAs(userB, `select id from public.sites where id = $1`, [siteA]);
    expect(bById.rowCount).toBe(0);
  });

  it("a user cannot UPDATE another user's site", async () => {
    const res = await queryAs(userB, `update public.sites set name = 'pwned' where id = $1`, [
      siteA,
    ]);
    expect(res.rowCount).toBe(0);
    const { rows } = await admin.query(`select name from public.sites where id = $1`, [siteA]);
    expect(rows[0].name).toBe("Alice satoyama");
  });

  it("the owner can UPDATE their site and updated_at advances", async () => {
    const before = await admin.query<{ updated_at: Date }>(
      `select updated_at from public.sites where id = $1`,
      [siteA],
    );
    const res = await queryAs<{ updated_at: Date }>(
      userA,
      `update public.sites set name = 'Alice satoyama (renamed)' where id = $1 returning updated_at`,
      [siteA],
    );
    expect(res.rowCount).toBe(1);
    expect(res.rows[0].updated_at.getTime()).toBeGreaterThanOrEqual(
      before.rows[0].updated_at.getTime(),
    );
  });

  it("the owner cannot transfer a site to another user", async () => {
    const code = await expectRejected(
      userA,
      `update public.sites set owner_id = $2 where id = $1`,
      [siteA, userB.id],
    );
    expect(code).toBe("42501");
  });

  it("archive is one-way, and physical DELETE is not granted", async () => {
    const archived = await queryAs(
      userA,
      `update public.sites set archived_at = now() where id = $1`,
      [siteA],
    );
    expect(archived.rowCount).toBe(1);
    expect(
      await expectRejected(userA, `update public.sites set archived_at = null where id = $1`, [
        siteA,
      ]),
    ).toBe("23514");
    expect(await expectRejected(userA, `delete from public.sites where id = $1`, [siteA])).toBe(
      "42501",
    );
  });

  it("reference coordinates must be given as a pair within range", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.sites (name, reference_latitude) values ('half', 35.0)`,
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `insert into public.sites (name, reference_latitude, reference_longitude) values ('range', 95.0, 10.0)`,
      ),
    ).toBe("23514");
    expect(await expectRejected(userA, `insert into public.sites (name) values ('   ')`)).toBe(
      "23514",
    );
  });

  it("anon cannot read sites", async () => {
    expect(await expectRejected(null, `select id from public.sites`)).toBe("42501");
  });
});
