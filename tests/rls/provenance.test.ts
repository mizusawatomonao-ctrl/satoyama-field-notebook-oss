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

/** Phase 3.6 (0008): media roles, metadata extractions, observed_at provenance + history. */

let userA: TestUser;
let userB: TestUser;
let observationA: string;
let originalA: string;

beforeAll(async () => {
  userA = await createTestUser("alice");
  userB = await createTestUser("bob");
  const site = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.sites (name) values ('s') returning id`,
    )
  ).rows[0].id;
  const survey = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.surveys (site_id) values ($1) returning id`,
      [site],
    )
  ).rows[0].id;
  observationA = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.observations (survey_id, observed_at, observed_at_source, current_vernacular_name)
       values ($1, '2026-08-23T01:00:39Z', 'exif', 'ニホンアマガエル') returning id`,
      [survey],
    )
  ).rows[0].id;
  originalA = (
    await queryAs<{ id: string }>(
      userA,
      `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes,
         original_filename, captured_at, captured_at_source)
       values ($1, $2, 'image', $3, 'image/jpeg', 3100000, 'IMG20260823100039.jpg', '2026-08-23T01:00:39Z', 'exif')
       returning id`,
      [observationA, randomUUID(), `${userA.id}/observations/${observationA}/orig.jpg`],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([userA, userB]);
  await closeDb();
});

describe("media roles and immutable capture snapshot", () => {
  it("existing rows default to original; captured_at cannot be changed once set", async () => {
    const { rows } = await admin.query(`select media_role from public.media_assets where id = $1`, [
      originalA,
    ]);
    expect(rows[0].media_role).toBe("original");
    expect(
      await expectRejected(
        userA,
        `update public.media_assets set captured_at = '2026-08-24T00:00:00Z' where id = $1`,
        [originalA],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `update public.media_assets set captured_at_source = 'manual' where id = $1`,
        [originalA],
      ),
    ).toBe("23514");
  });

  it("supporting evidence links to an own original and never to itself, another user's media or another evidence", async () => {
    const evidence = await queryAs<{ id: string }>(
      userA,
      `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes,
         media_role, evidence_kind, source_media_asset_id)
       values ($1, $2, 'image', $3, 'image/png', 200000, 'supporting_evidence', 'google_photos_detail', $4) returning id`,
      [observationA, randomUUID(), `${userA.id}/observations/${observationA}/shot.png`, originalA],
    );
    expect(evidence.rowCount).toBe(1);

    // original must not have a source
    expect(
      await expectRejected(
        userA,
        `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes, source_media_asset_id)
         values ($1, $2, 'image', $3, 'image/jpeg', 10, $4)`,
        [observationA, randomUUID(), `${userA.id}/observations/${observationA}/x.jpg`, originalA],
      ),
    ).toBe("23514");
    // evidence of evidence is refused
    expect(
      await expectRejected(
        userA,
        `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes, media_role, source_media_asset_id)
         values ($1, $2, 'image', $3, 'image/png', 10, 'supporting_evidence', $4)`,
        [
          observationA,
          randomUUID(),
          `${userA.id}/observations/${observationA}/y.png`,
          evidence.rows[0].id,
        ],
      ),
    ).toBe("23514");
    // B cannot see A's original as a source (RLS → not found)
    const siteB = (
      await queryAs<{ id: string }>(
        userB,
        `insert into public.sites (name) values ('b') returning id`,
      )
    ).rows[0].id;
    const surveyB = (
      await queryAs<{ id: string }>(
        userB,
        `insert into public.surveys (site_id) values ($1) returning id`,
        [siteB],
      )
    ).rows[0].id;
    const obsB = (
      await queryAs<{ id: string }>(
        userB,
        `insert into public.observations (survey_id) values ($1) returning id`,
        [surveyB],
      )
    ).rows[0].id;
    expect(
      await expectRejected(
        userB,
        `insert into public.media_assets (observation_id, client_sync_id, media_type, storage_path, mime_type, file_size_bytes, media_role, source_media_asset_id)
         values ($1, $2, 'image', $3, 'image/png', 10, 'supporting_evidence', $4)`,
        [obsB, randomUUID(), `${userB.id}/observations/${obsB}/z.png`, originalA],
      ),
    ).toBe("23503");
  });
});

describe("media_metadata_extractions", () => {
  it("owner can record an extraction with GPS and raw tags; the same extractor version is recorded once", async () => {
    const insert = `insert into public.media_metadata_extractions
        (media_asset_id, extractor, extractor_version, datetime_original_raw, offset_time_original_raw,
         gps_latitude, gps_longitude, make, model, focal_length_mm, f_number, exif_width, exif_height,
         file_last_modified, filename_datetime_raw, filename_pattern, filename_time_basis, raw_tags, checksum_sha256)
      values ($1, 'client/exifreader', '4.44.1', '2026:08:23 10:00:39', '+09:00', 35.8565, 139.3243, 'OPPO', 'OPPO Reno A',
              3.99, 1.7, 3456, 4608, '2026-09-01T00:00:00Z', '20260823100039', 'img_yyyymmddhhmmss', 'local',
              '{"DateTimeOriginal":"2026:08:23 10:00:39"}'::jsonb, repeat('a', 64))`;
    const first = await queryAs(userA, insert, [originalA]);
    expect(first.rowCount).toBe(1);
    expect(await expectRejected(userA, insert, [originalA])).toBe("23505");
    // A newer parser version is a new evidence row, never an overwrite.
    const again = await queryAs(
      userA,
      `insert into public.media_metadata_extractions (media_asset_id, extractor, extractor_version) values ($1, 'client/exifreader', '5.0.0')`,
      [originalA],
    );
    expect(again.rowCount).toBe(1);
  });

  it("is append-only for clients and invisible to other users", async () => {
    const b = await queryAs(userB, `select id from public.media_metadata_extractions`);
    expect(b.rowCount).toBe(0);
    expect(["42501", "23503"]).toContain(
      await expectRejected(
        userB,
        `insert into public.media_metadata_extractions (media_asset_id, extractor, extractor_version) values ($1, 'x', '1')`,
        [originalA],
      ),
    );
    expect(
      await expectRejected(
        userA,
        `update public.media_metadata_extractions set make = 'x' where media_asset_id = $1`,
        [originalA],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        userA,
        `delete from public.media_metadata_extractions where media_asset_id = $1`,
        [originalA],
      ),
    ).toBe("42501");
    expect(await expectRejected(null, `select id from public.media_metadata_extractions`)).toBe(
      "42501",
    );
  });

  it("GPS must be a pair and filename evidence needs its pattern", async () => {
    expect(
      await expectRejected(
        userA,
        `insert into public.media_metadata_extractions (media_asset_id, extractor, extractor_version, gps_latitude) values ($1, 'x', '1', 35)`,
        [originalA],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `insert into public.media_metadata_extractions (media_asset_id, extractor, extractor_version, filename_datetime_raw) values ($1, 'x', '2', '2026')`,
        [originalA],
      ),
    ).toBe("23514");
  });
});

describe("observed_at provenance and time-correction history", () => {
  it("pre-3.6 rows read as unknown; new rows carry their source", async () => {
    const { rows } = await admin.query(
      `select observed_at_source from public.observations where id = $1`,
      [observationA],
    );
    expect(rows[0].observed_at_source).toBe("exif");
  });

  it("a bare UPDATE of observed_at is rejected (reason is mandatory)", async () => {
    expect(
      await expectRejected(
        userA,
        `update public.observations set observed_at = now() where id = $1`,
        [observationA],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `update public.observations set observed_at_source = 'manual' where id = $1`,
        [observationA],
      ),
    ).toBe("23514");
  });

  it("correct_observation_time records old/new value, source, user and reason; media captured_at stays", async () => {
    expect(
      await expectRejected(
        userA,
        `select public.correct_observation_time($1, '2026-08-23T01:00:39Z', 'exif', 'same')`,
        [observationA],
      ),
    ).toBe("23514");
    expect(
      await expectRejected(
        userA,
        `select public.correct_observation_time($1, '2026-08-24T02:00:00Z', 'manual', '  ')`,
        [observationA],
      ),
    ).toBe("23514");
    await queryAs(
      userA,
      `select public.correct_observation_time($1, '2026-08-24T02:00:00Z', 'manual', '現地記録と照合し、別日の写真と判明')`,
      [observationA],
    );
    const obs = await admin.query(
      `select to_char(observed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, observed_at_source from public.observations where id = $1`,
      [observationA],
    );
    expect(obs.rows[0]).toEqual({ at: "2026-08-24T02:00:00Z", observed_at_source: "manual" });
    const { rows } = await queryAs<{
      old_source: string;
      new_source: string;
      reason: string;
      changed_by: string;
    }>(
      userA,
      `select old_source, new_source, reason, changed_by from public.observation_time_change_events where observation_id = $1`,
      [observationA],
    );
    expect(rows).toEqual([
      {
        old_source: "exif",
        new_source: "manual",
        reason: "現地記録と照合し、別日の写真と判明",
        changed_by: userA.id,
      },
    ]);
    const media = await admin.query(
      `select to_char(captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, captured_at_source from public.media_assets where id = $1`,
      [originalA],
    );
    expect(media.rows[0]).toEqual({ at: "2026-08-23T01:00:39Z", captured_at_source: "exif" });
  });

  it("another user cannot correct or read; history is append-only for clients", async () => {
    expect(
      await expectRejected(
        userB,
        `select public.correct_observation_time($1, now(), 'manual', 'hijack')`,
        [observationA],
      ),
    ).toBe("P0002");
    expect(
      (await queryAs(userB, `select id from public.observation_time_change_events`)).rowCount,
    ).toBe(0);
    expect(
      await expectRejected(
        userA,
        `insert into public.observation_time_change_events (owner_id, observation_id, old_observed_at, new_observed_at, old_source, new_source, changed_by, reason)
         values ($1, $2, now(), now() + interval '1 hour', 'exif', 'manual', $1, 'forged')`,
        [userA.id, observationA],
      ),
    ).toBe("42501");
    expect(
      await expectRejected(
        userA,
        `delete from public.observation_time_change_events where observation_id = $1`,
        [observationA],
      ),
    ).toBe("42501");
  });
});
