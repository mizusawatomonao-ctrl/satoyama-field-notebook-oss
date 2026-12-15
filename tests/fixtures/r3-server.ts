import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { admin } from "./m4-delivery";
import { DATABASE_URL } from "../rls/config";
import { createUploadDb } from "../../src/lib/media/native-v2/db";
import type { FinalizationFixture } from "./r3-finalization";
import { deleteTestUsers } from "../rls/db";

/** A rejected sibling must not outlive the fixture's mocks, files or DB rows. */
export async function allFixtureRequests<T>(requests: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(requests);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** Disposable loopback login only. Production route always requires verified TLS. */
export async function dedicatedUploadCaller() {
  const role = `r3u2_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID();
  const url = new URL(process.env.RLS_M4_DATABASE_URL ?? DATABASE_URL);
  if (!["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("loopback required");
  url.username = role;
  url.password = password;
  url.search = "";
  await admin.query(
    `create role ${role} login noinherit password '${password}'; grant media_upload_server to ${role}`,
  );
  const config = { connectionString: url.toString() };
  return {
    role,
    config,
    db: createUploadDb(config),
    client: () => new Client(config),
    close: () => admin.query(`drop role ${role}`),
  };
}
export async function cleanupFinalizationFixture(f: FinalizationFixture) {
  const db = await admin.connect();
  const ids = Object.values(f.actors).map((a) => a.id),
    participants = Object.values(f.actors).map((a) => a.participant);
  try {
    await db.query("begin");
    await db.query("set local session_replication_role='replica'");
    // Raw SQL concurrency fixtures have no backing file. Stack tests remove
    // their real files through the Storage API before reaching this teardown.
    await db.query(
      "delete from storage.objects where bucket_id='v2-media' and split_part(name,'/',1)=any($1::text[])",
      [ids],
    );
    await db.query("delete from private.media_original_release_events where observation_id=$1", [
      f.observation,
    ]);
    await db.query("delete from private.media_delivery_preparations where observation_id=$1", [
      f.observation,
    ]);
    await db.query(
      "delete from private.media_upload_receipts where reservation_id in (select id from private.media_upload_reservations where auth_subject=any($1::uuid[]))",
      [ids],
    );
    await db.query(
      "delete from private.protected_media_object_keys where protected_media_object_id in (select id from private.protected_media_objects where media_asset_id in (select id from public.media_assets where observation_id=$1))",
      [f.observation],
    );
    await db.query(
      "delete from private.protected_media_objects where media_asset_id in (select id from public.media_assets where observation_id=$1)",
      [f.observation],
    );
    await db.query(
      "delete from private.media_creator_attributions where participant_id=any($1::uuid[])",
      [participants],
    );
    await db.query(
      "delete from private.media_upload_reservations where auth_subject=any($1::uuid[])",
      [ids],
    );
    const remaining = await db.query(
      `select 1 from private.media_upload_reservations r
       join public.participant_auth_bindings b on b.id=r.binding_id
       where b.participant_id=any($1::uuid[]) limit 1`,
      [participants],
    );
    if (remaining.rowCount) throw new Error("fixture reservations still reference its bindings");
    await db.query("commit");
  } catch (e) {
    await db.query("rollback");
    throw e;
  } finally {
    db.release();
  }
  await deleteTestUsers(Object.values(f.actors));
}
