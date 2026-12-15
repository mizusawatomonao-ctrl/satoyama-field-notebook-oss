import { Pool, type PoolClient } from "pg";
import { claims, mediaFixture, type Actor } from "./m3-media";
import { admin as legacyAdmin, closeDb as closeLegacyDb, deleteTestUsers } from "../rls/db";
import { DATABASE_URL } from "../rls/config";

// The Supabase postgres fixture owner cannot SET a newly-created server role.
// Only M4 uses this optional administrative connection; existing owner-sensitive
// fixtures/cleanup keep their postgres pool. No role membership is changed.
const m4DatabaseUrl = process.env.RLS_M4_DATABASE_URL;
if (m4DatabaseUrl) {
  const target = new URL(m4DatabaseUrl),
    legacy = new URL(DATABASE_URL);
  if (
    !/^(localhost|127\.0\.0\.1)$/.test(target.hostname) ||
    target.hostname !== legacy.hostname ||
    target.port !== legacy.port ||
    target.pathname !== legacy.pathname
  ) {
    throw new Error("M4 fixture administration requires the same isolated loopback test database");
  }
}
export const admin = m4DatabaseUrl
  ? new Pool({ connectionString: m4DatabaseUrl, max: 4 })
  : legacyAdmin;
export async function closeDb() {
  if (admin !== legacyAdmin) await admin.end();
  await closeLegacyDb();
}

// Fixed synthetic verified-credential expiry, not a production token TTL.
export const resolveSql =
  "select private.resolve_media_delivery($1,$2,$3,$4,$5,'2099-01-01'::timestamptz) payload";
export const originalSql =
  "select private.authorize_original_media_delivery($1,$2,$3,'2099-01-01'::timestamptz) payload";
export const derivativeSql =
  "select private.authorize_derivative_media_delivery($1,$2,$3,'2099-01-01'::timestamptz) payload";
export type DeliveryFixture = Awaited<ReturnType<typeof deliveryFixture>>;

export async function deliveryFixture(
  db: PoolClient,
  supplied?: Parameters<typeof mediaFixture>[1],
) {
  const f = await mediaFixture(db, supplied);
  const objects: Record<string, string> = {};
  for (const media of [...Object.values(f.mediaByActor), ...f.own.slice(1)]) {
    const object = (
      await db.query(
        "insert into private.protected_media_objects(media_asset_id,object_class) values($1,'original') returning id",
        [media],
      )
    ).rows[0].id as string;
    objects[media] = object;
    await db.query(
      `insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
       select $1,storage_bucket,storage_path from public.media_assets where id=$2`,
      [object, media],
    );
  }
  const derivative = (
    await db.query(
      `insert into private.protected_media_objects(media_asset_id,object_class,derivative_kind,profile_version)
     values($1,'derivative','preview',1) returning id`,
      [f.own[0]],
    )
  ).rows[0].id as string;
  await db.query(
    `insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
     select $1,ma.storage_bucket,d.storage_path from public.media_assets ma
     join public.media_derivatives d on d.media_asset_id=ma.id where ma.id=$2`,
    [derivative, f.own[0]],
  );
  return { ...f, objects, derivative };
}

export async function server(db: PoolClient) {
  await db.query("reset role");
  await db.query("set local role media_delivery_server");
}
export async function user(db: PoolClient, actor: Actor) {
  await db.query("reset role");
  await claims(db, actor);
  await db.query("set local role authenticated");
}
export async function resolve(
  db: PoolClient,
  f: DeliveryFixture,
  actor = f.actors.creator,
  media = f.own[0],
  objectClass = "original",
  version: number | null = null,
) {
  await server(db);
  return (await db.query(resolveSql, [actor.id, false, media, objectClass, version])).rows[0]
    .payload as {
    request_id: string;
    storage_bucket: string;
    storage_path: string;
  };
}
export async function final(db: PoolClient, request: string, actor: Actor, original = true) {
  await server(db);
  return (await db.query(original ? originalSql : derivativeSql, [request, actor.id, false]))
    .rows[0].payload as {
    request_id: string;
    authorized_at: string;
  };
}
export async function denied(db: PoolClient, sql: string, args: unknown[]) {
  await db.query("savepoint denied");
  try {
    await expectDenied(db.query(sql, args));
  } finally {
    await db.query("rollback to savepoint denied");
  }
}
// Keep assertions in tests; this helper provides one exact expected denial code.
async function expectDenied(pending: Promise<unknown>) {
  try {
    await pending;
  } catch (error) {
    if ((error as { code?: string }).code === "42501") return;
    throw error;
  }
  throw new Error("expected permission denial");
}
export async function trusted(db: PoolClient, sql: string, args: unknown[] = []) {
  await db.query("reset role");
  await db.query("set local session_replication_role='replica'");
  await db.query(sql, args);
  await db.query("set local session_replication_role='origin'");
}
export async function rollback(run: (db: PoolClient, f: DeliveryFixture) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db, await deliveryFixture(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
export async function committed(
  run: (f: DeliveryFixture) => Promise<void>,
  supplied?: Parameters<typeof mediaFixture>[1],
) {
  const db = await admin.connect();
  let f: DeliveryFixture | undefined;
  try {
    await db.query("begin");
    f = await deliveryFixture(db, supplied);
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
  try {
    await run(f);
  } finally {
    // Fixture creation already rejects non-loopback databases. Teardown touches
    // only this fixture's IDs, with append-only guards disabled locally.
    const cleanup = await admin.connect();
    const media = [...Object.values(f.mediaByActor), ...f.own.slice(1)];
    try {
      await cleanup.query("begin");
      await cleanup.query("set local session_replication_role='replica'");
      await cleanup.query(
        "delete from private.media_original_release_events where media_asset_id=any($1::uuid[])",
        [media],
      );
      await cleanup.query(
        "delete from private.media_delivery_preparations where media_asset_id=any($1::uuid[])",
        [media],
      );
      await cleanup.query(
        `delete from private.protected_media_object_keys where protected_media_object_id in
        (select id from private.protected_media_objects where media_asset_id=any($1::uuid[]))`,
        [media],
      );
      await cleanup.query(
        "delete from private.protected_media_objects where media_asset_id=any($1::uuid[])",
        [media],
      );
      await cleanup.query(
        "delete from private.media_creator_attributions where media_asset_id=any($1::uuid[])",
        [media],
      );
      await cleanup.query("commit");
    } finally {
      await cleanup.query("rollback");
      cleanup.release();
    }
    await deleteTestUsers(Object.values(f.actors));
  }
}
