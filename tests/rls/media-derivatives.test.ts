import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

let userA: TestUser;
let userB: TestUser;
let mediaA: string;
let mediaB: string;
let observationA: string;
let observationB: string;
let previewPathA: string;

async function createMediaParent(
  user: TestUser,
): Promise<{ mediaId: string; observationId: string }> {
  const site = (
    await queryAs<{ id: string }>(user, `insert into public.sites (name) values ('s') returning id`)
  ).rows[0].id;
  const survey = (
    await queryAs<{ id: string }>(
      user,
      `insert into public.surveys (site_id) values ($1) returning id`,
      [site],
    )
  ).rows[0].id;
  const observation = (
    await queryAs<{ id: string }>(
      user,
      `insert into public.observations (survey_id, current_vernacular_name) values ($1, 'x') returning id`,
      [survey],
    )
  ).rows[0].id;
  const sync = randomUUID();
  const media = (
    await queryAs<{ id: string }>(
      user,
      `insert into public.media_assets
         (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes)
       values ($1, $2, 'image', $3, 'image/jpeg', 100)
       returning id`,
      [observation, sync, `${user.id}/observations/${observation}/${sync}.jpg`],
    )
  ).rows[0].id;
  return { mediaId: media, observationId: observation };
}

function derivativePath(
  user: TestUser,
  observationId: string,
  mediaId: string,
  version = 1,
  kind = "preview",
) {
  return `${user.id}/observations/${observationId}/derived/${mediaId}/v${version}/${kind}.webp`;
}

function insertDerivative(
  user: TestUser,
  mediaId: string,
  path: string,
  patch: Partial<{
    kind: string;
    profileVersion: number;
    mimeType: string;
    width: number;
    height: number;
    byteSize: number;
    sourceTimeMs: number | null;
  }> = {},
) {
  return queryAs<{ media_asset_id: string }>(
    user,
    `insert into public.media_derivatives
       (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size, source_time_ms)
     values ($1, $2::public.media_derivative_kind, $3, $4, $5, $6, $7, $8, $9)
     returning media_asset_id`,
    [
      mediaId,
      patch.kind ?? "preview",
      patch.profileVersion ?? 1,
      path,
      patch.mimeType ?? "image/webp",
      patch.width ?? 1600,
      patch.height ?? 1200,
      patch.byteSize ?? 250_000,
      patch.sourceTimeMs ?? null,
    ],
  );
}

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
  ({ mediaId: mediaA, observationId: observationA } = await createMediaParent(userA));
  ({ mediaId: mediaB, observationId: observationB } = await createMediaParent(userB));
  previewPathA = derivativePath(userA, observationA, mediaA);
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("media_derivatives", () => {
  it("allows an owner to register a verified derivative for their own media", async () => {
    const result = await insertDerivative(userA, mediaA, previewPathA);
    expect(result.rows).toEqual([{ media_asset_id: mediaA }]);
  });

  it("keeps derivative rows isolated by the parent media owner", async () => {
    const ownPathB = derivativePath(userB, observationB, mediaB);
    await expect(insertDerivative(userB, mediaB, ownPathB)).resolves.toMatchObject({ rowCount: 1 });

    const visibleToB = await queryAs<{ media_asset_id: string }>(
      userB,
      `select media_asset_id from public.media_derivatives where media_asset_id = $1`,
      [mediaA],
    );
    expect(visibleToB.rows).toEqual([]);

    const crossOwnerCode = await expectRejected(
      userB,
      `insert into public.media_derivatives
        (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size)
       values ($1, 'thumbnail', 1, $2, 'image/webp', 480, 360, 50)`,
      [mediaA, derivativePath(userB, observationB, mediaB, 1, "thumbnail")],
    );
    expect(["42501", "23503"]).toContain(crossOwnerCode);
  });

  it("does not grant another owner update or delete access", async () => {
    await expect(
      expectRejected(
        userB,
        `update public.media_derivatives set width = 1 where media_asset_id = $1`,
        [mediaA],
      ),
    ).resolves.toBe("42501");
    await expect(
      expectRejected(userB, `delete from public.media_derivatives where media_asset_id = $1`, [
        mediaA,
      ]),
    ).resolves.toBe("42501");
  });

  it("rejects a duplicate asset, kind, and profile version", async () => {
    await expect(
      expectRejected(
        userA,
        `insert into public.media_derivatives
      (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size)
     values ($1, 'preview', 1, $2, 'image/webp', 1600, 1200, 250000)`,
        [mediaA, previewPathA],
      ),
    ).resolves.toBe("23505");
  });

  it("rejects a duplicate storage path", async () => {
    await expect(
      expectRejected(
        userA,
        `insert into public.media_derivatives
        (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size)
       values ($1, 'thumbnail', 1, $2, 'image/webp', 480, 360, 50000)`,
        [mediaA, previewPathA],
      ),
    ).resolves.toBe("23505");
  });

  it("requires the derivative path to remain under its parent's owner folder", async () => {
    await expect(
      expectRejected(
        userA,
        `insert into public.media_derivatives
        (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size)
       values ($1, 'thumbnail', 2, $2, 'image/webp', 480, 360, 50000)`,
        [mediaA, derivativePath(userB, observationB, mediaA, 2, "thumbnail")],
      ),
    ).resolves.toBe("23514");
  });

  it("rejects invalid kinds and numeric fields", async () => {
    const invalidKind = await expectRejected(
      userA,
      `insert into public.media_derivatives
      (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size)
     values ($1, 'invalid', 2, $2, 'image/webp', 1600, 1200, 1)`,
      [mediaA, derivativePath(userA, observationA, mediaA, 2)],
    );
    expect(invalidKind).toBe("22P02");

    for (const patch of [
      { name: "profile_version", profileVersion: 0 },
      { name: "width", width: 0 },
      { name: "height", height: 0 },
      { name: "byte_size", byteSize: 0 },
    ]) {
      const code = await expectRejected(
        userA,
        `insert into public.media_derivatives
        (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size)
       values ($1, 'preview', $2, $3, 'image/webp', $4, $5, $6)`,
        [
          mediaA,
          patch.profileVersion ?? 3,
          derivativePath(userA, observationA, mediaA, 3),
          patch.width ?? 1600,
          patch.height ?? 1200,
          patch.byteSize ?? 1,
        ],
      );
      expect(code).toBe("23514");
    }
  });

  it("rejects source time for non-poster derivatives", async () => {
    await expect(
      expectRejected(
        userA,
        `insert into public.media_derivatives
        (media_asset_id, kind, profile_version, storage_path, mime_type, width, height, byte_size, source_time_ms)
       values ($1, 'preview', 4, $2, 'image/webp', 1600, 1200, 1, 0)`,
        [mediaA, derivativePath(userA, observationA, mediaA, 4)],
      ),
    ).resolves.toBe("23514");
  });
});
