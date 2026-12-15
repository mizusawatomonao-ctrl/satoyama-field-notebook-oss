import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { DATABASE_URL } from "../rls/config";
import type { TestUser } from "../rls/db";

export const labels = [
  "creator",
  "other",
  "viewer",
  "leader",
  "siteViewer",
  "siteSteward",
  "administrator",
  "outsider",
  "expired",
  "revoked",
  "scheduled",
  "legacyOwner",
] as const;
export type Label = (typeof labels)[number];
export type Actor = TestUser & { participant: string };
export async function claims(db: PoolClient, actor: TestUser | null) {
  await db.query("select set_config('request.jwt.claims',$1,true)", [
    JSON.stringify(
      actor ? { sub: actor.id, role: "authenticated", is_anonymous: false } : { role: "anon" },
    ),
  ]);
}
// Trusted synthetic setup only, never an application write surface. RLS callers
// roll this transaction back; HTTP callers commit locally and remove it afterward.
export async function mediaFixture(db: PoolClient, supplied?: Partial<Record<Label, TestUser>>) {
  if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(DATABASE_URL).hostname))
    throw new Error("M3 fixture requires a local database");
  const actors = {} as Record<Label, Actor>;
  for (const label of labels) {
    const user = supplied?.[label] ?? {
      id: randomUUID(),
      email: `m3-${label}-${randomUUID()}@rls-test.local`,
    };
    if (!supplied?.[label])
      await db.query(
        `insert into auth.users(id,email,email_confirmed_at,is_anonymous,
      raw_user_meta_data,raw_app_meta_data,aud,role) values($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
        [user.id, user.email],
      );
    const participant = (
      await db.query("select id from public.participants where legacy_profile_id=$1", [user.id])
    ).rows[0].id;
    actors[label] = { ...user, participant };
  }
  const creator = actors.creator;
  await claims(db, creator);
  const site = (
    await db.query("insert into public.sites(name) values('M3 synthetic') returning id")
  ).rows[0].id as string;
  const surveyIds: string[] = [];
  // Historical v1 rows are synthetic SETUP, never an ordinary write assertion.
  // Restore every guard before exercising M3/M4/R3 on the current schema.
  await db.query("set local session_replication_role='replica'");
  for (let i = 0; i < 3; i++)
    surveyIds.push(
      (
        await db.query(
          "insert into public.surveys(site_id,creator_participant_id) values($1,$2) returning id",
          [site, creator.participant],
        )
      ).rows[0].id,
    );
  const [survey, second, legacy] = surveyIds;
  const observation = (
    await db.query(
      "insert into public.observations(survey_id,creator_participant_id) values($1,$2) returning id",
      [survey, creator.participant],
    )
  ).rows[0].id as string;
  const legacyObservation = (
    await db.query(
      "insert into public.observations(survey_id,creator_participant_id) values($1,$2) returning id",
      [legacy, creator.participant],
    )
  ).rows[0].id as string;
  await db.query("set local session_replication_role='origin'");
  const program = (
    await db.query(
      "insert into public.programs(name,created_by_participant_id) values('M3 synthetic',$1) returning id",
      [creator.participant],
    )
  ).rows[0].id as string;
  const own: string[] = [],
    mediaByActor = {} as Record<Label, string>;
  const secrets = [
    creator.id,
    creator.participant,
    site,
    program,
    survey,
    randomUUID(),
    "M3_PRIVATE_FILENAME.jpg",
    "cd".repeat(32),
    "M3_PRIVATE_EXIF",
    "M3_PRIVATE_DERIVATIVE",
  ];
  // Bypass existing v2 write guards only in trusted fixture setup. Re-enable all
  // guards before M1 attribution insert, so its mapping validation runs normally.
  await db.query("set local session_replication_role='replica'");
  await db.query(
    "update public.surveys set authz_version=2,program_id=$1 where id=any($2::uuid[])",
    [program, [survey, second]],
  );
  for (const label of labels) {
    const actor = actors[label];
    const id = randomUUID();
    mediaByActor[label] = id;
    const path = `${actor.id}/M3_PRIVATE_PATH/${id}`;
    secrets.push(actor.id, actor.participant, path);
    await db.query(
      `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,
      storage_path,mime_type,file_size_bytes,original_filename,checksum_sha256)
      values($1,$2,$3,$4,'image',$5,'image/jpeg',123,'M3_PRIVATE_FILENAME.jpg',$6)`,
      [id, actor.id, observation, randomUUID(), path, "cd".repeat(32)],
    );
    if (label === "creator") own.push(id);
    if (
      ["creator", "other", "viewer", "expired", "revoked", "scheduled", "legacyOwner"].includes(
        label,
      )
    ) {
      await db.query(
        `insert into public.session_memberships(survey_id,participant_id,role,generation,granted_by_participant_id,grant_reason)
        values($1,$2,$3,1,$4,'fixture')`,
        [
          survey,
          actor.participant,
          label === "viewer" ? "viewer" : "contributor",
          creator.participant,
        ],
      );
    }
  }
  // Equal display order and timestamps exercise the UUID tie breaker too.
  for (let i = 0; i < 3; i++) {
    const id = randomUUID();
    own.push(id);
    await db.query(
      `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,media_role,
      storage_path,mime_type,file_size_bytes,display_order,created_at) values($1,$2,$3,$4,$5,$6,$7,'image/jpeg',123,$8,'2000-01-01')`,
      [
        id,
        creator.id,
        observation,
        randomUUID(),
        i === 0 ? "video" : "image",
        i === 0 ? "supporting_evidence" : "original",
        `${creator.id}/M3_PRIVATE_PATH/${id}`,
        i === 0 ? 2 : -1,
      ],
    );
  }
  await db.query(
    `insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
    values($1,'preview',1,'M3_PRIVATE_DERIVATIVE','image/webp',10,10,50)`,
    [own[0]],
  );
  await db.query(
    `insert into public.media_metadata_extractions(owner_id,media_asset_id,extractor,extractor_version,gps_latitude,gps_longitude,raw_tags)
    values($1,$2,'fixture','1',35,139,'{"EXIF":"M3_PRIVATE_EXIF"}')`,
    [creator.id, own[0]],
  );
  await db.query(
    `update public.session_memberships set valid_from='2000-01-01',valid_until='2000-01-02' where survey_id=$1 and participant_id=$2`,
    [survey, actors.expired.participant],
  );
  await db.query(
    `update public.session_memberships set valid_from='2099-01-01' where survey_id=$1 and participant_id=$2`,
    [survey, actors.scheduled.participant],
  );
  await db.query(
    `update public.session_memberships set status='revoked',revoked_at=now(),revoked_by_participant_id=$3,revoke_reason='fixture' where survey_id=$1 and participant_id=$2`,
    [survey, actors.revoked.participant, creator.participant],
  );
  await db.query(
    `insert into public.program_roles(program_id,participant_id,granted_by_participant_id,grant_reason) values($1,$2,$3,'fixture')`,
    [program, actors.leader.participant, creator.participant],
  );
  for (const label of ["siteViewer", "siteSteward"] as const)
    await db.query(
      `insert into public.site_roles(site_id,participant_id,role,generation,granted_by_participant_id,grant_reason) values($1,$2,$3,1,$4,'fixture')`,
      [
        site,
        actors[label].participant,
        label === "siteViewer" ? "viewer" : "steward",
        creator.participant,
      ],
    );
  await db.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [actors.administrator.participant],
  );
  await db.query("set local session_replication_role='origin'");
  for (const label of labels.filter((l) => !["other", "legacyOwner"].includes(l))) {
    await db.query(
      `insert into private.media_creator_attributions(media_asset_id,participant_id,source_kind,source_legacy_owner_id)
      values($1,$2,'legacy_owner_mapping',$3)`,
      [mediaByActor[label], actors[label].participant, actors[label].id],
    );
  }
  for (const id of own.slice(1))
    await db.query(
      `insert into private.media_creator_attributions(media_asset_id,participant_id,source_kind,source_legacy_owner_id) values($1,$2,'legacy_owner_mapping',$3)`,
      [id, creator.participant, creator.id],
    );
  const expected = (
    await db.query(
      `select id media_asset_id,observation_id,media_type,media_role,display_order from public.media_assets where id=any($1::uuid[]) order by display_order,created_at,id`,
      [own],
    )
  ).rows;
  return {
    actors,
    site,
    survey,
    second,
    legacy,
    observation,
    legacyObservation,
    program,
    own,
    mediaByActor,
    secrets,
    expected,
  };
}
