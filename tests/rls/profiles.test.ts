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

let userA: TestUser;
let userB: TestUser;
let laterUser: TestUser | undefined;
let concurrentUsers: TestUser[] = [];

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
});

afterAll(async () => {
  await deleteTestUsers(
    [userA, userB, laterUser, ...concurrentUsers].filter((user): user is TestUser => Boolean(user)),
  );
  await closeDb();
});

describe("profiles", () => {
  it("are created automatically by the sign-up trigger", async () => {
    const { rows } = await admin.query<{ id: string; display_name: string; role: string }>(
      `select id, display_name, role from public.profiles where id = any($1::uuid[]) order by created_at`,
      [[userA.id, userB.id]],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: userA.id, display_name: "alice" });
    expect(rows[1]).toMatchObject({ id: userB.id, display_name: "bob" });
  });

  it("new profiles are members regardless of sign-up order", async () => {
    const { rows } = await admin.query<{ id: string; role: string }>(
      `select id, role from public.profiles where id = any($1::uuid[])`,
      [[userA.id, userB.id]],
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((profile) => profile.role === "member")).toBe(true);
  });

  it("preserves an existing admin while later sign-ups remain members", async () => {
    await admin.query(`update public.profiles set role = 'admin' where id = $1`, [userA.id]);
    laterUser = await createTestUser("later");

    const { rows } = await admin.query<{ id: string; role: string }>(
      `select id, role from public.profiles where id = any($1::uuid[])`,
      [[userA.id, laterUser.id]],
    );
    const roleOf = (id: string) => rows.find((profile) => profile.id === id)?.role;
    expect(roleOf(userA.id)).toBe("admin");
    expect(roleOf(laterUser.id)).toBe("member");
  });

  it("has no first-profile administrator branch in the deployed trigger function", async () => {
    const { rows } = await admin.query<{ definition: string }>(
      `select pg_get_functiondef('public.handle_new_user()'::regprocedure) as definition`,
    );
    const definition = rows[0].definition;
    expect(definition).not.toMatch(/exists\s*\(\s*select\s+1\s+from\s+public\.profiles/i);
    expect(definition).not.toContain("'admin'");
    expect(definition).toContain("'member'");
  });

  it("does not create an admin when sign-ups run concurrently", async () => {
    concurrentUsers = await Promise.all([
      createTestUser("concurrent-a"),
      createTestUser("concurrent-b"),
    ]);
    const { rows } = await admin.query<{ role: string }>(
      `select role from public.profiles where id = any($1::uuid[])`,
      [concurrentUsers.map((user) => user.id)],
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((profile) => profile.role === "member")).toBe(true);
  });

  it("a user can SELECT only their own profile", async () => {
    const a = await queryAs<{ id: string }>(userA, `select id from public.profiles`);
    expect(a.rows.map((r) => r.id)).toEqual([userA.id]);

    const b = await queryAs<{ id: string }>(userB, `select id from public.profiles`);
    expect(b.rows.map((r) => r.id)).toEqual([userB.id]);

    const bReadsA = await queryAs(userB, `select id from public.profiles where id = $1`, [
      userA.id,
    ]);
    expect(bReadsA.rowCount).toBe(0);
  });

  it("a user cannot UPDATE another user's profile", async () => {
    const res = await queryAs(
      userB,
      `update public.profiles set display_name = 'pwned' where id = $1`,
      [userA.id],
    );
    expect(res.rowCount).toBe(0);
    const { rows } = await admin.query(`select display_name from public.profiles where id = $1`, [
      userA.id,
    ]);
    expect(rows[0].display_name).toBe("alice");
  });

  it("a user can UPDATE their own display_name", async () => {
    const res = await queryAs(
      userA,
      `update public.profiles set display_name = 'Alice A.' where id = $1`,
      [userA.id],
    );
    expect(res.rowCount).toBe(1);
  });

  it("a user cannot change their own role (column privilege)", async () => {
    const code = await expectRejected(
      userA,
      `update public.profiles set role = 'admin' where id = $1`,
      [userA.id],
    );
    expect(code).toBe("42501");
  });

  it("a user cannot INSERT or DELETE profiles", async () => {
    expect(
      await expectRejected(
        userB,
        `insert into public.profiles (id, display_name) values ($1, 'x')`,
        [userA.id],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(userB, `delete from public.profiles where id = $1`, [userB.id]),
    ).toBe("42501");
  });

  it("anon cannot read profiles", async () => {
    expect(await expectRejected(null, `select id from public.profiles`)).toBe("42501");
  });

  it("auth.uid() resolves to the impersonated user", async () => {
    const uid = await asUser(
      userA,
      async (q) => (await q<{ uid: string }>(`select auth.uid() as uid`)).rows[0].uid,
    );
    expect(uid).toBe(userA.id);
  });
});
