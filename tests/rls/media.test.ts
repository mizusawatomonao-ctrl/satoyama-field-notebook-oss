import { randomUUID } from "node:crypto";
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
let surveyA: string;
let observationA: string;
let observationB: string;
let mediaA: string;
const syncA = randomUUID();

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
  const setup = async (u: TestUser) => {
    const site = (
      await queryAs<{ id: string }>(u, `insert into public.sites (name) values ('s') returning id`)
    ).rows[0].id;
    const survey = (
      await queryAs<{ id: string }>(
        u,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [site],
      )
    ).rows[0].id;
    const observation = (
      await queryAs<{ id: string }>(
        u,
        `insert into public.observations (survey_id, current_vernacular_name) values ($1, 'x') returning id`,
        [survey],
      )
    ).rows[0].id;
    return { survey, observation };
  };
  const a = await setup(userA);
  const b = await setup(userB);
  surveyA = a.survey;
  observationA = a.observation;
  observationB = b.observation;
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

const insertMedia = (user: TestUser, observationId: string, clientSyncId: string, path?: string) =>
  queryAs<{ id: string; upload_status: string }>(
    user,
    `insert into public.media_assets
       (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes, original_filename,
        captured_at, captured_at_source)
     values ($1, $2, 'video', $3, 'video/mp4', 27000000, 'IMG_0001.MP4', '2026-07-03T14:42:46Z', 'device_file_time')
     returning id, upload_status`,
    [
      observationId,
      clientSyncId,
      path ?? `${user.id}/observations/${observationId}/${clientSyncId}.mp4`,
    ],
  );

describe("client_sync_id idempotency (surveys / observations)", () => {
  it("a retried observation insert with the same client_sync_id is rejected with 23505", async () => {
    const sync = randomUUID();
    const first = await queryAs(
      userA,
      `insert into public.observations (survey_id, client_sync_id, notes) values ($1, $2, 'first')`,
      [surveyA, sync],
    );
    expect(first.rowCount).toBe(1);
    expect(
      await expectRejected(
        userA,
        `insert into public.observations (survey_id, client_sync_id, notes) values ($1, $2, 'retry')`,
        [surveyA, sync],
      ),
    ).toBe("23505");
    const { rows } = await admin.query(
      `select count(*) as n from public.observations where owner_id = $1 and client_sync_id = $2`,
      [userA.id, sync],
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it("the same client_sync_id may be used by a different owner (scoped uniqueness)", async () => {
    const sync = randomUUID();
    const siteB = (
      await queryAs<{ id: string }>(
        userB,
        `insert into public.sites (name) values ('s2') returning id`,
      )
    ).rows[0].id;
    const a = await queryAs(
      userA,
      `insert into public.surveys (site_id, client_sync_id) values ((select site_id from public.surveys where id = $1), $2)`,
      [surveyA, sync],
    );
    const b = await queryAs(
      userB,
      `insert into public.surveys (site_id, client_sync_id) values ($1, $2)`,
      [siteB, sync],
    );
    expect(a.rowCount).toBe(1);
    expect(b.rowCount).toBe(1);
  });

  it("rows without client_sync_id are unaffected (NULLs are distinct)", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await queryAs(userA, `insert into public.observations (survey_id) values ($1)`, [
        surveyA,
      ]);
      expect(res.rowCount).toBe(1);
    }
  });
});

describe("media_assets", () => {
  it("owner can register media for their own observation; status starts pending", async () => {
    const res = await insertMedia(userA, observationA, syncA);
    expect(res.rows[0].upload_status).toBe("pending");
    mediaA = res.rows[0].id;
  });

  it("re-registering the same client_sync_id is rejected (23505), never duplicated", async () => {
    const code = await expectRejected(
      userA,
      `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes)
       values ($1, $2, 'image', $3, 'image/jpeg', 10)`,
      [observationA, syncA, `${userA.id}/observations/${observationA}/dup.jpg`],
    );
    expect(code).toBe("23505");
  });

  it("a user cannot attach media to another user's observation", async () => {
    // Observation invisible under RLS → trigger 23503; forged owner → trigger/RLS.
    expect(["42501", "23503"]).toContain(
      await expectRejected(
        userB,
        `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes)
         values ($1, $2, 'image', $3, 'image/jpeg', 10)`,
        [observationA, randomUUID(), `${userB.id}/observations/${observationA}/x.jpg`],
      ),
    );
    expect(["42501", "23503", "23514"]).toContain(
      await expectRejected(
        userB,
        `insert into public.media_assets (owner_id, observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes)
         values ($1, $2, $3, 'image', $4, 'image/jpeg', 10)`,
        [
          userA.id,
          observationA,
          randomUUID(),
          `${userA.id}/observations/${observationA}/forged.jpg`,
        ],
      ),
    );
  });

  it("storage_path must live under the owner's folder", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes)
         values ($1, $2, 'image', $3, 'image/jpeg', 10)`,
        [observationA, randomUUID(), `${userB.id}/observations/${observationA}/leak.jpg`],
      ),
    ).toBe("23514");
  });

  it("exactly one parent is required", async () => {
    expect(["23503", "23514"]).toContain(
      await expectRejected(
        userA,
        `insert into public.media_assets (client_sync_id, media_type, storage_path, mime_type, file_size_bytes)
         values ($1, 'image', $2, 'image/jpeg', 10)`,
        [randomUUID(), `${userA.id}/orphans/x.jpg`],
      ),
    );
  });

  it("a user can SELECT only their own media", async () => {
    const b = await queryAs<{ id: string }>(userB, `select id from public.media_assets`);
    expect(b.rows).toEqual([]);
    const bById = await queryAs(userB, `select id from public.media_assets where id = $1`, [
      mediaA,
    ]);
    expect(bById.rowCount).toBe(0);
    const bByObs = await queryAs(
      userB,
      `select id from public.media_assets where observation_id = $1`,
      [observationA],
    );
    expect(bByObs.rowCount).toBe(0);
    const a = await queryAs<{ id: string }>(userA, `select id from public.media_assets`);
    expect(a.rows.map((r) => r.id)).toEqual([mediaA]);
  });

  it("a user cannot UPDATE another user's media", async () => {
    const res = await queryAs(
      userB,
      `update public.media_assets set upload_status = 'uploaded', uploaded_at = now() where id = $1`,
      [mediaA],
    );
    expect(res.rowCount).toBe(0);
  });

  it("owner can mark upload complete; status and uploaded_at stay consistent", async () => {
    expect(
      await expectRejected(
        userA,
        `update public.media_assets set upload_status = 'uploaded' where id = $1`,
        [mediaA],
      ),
    ).toBe("23514");
    const ok = await queryAs(
      userA,
      `update public.media_assets set upload_status = 'uploaded', uploaded_at = now() where id = $1`,
      [mediaA],
    );
    expect(ok.rowCount).toBe(1);
  });

  it("owner cannot re-parent, re-path or transfer media; DELETE is not granted", async () => {
    expect(["42501", "23514"]).toContain(
      await expectRejected(
        userA,
        `update public.media_assets set observation_id = $2 where id = $1`,
        [mediaA, observationB],
      ),
    );
    expect(
      await expectRejected(
        userA,
        `update public.media_assets set storage_path = $2 where id = $1`,
        [mediaA, `${userA.id}/observations/${observationA}/moved.mp4`],
      ),
    ).toBe("23514");
    expect(["42501", "23514"]).toContain(
      await expectRejected(userA, `update public.media_assets set owner_id = $2 where id = $1`, [
        mediaA,
        userB.id,
      ]),
    );
    expect(
      await expectRejected(userA, `delete from public.media_assets where id = $1`, [mediaA]),
    ).toBe("42501");
  });

  it("captured_at always carries its provenance source", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes, captured_at)
         values ($1, $2, 'image', $3, 'image/jpeg', 10, now())`,
        [observationA, randomUUID(), `${userA.id}/observations/${observationA}/nosource.jpg`],
      ),
    ).toBe("23514");
  });

  it("anon cannot read media", async () => {
    expect(await expectRejected(null, `select id from public.media_assets`)).toBe("42501");
  });
});
