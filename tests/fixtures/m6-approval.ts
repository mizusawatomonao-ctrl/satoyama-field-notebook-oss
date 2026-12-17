import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { buildInventory, collectInventory } from "../../src/lib/m6-inventory/inventory";
import { buildProvisionalManifests } from "../../src/lib/m6-inventory/manifest";
import { manifestIndex } from "../../src/lib/m6-inventory/byte-verification";

/** Disposable DB only. Users, initial administrator/steward and historical v1
 * records are synthetic setup, not evidence of production operator approval.
 * Target Program/Site grants and their provenance use existing real RPCs.
 */
export async function m6ApprovalFixture(
  db: PoolClient,
  options: {
    accounts?: { owner: string; grantor: string };
    originals?: Buffer[];
    storageKey?: (owner: string, media: string, index: number) => string;
    video?: { index: number; bytes: Buffer };
    upload?: (key: string, bytes: Buffer, mimeType: string) => Promise<void>;
    derivative?: { bytes: Buffer; width: number; height: number };
    textOnlyArchive?: boolean;
    omitCrossSurveyCorrection?: boolean;
    emptyDisposalObservations?: number;
  } = {},
) {
  const owner = options.accounts?.owner ?? randomUUID(),
    grantor = options.accounts?.grantor ?? randomUUID();
  const uploads: { key: string; bytes: Buffer; mimeType: string }[] = [];
  await db.query("begin");
  try {
    for (const id of options.accounts ? [] : [owner, grantor])
      await db.query(
        `insert into auth.users
      (id,email,email_confirmed_at,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
      values($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
        [id, `m6-writer-${id}@test.local`],
      );
    const ownerParticipant = (
      await db.query("select id from public.participants where legacy_profile_id=$1", [owner])
    ).rows[0].id;
    const grantorParticipant = (
      await db.query("select id from public.participants where legacy_profile_id=$1", [grantor])
    ).rows[0].id;
    const claims = async (id: string) =>
      db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: id, role: "authenticated", is_anonymous: false }),
      ]);
    await claims(owner);
    const context = (
      await db.query("select * from public.ensure_device_installation_context($1)", [randomUUID()])
    ).rows[0];
    // PostgREST serializes this safe fixture epoch as a JSON number, whereas
    // node-postgres returns bigint columns as strings by default.
    context.binding_epoch = Number(context.binding_epoch);
    const site = randomUUID();
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `insert into public.global_administrators(participant_id,grant_reason)
      values($1,'synthetic fixture root')`,
      [grantorParticipant],
    );
    await db.query(
      `insert into public.sites(id,owner_id,name,authz_version,creator_participant_id)
      values($1,$2,'synthetic first Survey site',2,$3)`,
      [site, grantor, grantorParticipant],
    );
    await db.query(
      `insert into public.site_roles(site_id,participant_id,role,generation,granted_by_participant_id,grant_reason)
      values($1,$2,'steward',1,$2,'synthetic root')`,
      [site, grantorParticipant],
    );
    await db.query("set local session_replication_role='origin'");
    await claims(grantor);
    const program = (
      await db.query(
        "select public.create_program('M6 synthetic target','synthetic fixture',null) id",
      )
    ).rows[0].id;
    await db.query(
      "select public.grant_program_leader($1,$2,null,'synthetic distinct grantor',null)",
      [program, ownerParticipant],
    );
    await db.query(
      "select public.grant_site_role($1,$2,'steward',null,'synthetic distinct grantor',null)",
      [site, ownerParticipant],
    );
    await claims(owner);
    const surveys = Array.from({ length: 8 }, () => randomUUID());
    const survey = surveys[0];
    const disposalSurvey = surveys[2];
    const observations = Array.from({ length: 3 }, () => randomUUID());
    const media = Array.from({ length: 4 }, () => randomUUID());
    await db.query("set local session_replication_role='replica'");
    for (const id of surveys)
      await db.query(
        `insert into public.surveys
      (id,owner_id,observer_id,site_id,creator_participant_id,started_at,ended_at,updated_at)
      values($1,$2,$2,$3,$4,'2026-10-01T00:00:00Z','2026-10-01T01:00:00Z','2026-10-01T01:00:00.123456Z')`,
        [id, owner, site, ownerParticipant],
      );
    for (const [i, id] of observations.entries())
      await db.query(
        `insert into public.observations
      (id,owner_id,observer_id,survey_id,creator_participant_id,observed_at,notes,archived_at)
      values($1,$2,$2,$3,$4,'2026-10-01T00:10:00Z','synthetic retained science',$5)`,
        [id, owner, survey, ownerParticipant, i === 2 ? "2026-10-01T01:00:00Z" : null],
      );
    const emptyDisposalObservations = Array.from(
      { length: options.emptyDisposalObservations ?? 0 },
      () => ({ id: randomUUID(), clientId: randomUUID() }),
    );
    for (const [index, { id, clientId }] of emptyDisposalObservations.entries())
      await db.query(
        `insert into public.observations
          (id,owner_id,observer_id,survey_id,creator_participant_id,client_sync_id,observed_at,observed_at_source,notes)
          values($1,$2,$2,$3,$4,$5,'2026-10-01T00:10:00Z',$6,'synthetic text-only disposal')`,
        [id, owner, disposalSurvey, ownerParticipant, clientId, index === 0 ? "manual" : "unknown"],
      );
    if (emptyDisposalObservations.length)
      await db.query(
        `insert into public.observation_time_change_events
          (owner_id,observation_id,changed_by,old_observed_at,new_observed_at,old_source,new_source,reason)
          values($1,$2,$1,'2026-10-01T00:09:00Z','2026-10-01T00:10:00Z','unknown','manual','synthetic correction')`,
        [owner, emptyDisposalObservations[0].id],
      );
    for (const [i, id] of media.entries()) {
      const video = options.video?.index === i ? options.video : undefined;
      const bytes =
        video?.bytes ?? options.originals?.[i] ?? Buffer.from(`synthetic-original-${i}`);
      const mime = video ? "video/mp4" : options.originals ? "image/png" : "image/jpeg";
      const key = options.storageKey?.(owner, id, i) ?? `${owner}/合成 原本 e\u0301 %2F/${id}.jpg`;
      await db.query(
        `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,
        storage_bucket,storage_path,mime_type,file_size_bytes,checksum_sha256,upload_status,uploaded_at)
        values($1,$2,$3,$4,$9,'media',$5,$8,$6,$7,'uploaded','2026-10-01T00:30:00Z')`,
        [
          id,
          owner,
          observations[i % (options.textOnlyArchive ? 2 : 3)],
          randomUUID(),
          key,
          bytes.length,
          createHash("sha256").update(bytes).digest("hex"),
          mime,
          video ? "video" : "image",
        ],
      );
      if (options.upload) uploads.push({ key, bytes, mimeType: mime });
      else
        await db.query(
          "insert into storage.objects(bucket_id,name,metadata) values('media',$1,$2::jsonb)",
          [key, JSON.stringify({ size: bytes.length })],
        );
    }
    let derivativeExpectation;
    if (options.derivative) {
      const { bytes, width, height } = options.derivative;
      derivativeExpectation = {
        media_id: media[0],
        derivative_kind: "preview" as const,
        profile_version: 1,
        bucket: "media",
        key: `${owner}/synthetic-derivatives/${media[0]}-preview-v1.webp`,
        expected_byte_size: bytes.length,
        expected_sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      await db.query(
        `insert into public.media_derivatives
        (media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
        values($1,'preview',1,$2,'image/webp',$3,$4,$5)`,
        [media[0], derivativeExpectation.key, width, height, bytes.length],
      );
      if (options.upload)
        uploads.push({ key: derivativeExpectation.key, bytes, mimeType: "image/webp" });
      else
        await db.query(
          "insert into storage.objects(bucket_id,name,metadata) values('media',$1,$2::jsonb)",
          [derivativeExpectation.key, JSON.stringify({ size: bytes.length })],
        );
    }
    if (!options.omitCrossSurveyCorrection)
      await db.query(
        `insert into public.observation_survey_change_events
      (observation_id,owner_id,old_survey_id,new_survey_id,changed_by,changed_at,reason,request_id)
      values($1,$2,$3,$4,$2,'2026-10-01T00:20:00Z','synthetic cross-Survey correction',$5)`,
        [observations[0], owner, surveys[1], survey, randomUUID()],
      );
    await db.query(
      `insert into public.v1_archive_state_events
      (entity_kind,survey_id,observation_id,old_archived_at,new_archived_at,changed_by,changed_at,reason,request_id)
      values('observation',$1,$2,null,'2026-10-01T01:00:00Z',$3,'2026-10-01T01:00:00Z','synthetic archive',$4)`,
      [survey, observations[2], owner, randomUUID()],
    );
    await db.query("set local session_replication_role='origin'");
    await db.query("commit");
    for (const { key, bytes, mimeType } of uploads) await options.upload!(key, bytes, mimeType);
    const inventory = buildInventory(await collectInventory(db), "6b0d89b", "local-synthetic-only");
    const manifests = buildProvisionalManifests(inventory);
    const selected = manifests.find((m) => m.manifest.target.survey_id === survey)!;
    const source = selected.manifest.records.surveys![0];
    const target = {
      consent: "approve_this_survey_only",
      operation_id: randomUUID(),
      approval_revision: 1,
      survey_id: survey,
      intended_program_id: program,
      site_id: site,
      source_survey_updated_at: String(source.updated_at).replace(" ", "T"),
      site_role_generation: 1,
      intended_manifest_revision: 9,
      manifest_format_version: selected.manifest.format_version,
      manifest_digest_sha256: selected.manifest_digest_sha256,
    };
    return {
      owner,
      grantor,
      ownerParticipant,
      grantorParticipant,
      context,
      target,
      observations,
      emptyDisposalObservations,
      disposalSurvey,
      media,
      material: { inventory, manifests, index: manifestIndex(manifests) },
      derivativeExpectation,
      reference: {
        survey_id: survey,
        manifest_format_version: selected.manifest.format_version,
        manifest_digest_sha256: selected.manifest_digest_sha256,
        source_survey: source,
      },
    };
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}
