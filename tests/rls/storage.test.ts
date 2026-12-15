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
let objectA: string;

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

/** Insert straight into storage.objects, which is what the Storage API does after validating the upload. */
function insertObject(user: TestUser, bucket: string, name: string) {
  return queryAs<{ id: string }>(
    user,
    `insert into storage.objects (bucket_id, name, owner_id, metadata)
     values ($1, $2, $3, '{"mimetype":"image/jpeg","size":1234}'::jsonb) returning id`,
    [bucket, name, user.id],
  );
}

describe("storage objects (private buckets, {owner_id}/... paths)", () => {
  it("a user can upload into their own folder of the media bucket", async () => {
    const res = await insertObject(userA, "media", `${userA.id}/observations/photo-1.jpg`);
    expect(res.rowCount).toBe(1);
    objectA = res.rows[0].id;
  });

  it("a user can upload into their own folder of the source-documents bucket", async () => {
    const res = await insertObject(userA, "source-documents", `${userA.id}/reports/2019.pdf`);
    expect(res.rowCount).toBe(1);
  });

  it("a user cannot upload into another user's folder", async () => {
    expect(
      await expectRejected(
        userB,
        `insert into storage.objects (bucket_id, name, owner_id) values ('media', $1, $2)`,
        [`${userA.id}/observations/intruder.jpg`, userB.id],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        userB,
        `insert into storage.objects (bucket_id, name, owner_id) values ('source-documents', $1, $2)`,
        [`${userA.id}/reports/intruder.pdf`, userB.id],
      ),
    ).toBe("42501");
  });

  it("a user cannot upload outside a {owner_id}/ folder", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into storage.objects (bucket_id, name, owner_id) values ('media', $1, $2)`,
        ["root-level.jpg", userA.id],
      ),
    ).toBe("42501");
  });

  it("a user can SELECT only objects in their own folder", async () => {
    const a = await queryAs<{ name: string }>(
      userA,
      `select name from storage.objects order by name`,
    );
    expect(a.rows.map((r) => r.name)).toEqual([
      `${userA.id}/observations/photo-1.jpg`,
      `${userA.id}/reports/2019.pdf`,
    ]);

    const b = await queryAs<{ name: string }>(userB, `select name from storage.objects`);
    expect(b.rows.map((r) => r.name)).toEqual([]);

    const bById = await queryAs(userB, `select id from storage.objects where id = $1`, [objectA]);
    expect(bById.rowCount).toBe(0);
  });

  it("a user cannot UPDATE another user's object", async () => {
    const res = await queryAs(userB, `update storage.objects set name = $2 where id = $1`, [
      objectA,
      `${userB.id}/stolen.jpg`,
    ]);
    expect(res.rowCount).toBe(0);
  });

  it("a user can overwrite their own object (retry/upsert) but not move it to another folder", async () => {
    const own = await queryAs(
      userA,
      `update storage.objects set metadata = '{"mimetype":"image/jpeg","size":2345}'::jsonb where id = $1`,
      [objectA],
    );
    expect(own.rowCount).toBe(1);

    expect(
      await expectRejected(userA, `update storage.objects set name = $2 where id = $1`, [
        objectA,
        `${userB.id}/moved.jpg`,
      ]),
    ).toBe("42501");
  });

  it("a client cannot DELETE objects: no DELETE policy, and the object survives", async () => {
    // Real Supabase additionally has a statement-level storage.protect_delete()
    // trigger that raises 42501 for any direct SQL delete; the shim mirrors it.
    // Either way the outcome is "denied": no error with 0 rows, or 42501.
    let outcome: string;
    try {
      const res = await queryAs(userA, `delete from storage.objects where id = $1`, [objectA]);
      outcome = res.rowCount === 0 ? "no-rows" : `deleted ${res.rowCount}`;
    } catch (error) {
      outcome = (error as { code?: string }).code ?? "unknown";
    }
    expect(["no-rows", "42501"]).toContain(outcome);

    const { rows } = await admin.query(`select id from storage.objects where id = $1`, [objectA]);
    expect(rows).toHaveLength(1);
  });
});
