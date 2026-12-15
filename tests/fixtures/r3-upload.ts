import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { claims, mediaFixture } from "./m3-media";

export const originalBytes = Buffer.from("R3-U1 synthetic original: preserve these bytes.\n");
export const originalDigest = createHash("sha256").update(originalBytes).digest("hex");

/** Trusted, loopback-only synthetic fixture; never an application issuer. */
export async function uploadFixture(db: PoolClient, supplied?: Parameters<typeof mediaFixture>[1]) {
  const f = await mediaFixture(db, supplied);
  await db.query("set local session_replication_role='replica'");
  await db.query("update public.sites set authz_version=2 where id=$1", [f.site]);
  await db.query("set local session_replication_role='origin'");
  await claims(db, f.actors.creator);
  const binding = (
    await db.query(
      "select id,binding_epoch from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null",
      [f.actors.creator.id],
    )
  ).rows[0];
  async function reserve(overrides: Record<string, unknown> = {}) {
    const id = randomUUID();
    const row = {
      id,
      operation_id: randomUUID(),
      storage_bucket: "v2-media",
      storage_path: `${f.actors.creator.id}/native-v2/${id}`,
      observation_id: f.observation,
      survey_id: f.survey,
      participant_id: f.actors.creator.participant,
      auth_subject: f.actors.creator.id,
      binding_id: binding.id as string,
      binding_epoch: binding.binding_epoch as string,
      membership_generation: 1,
      expected_size_bytes: originalBytes.length,
      expected_mime_type: "image/jpeg",
      expected_sha256: originalDigest,
      ...overrides,
    };
    const allowed = new Set([
      "id",
      "operation_id",
      "storage_bucket",
      "storage_path",
      "observation_id",
      "survey_id",
      "participant_id",
      "auth_subject",
      "binding_id",
      "binding_epoch",
      "membership_generation",
      "expected_size_bytes",
      "expected_mime_type",
      "expected_sha256",
      "state",
      "revoked_at",
    ]);
    const keys = Object.keys(row);
    if (keys.some((key) => !allowed.has(key))) throw new Error("invalid fixture column");
    await db.query(
      `insert into private.media_upload_reservations(${keys.join(",")},expires_at)
       values(${keys.map((_, i) => `$${i + 1}`).join(",")},clock_timestamp()+interval '30 minutes')`,
      Object.values(row),
    );
    return row;
  }
  return { ...f, binding, reserve, reservation: await reserve() };
}

export type UploadFixture = Awaited<ReturnType<typeof uploadFixture>>;

/** Seed future finalized evidence only in a trusted synthetic local fixture. */
export async function nativeMetadataFixture(db: PoolClient, f: UploadFixture, finalized = true) {
  const media = randomUUID();
  await db.query("set local session_replication_role='replica'");
  if (finalized)
    await db.query("update private.media_upload_reservations set state='finalized' where id=$1", [
      f.reservation.id,
    ]);
  await db.query(
    `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,
      storage_bucket,storage_path,mime_type,file_size_bytes,checksum_sha256,upload_status,uploaded_at)
     values($1,$2,$3,$4,'image','v2-media',$5,'image/jpeg',$6,$7,'uploaded',now())`,
    [
      media,
      f.actors.creator.id,
      f.observation,
      randomUUID(),
      f.reservation.storage_path,
      originalBytes.length,
      originalDigest,
    ],
  );
  await db.query("set local session_replication_role='origin'");
  return media;
}
