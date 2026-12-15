import { randomUUID } from "node:crypto";
import { Pool, Client, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createTestDeleteDb } from "../../src/lib/test-delete/server";
import { originalDigest, originalBytes } from "../fixtures/r3-upload";
import { DATABASE_URL } from "../rls/config";
import { claims, mediaFixture, labels, type Label } from "../fixtures/m3-media";
import { originalSql, resolveSql } from "../fixtures/m4-delivery";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createUploadIdentityVerifier } from "../../src/lib/media/native-v2/identity";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";
import type { TestUser } from "../rls/db";

const admin = new Pool({ connectionString: process.env.RLS_M4_DATABASE_URL ?? DATABASE_URL });
const login = `delete_test_${randomUUID().replaceAll("-", "")}`;
const password = randomUUID();
function dedicatedConfig() {
  const url = new URL(DATABASE_URL);
  url.username = login;
  url.password = password;
  url.search = "";
  return { connectionString: url.toString() };
}
const requestSql =
  "select private.test_delete_request_or_inspect($1,$2,$3,$4,$5,$6,$7,$8,$9) payload";
const extendedBundleSql = "select private.test_delete_bundle_ui($1,$2,$3,$4,$5,$6,$7,$8) payload";

beforeAll(async () => {
  await admin.query(
    `create role ${login} login noinherit password '${password}'; grant test_delete_server to ${login}`,
  );
});
afterAll(async () => {
  await admin.query(`drop role ${login}`);
  await admin.end();
});

async function fixture(db: PoolClient, supplied?: Parameters<typeof mediaFixture>[1]) {
  const f = await mediaFixture(db, supplied);
  // M3's rollback-only fixture has one fixed globally unique derivative path.
  // This suite also commits for transport/concurrency tests, so isolate its path.
  await db.query("set local session_replication_role='replica'");
  await db.query("update public.media_derivatives set storage_path=$1 where media_asset_id=$2", [
    randomUUID(),
    f.own[0],
  ]);
  await db.query("set local session_replication_role='origin'");
  await claims(db, f.actors.creator);
  const context = (
    await db.query("select * from public.ensure_device_installation_context($1)", [randomUUID()])
  ).rows[0];
  const binding = JSON.stringify([
    context.installation_id,
    context.auth_context_id,
    context.participant_id,
    context.binding_id,
    Number(context.binding_epoch),
    context.auth_kind,
  ]);
  const session = randomUUID(),
    observation = randomUUID(),
    sync = randomUUID();
  await db.query("insert into auth.sessions(id,user_id) values($1,$2)", [
    session,
    f.actors.creator.id,
  ]);
  await db.query("set local session_replication_role='replica'");
  await db.query("update public.sites set authz_version=2 where id=$1", [f.site]);
  await db.query(
    "insert into public.observations(id,survey_id,creator_participant_id,client_sync_id) values($1,$2,$3,$4)",
    [observation, f.survey, f.actors.creator.participant, sync],
  );
  await db.query(
    `insert into private.official_survey_create_operations(creator_participant_id,operation_id,survey_id,
    program_id,site_id,requested_start_mode,effective_started_at,effective_time_zone,created_at)
    values($1,$2,$3,$4,$5,'server_time',now(),'Asia/Tokyo',now()-interval '1 second')`,
    [f.actors.creator.participant, randomUUID(), f.survey, f.program, f.site],
  );
  await db.query("set local session_replication_role='origin'");
  const scope = (
    await db.query(
      `insert into private.test_delete_scopes(auth_subject,participant_id,survey_id,stage,
    created_from,created_until,lineage,review_sha256,reviewed_at,scientific_nonadoption_confirmed,
    external_use_review_complete,enabled) values($1,$2,$3,'T0',now()-interval '1 day',now()+interval '1 day',
    'official_operation',$4,now(),true,true,true) returning id`,
      [f.actors.creator.id, f.actors.creator.participant, f.survey, "ab".repeat(32)],
    )
  ).rows[0].id;
  const args = [
    f.actors.creator.id,
    "2099-01-01T00:00:00Z",
    binding,
    session,
    scope,
    observation,
    randomUUID(),
    null,
    true,
  ];
  return { ...f, observation, sync, scope, binding, session, args };
}
async function caller(db: PoolClient) {
  await db.query(`set session authorization ${login}`);
  await db.query("set local role test_delete_server");
}
async function owner(db: PoolClient) {
  await db.query("reset session authorization; reset role");
}
async function checked(db: PoolClient, args: unknown[]) {
  return (await db.query(requestSql, args)).rows[0].payload;
}
async function rejected(db: PoolClient, sql: string, args: unknown[] = []) {
  await db.query("savepoint denied");
  await expect(db.query(sql, args)).rejects.toThrow();
  await db.query("rollback to savepoint denied");
}
async function isolated(
  run: (db: PoolClient, f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    const f = await fixture(db);
    await run(db, f);
  } finally {
    await db.query("rollback");
    await owner(db);
    db.release();
  }
}
async function accepted(db: PoolClient, f: Awaited<ReturnType<typeof fixture>>) {
  await caller(db);
  const preview = await checked(db, f.args);
  return checked(db, [...f.args.slice(0, 7), preview, false]);
}

test.each(["archive", "end"] as const)(
  "v2 native empty %s disposal uses one atomic job and preserves the old executor boundary",
  (mode) =>
    isolated(async (db, f) => {
      await db.query("set local session_replication_role='replica'");
      if (mode === "archive")
        await db.query("update public.observations set archived_at=clock_timestamp() where id=$1", [
          f.observation,
        ]);
      else
        await db.query("update public.surveys set ended_at=clock_timestamp() where id=$1", [
          f.survey,
        ]);
      await db.query("set local session_replication_role='origin'");
      await db.query(
        `insert into public.place_change_events(owner_id,entity_type,observation_id,new_site_id,changed_by,reason)
         values($1,'observation',$2,$3,$1,'synthetic own correction')`,
        [f.actors.creator.id, f.observation, f.site],
      );
      await caller(db);
      const id = String(f.args[6]);
      const options = { protocolVersion: 2, allowExtended: true, showHistory: true };
      const invoke = async (
        action: string,
        value: unknown = options,
        requestId = id,
        observationId = f.observation,
      ) =>
        (
          await db.query(extendedBundleSql, [
            ...f.args.slice(0, 4),
            action,
            observationId,
            requestId,
            value,
          ])
        ).rows[0].payload;
      const list = await invoke("list");
      expect(list.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ observationId: f.observation, eligible: true }),
        ]),
      );
      const preview = await invoke("preview");
      expect(preview.manifest).toMatchObject({
        kind: "t0_observation_v2",
        version: 2,
        request_id: id,
        media: [],
        prior_jobs: [],
      });
      expect(preview.summary.attachments).toMatchObject({ photos: 0, videos: 0, history: 1 });
      const confirm = {
        ...options,
        manifest: preview.manifest,
        confirmed: true,
        confirmationVersion: 1,
        expiresMs: Date.now() + 60_000,
      };
      const args = [...f.args.slice(0, 4), "request", f.observation, id];
      await rejected(db, extendedBundleSql, [...args, { ...confirm, allowExtended: false }]);
      await rejected(db, extendedBundleSql, [...args, { ...confirm, confirmed: false }]);
      await rejected(db, extendedBundleSql, [...args.slice(0, 6), randomUUID(), confirm]);
      await owner(db);
      await db.query("savepoint unknown_reference");
      await db.query(
        `create table private.cleanup_observation_reference (
          observation_id uuid references public.observations(id)
        )`,
      );
      await db.query("insert into private.cleanup_observation_reference values($1)", [
        f.observation,
      ]);
      await caller(db);
      await rejected(db, extendedBundleSql, [...args, confirm]);
      await owner(db);
      await db.query("rollback to savepoint unknown_reference");
      await db.query("update private.test_delete_scopes set enabled=false where id=$1", [f.scope]);
      await caller(db);
      await rejected(db, extendedBundleSql, [...args, confirm]);
      await owner(db);
      expect(
        (await db.query("select id from private.test_delete_jobs where request_id=$1", [id])).rows,
      ).toEqual([]);
      await db.query("update private.test_delete_scopes set enabled=true where id=$1", [f.scope]);
      await caller(db);
      const renewed = await invoke("preview");
      const done = await invoke("request", { ...confirm, manifest: renewed.manifest });
      expect(done).toMatchObject({ kind: "t0_observation_v2", requestId: id, state: "done" });
      expect(await invoke("inspect", { protocolVersion: 2 }, randomUUID())).toMatchObject({
        job_id: done.job_id,
        requestId: id,
        state: "done",
      });
      await rejected(db, extendedBundleSql, [
        ...f.args.slice(0, 4),
        "inspect",
        f.observation,
        id,
        null,
      ]);
      await rejected(db, extendedBundleSql, [
        ...f.args.slice(0, 4),
        "inspect",
        randomUUID(),
        id,
        options,
      ]);
      await rejected(db, "select private.test_delete_reconcile($1,true)", [done.job_id]);
      await rejected(db, "select private.test_delete_bundle_internal($1,'finalize')", [
        done.job_id,
      ]);
      const history = await invoke("list", { ...options, allowExtended: false });
      expect(history.jobs).toEqual([
        expect.objectContaining({
          observationId: f.observation,
          requestId: id,
          lastConfirmedAt: expect.any(String),
        }),
      ]);
      await owner(db);
      expect(
        (await db.query("select id from public.observations where id=$1", [f.observation])).rows,
      ).toEqual([]);
      expect(
        (
          await db.query(
            "select parent_kind from private.test_delete_parent_provenance where job_id=$1",
            [done.job_id],
          )
        ).rows,
      ).toEqual(expect.arrayContaining([{ parent_kind: "survey" }, { parent_kind: "program" }]));
      await rejected(
        db,
        "insert into public.observations(id,survey_id,creator_participant_id,client_sync_id) values($1,$2,$3,$4)",
        [f.observation, f.survey, f.actors.creator.participant, f.sync],
      );
      await db.query("delete from auth.sessions where id=$1", [f.session]);
      await caller(db);
      await rejected(db, extendedBundleSql, [
        ...f.args.slice(0, 4),
        "inspect",
        f.observation,
        id,
        options,
      ]);
    }),
);

test("list confirmation is confined to M4, full binding, the supplied Survey and the parent fence", () =>
  isolated(async (db, f) => {
    const signature =
      "private.confirm_owner_observation_list(uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean)";
    const sql = "select private.confirm_owner_observation_list($1,$2,$3,$4,$5,$6,$7,$8) payload";
    const permissions = await db.query(
      "select role_name, has_function_privilege(role_name,$1,'execute') allowed from unnest($2::text[]) r(role_name)",
      [
        signature,
        [
          "anon",
          "authenticated",
          "service_role",
          "test_delete_server",
          "media_upload_server",
          "media_delivery_server",
        ],
      ],
    );
    expect(permissions.rows.filter((row) => row.allowed).map((row) => row.role_name)).toEqual([
      "media_delivery_server",
    ]);
    const args = [
      ...f.args.slice(0, 4),
      f.survey,
      JSON.stringify([{ id: f.observation, media: null }]),
      "{}",
      true,
    ];
    await db.query("set local role media_delivery_server");
    expect((await db.query(sql, args)).rows[0].payload).toEqual([
      { id: f.observation, entries: [], decision: "none" },
    ]);
    const detail = [
      ...args.slice(0, 5),
      JSON.stringify([{ id: f.observation, media: null, detail: true }]),
      ...args.slice(6),
    ];
    expect((await db.query(sql, detail)).rows[0].payload).toEqual({
      detail: [{ id: f.observation, entries: [], derivatives: [] }],
    });
    expect(
      (await db.query(sql, [...args.slice(0, 4), randomUUID(), ...args.slice(5)])).rows[0].payload,
    ).toEqual([]);
    const otherBinding = JSON.parse(f.binding);
    otherBinding[4]++;
    await rejected(db, sql, [...args.slice(0, 2), JSON.stringify(otherBinding), ...args.slice(3)]);
    await db.query("reset role");
    await accepted(db, f);
    await owner(db);
    expect(
      (await db.query("select id from public.observations where id=$1", [f.observation])).rowCount,
    ).toBe(1);
    await db.query("set local role media_delivery_server");
    expect((await db.query(sql, args)).rows[0].payload).toEqual([]);
    expect((await db.query(sql, detail)).rows[0].payload).toEqual({ detail: [] });
  }));

test("owner detail permits sealed legacy media through exact M4 registrations and current authorization", () =>
  isolated(async (db, f) => {
    const [photo, video, mismatched, fenced] = f.own;
    const observation = (
      await db.query("select observation_id from public.media_assets where id=$1", [photo])
    ).rows[0].observation_id;
    // Synthetic post-cutover state using the existing legacy attribution fixture.
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `update public.media_assets set media_role='original',upload_status='uploaded',uploaded_at=now(),
        checksum_sha256=$2,mime_type=case when media_type='video' then 'video/mp4' else 'image/jpeg' end
        where id=any($1::uuid[])`,
      [f.own, originalDigest],
    );
    await db.query(
      `insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
        values($1,'poster',1,$2,'image/webp',10,10,50)`,
      [video, randomUUID()],
    );
    await db.query("set local session_replication_role='origin'");
    await db.query(
      `insert into private.protected_media_objects(media_asset_id,object_class)
        select id,'original' from public.media_assets where id=any($1::uuid[])`,
      [f.own],
    );
    await db.query(
      `insert into private.protected_media_objects(media_asset_id,object_class,derivative_kind,profile_version)
        select media_asset_id,'derivative',kind,profile_version from public.media_derivatives
        where media_asset_id in ($1,$2)`,
      [photo, video],
    );
    await db.query(
      `insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
        select p.id,m.storage_bucket,coalesce(d.storage_path,m.storage_path)
        from private.protected_media_objects p join public.media_assets m on m.id=p.media_asset_id
        left join public.media_derivatives d on d.media_asset_id=m.id
          and d.kind=p.derivative_kind and d.profile_version=p.profile_version
        where m.id=any($1::uuid[])`,
      [f.own],
    );
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `update private.protected_media_object_keys k set storage_path=$2
        from private.protected_media_objects p
        where p.id=k.protected_media_object_id and p.media_asset_id=$1`,
      [mismatched, randomUUID()],
    );
    await db.query(
      `insert into private.media_storage_seals(survey_id,operation_id,authorized_actor,audit_reference)
        values($1,$2,$3,$4)`,
      [f.survey, randomUUID(), f.actors.creator.participant, randomUUID()],
    );
    const readiness = randomUUID();
    await db.query(
      `insert into private.cutover_readiness_artifacts
        (id,survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
        values($1,$2,$3,1,1,$4,now())`,
      [readiness, f.survey, f.program, originalDigest],
    );
    await db.query(
      `insert into private.m6_selected_seal_receipts
        (survey_id,approval_revision,readiness_id,operation_id,source_snapshot,byte_evidence,sealed_at)
        select $1,1,$2,$3,'{}',jsonb_build_object('results',jsonb_agg(jsonb_build_object(
          'media_id',id,'object_class','original','media_role',media_role,'bucket',storage_bucket,
          'key',storage_path,'status','MATCH','retrieval_complete',true,
          'observed_byte_size',file_size_bytes,'observed_sha256',checksum_sha256))),now()
        from public.media_assets where id=any($4::uuid[])`,
      [f.survey, readiness, randomUUID(), f.own],
    );
    await db.query(
      `insert into private.legacy_survey_cutover_completions
        (survey_id,operation_id,correlation_id,readiness_id,program_id,manifest_digest_sha256,
         actor_participant_id,recorded_creator_participant_id,creator_membership_generation,
         cutover_at,from_authz_version,to_authz_version,legacy_started_at,legacy_field_end_version,actual_field_finish_known)
        values($1,$2,$2,$3,$4,$5,$6,$6,1,now(),1,2,now(),0,false)`,
      [f.survey, randomUUID(), readiness, f.program, originalDigest, f.actors.creator.participant],
    );
    await db.query("set local session_replication_role='origin'");
    // C can independently resolve the post-cutover legacy original. A
    // historical seal or MATCH by itself does not supply the live catalogue.
    await db.query("savepoint legacy_retirement");
    const retirement = "select private.retire_original($1,$2,$3,$4,$5,$6,$7,$8,$9) payload";
    const retirementArgs = [...f.args.slice(0, 4), "plan", f.survey, photo, randomUUID(), null];
    await db.query("insert into private.original_retirement_control(subject) values($1)", [
      f.actors.creator.id,
    ]);
    const functions = await db.query(
      "select role_name,has_function_privilege(role_name,$1,'EXECUTE') granted from unnest($2::text[]) r(role_name)",
      [
        "private.retire_original(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,uuid,jsonb)",
        [
          "anon",
          "authenticated",
          "service_role",
          "media_delivery_server",
          "media_upload_server",
          "test_delete_server",
        ],
      ],
    );
    expect(functions.rows.filter((row) => row.granted)).toEqual([
      { role_name: "test_delete_server", granted: true },
    ]);
    await caller(db);
    expect((await db.query(retirement, retirementArgs)).rows[0].payload.reason).toBe(
      "display_unverified",
    );
    await owner(db);
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `insert into storage.objects(bucket_id,name,version,metadata)
        select m.storage_bucket,d.storage_path,$2,jsonb_build_object('size',d.byte_size,'mimetype',d.mime_type)
        from public.media_assets m join public.media_derivatives d on d.media_asset_id=m.id where m.id=$1`,
      [photo, randomUUID()],
    );
    await db.query("set local session_replication_role='origin'");
    await caller(db);
    expect((await db.query(retirement, retirementArgs)).rows[0].payload.reason).toBe(
      "original_catalogue_unverified",
    );
    await owner(db);
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `insert into storage.objects(bucket_id,name,version,metadata)
        select storage_bucket,storage_path,$2,jsonb_build_object('size',file_size_bytes,'mimetype',mime_type)
        from public.media_assets where id=$1`,
      [photo, randomUUID()],
    );
    await db.query("set local session_replication_role='origin'");
    await caller(db);
    const retirementPlan = (await db.query(retirement, retirementArgs)).rows[0].payload;
    expect(retirementPlan).toMatchObject({
      reason: null,
      state: "original_available",
      manifest: { lineage: "legacy", bucket: "media", observation, sha256: originalDigest },
    });
    await owner(db);
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
        select id,'media',$2 from private.protected_media_objects where media_asset_id=$1 and object_class='original'`,
      [photo, f.actors.creator.id + "/unknown-alias.jpg"],
    );
    await db.query("set local session_replication_role='origin'");
    await caller(db);
    expect((await db.query(retirement, retirementArgs)).rows[0].payload.reason).toBe(
      "alias_or_shared_key",
    );
    await owner(db);
    await db.query("rollback to savepoint legacy_retirement");
    await db.query(
      `insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,media_id,identity_manifest)
        values($1,$2,$3,$4,'t0_photo',$5,'{}')`,
      [randomUUID(), f.actors.creator.id, f.scope, observation, fenced],
    );
    const sql = "select private.confirm_owner_observation_list($1,$2,$3,$4,$5,$6,$7,$8) payload";
    const rows = (migrated_media?: true) =>
      JSON.stringify([{ id: observation, media: null, detail: true, migrated_media }]);
    const args = [...f.args.slice(0, 4), f.survey, rows(true), "{}", true];
    const load = async (input = args) => (await db.query(sql, input)).rows[0].payload;
    await db.query("set local role media_delivery_server");
    expect(await load([...args.slice(0, 4), randomUUID(), ...args.slice(5)])).toEqual({
      detail: [],
    });
    expect(
      await load([
        ...args.slice(0, 5),
        JSON.stringify([{ id: randomUUID(), media: null, detail: true, migrated_media: true }]),
        ...args.slice(6),
      ]),
    ).toEqual({ detail: [] });
    const [{ entries, derivatives }] = (await load()).detail;
    expect(entries.map((entry: { media_asset_id: string }) => entry.media_asset_id)).toEqual([
      photo,
      video,
    ]);
    expect(derivatives).toEqual([
      { id: photo, decision: "preview", filename: "M3_PRIVATE_FILENAME.jpg", migrated: true },
      { id: video, decision: "delivery", filename: null, migrated: true },
    ]);
    expect((await load([...args.slice(0, 5), rows(), "{}", true])).detail[0]).toEqual({
      id: observation,
      entries: [],
      derivatives: [],
    });
    expect((await load([...args.slice(0, 7), false])).detail[0].derivatives).toEqual([
      { id: photo, decision: "none", filename: "M3_PRIVATE_FILENAME.jpg", migrated: true },
      { id: video, decision: "none", filename: null, migrated: true },
    ]);

    for (const [media, kind, version] of [
      [photo, "original", null],
      [photo, "preview", 1],
      [video, "poster", 1],
    ]) {
      const prepared = (
        await db.query(resolveSql, [f.actors.creator.id, false, media, kind, version])
      ).rows[0].payload;
      expect(prepared.storage_bucket).toBe("media");
      if (kind === "original")
        expect(
          (await db.query(originalSql, [prepared.request_id, f.actors.creator.id, false])).rows[0]
            .payload,
        ).toMatchObject({ request_id: prepared.request_id });
    }
    for (const media of [mismatched, fenced])
      await rejected(db, resolveSql, [f.actors.creator.id, false, media, "original", null]);
    await rejected(db, sql, [args[0], "2000-01-01", ...args.slice(2)]);

    for (const label of ["viewer", "other"] as const) {
      await db.query("reset role");
      const actor = f.actors[label];
      await claims(db, actor);
      const {
        rows: [installation],
      } = await db.query("select * from public.ensure_device_installation_context($1)", [
        randomUUID(),
      ]);
      const binding = JSON.stringify([
        installation.installation_id,
        installation.auth_context_id,
        installation.participant_id,
        installation.binding_id,
        Number(installation.binding_epoch),
        installation.auth_kind,
      ]);
      const session = randomUUID();
      await db.query("insert into auth.sessions(id,user_id) values($1,$2)", [session, actor.id]);
      await db.query("set local role media_delivery_server");
      expect(await load([actor.id, args[1], binding, session, ...args.slice(4)])).toEqual({
        detail: [],
      });
      await rejected(db, resolveSql, [actor.id, false, photo, "original", null]);
    }
    await db.query("reset role");
    await db.query("update auth.sessions set not_after=now()-interval '1 second' where id=$1", [
      f.session,
    ]);
    await db.query("set local role media_delivery_server");
    await rejected(db, sql, args);
  }));

const uiSql = "select private.test_delete_ui($1,$2,$3,$4,$5,$6,$7,$8) payload";
async function ui(
  db: PoolClient,
  f: Awaited<ReturnType<typeof fixture>>,
  action: string,
  observation: string | null = f.observation,
  request: string | null = f.args[6] as string,
  manifest: unknown = null,
) {
  return (await db.query(uiSql, [...f.args.slice(0, 4), action, observation, request, manifest]))
    .rows[0].payload;
}
describe("PR2 closed self-only adapter", () => {
  test("a concurrent Survey lock keeps list available and preview fail-closed, without an extra scope read lock", async () => {
    const seed = await admin.connect();
    let f: Awaited<ReturnType<typeof fixture>>;
    try {
      await seed.query("begin");
      f = await fixture(seed);
      await seed.query("commit");
    } finally {
      await seed.query("rollback");
      seed.release();
    }
    const holder = await admin.connect();
    const db = createTestDeleteDb(dedicatedConfig());
    const identity = {
      subject: f.args[0] as string,
      anonymous: false,
      expiresAt: f.args[1] as string,
      binding: f.binding,
      authSessionId: f.session,
    };
    try {
      await holder.query("begin");
      await holder.query("select id from public.surveys where id=$1 for update", [f.survey]);
      const list = await db.ui(identity, "list");
      expect(
        (list.items as { observationId: string; eligible: boolean }[]).find(
          (i) => i.observationId === f.observation,
        )?.eligible,
      ).toBe(false);
      await expect(db.ui(identity, "preview", f.observation)).rejects.toThrow();
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect((await db.ui(identity, "preview", f.observation)).summary).toBeDefined();
    expect(
      (
        await admin.query(
          "select count(*)::int n from private.test_delete_jobs where scope_id=$1",
          [f.scope],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  test.each(["creator", "scope", "period", "science", "v1", "sealed", "shared"])(
    "scope-based self access still refuses %s without contributor rights",
    (kind) =>
      isolated(async (db, f) => {
        await caller(db);
        const before = await ui(db, f, "preview");
        await owner(db);
        await db.query("set local session_replication_role='replica'");
        await db.query(
          "delete from public.session_memberships where survey_id=$1 and participant_id=$2",
          [f.survey, f.actors.creator.participant],
        );
        if (kind === "creator")
          await db.query("update public.observations set creator_participant_id=$1 where id=$2", [
            f.actors.other.participant,
            f.observation,
          ]);
        if (kind === "scope")
          await db.query("update private.test_delete_scopes set enabled=false where id=$1", [
            f.scope,
          ]);
        if (kind === "period")
          await db.query(
            "update private.test_delete_scopes set created_from=now()-interval '2 days',created_until=now()-interval '1 day' where id=$1",
            [f.scope],
          );
        if (kind === "science")
          await db.query(
            "update private.test_delete_scopes set scientific_nonadoption_confirmed=false where id=$1",
            [f.scope],
          );
        if (kind === "v1")
          await db.query("update public.surveys set authz_version=1 where id=$1", [f.survey]);
        if (kind === "shared")
          await db.query(
            "update public.observations set observation_visibility='members' where id=$1",
            [f.observation],
          );
        if (kind === "sealed")
          await db.query(
            "insert into private.media_storage_seals(survey_id,operation_id,authorized_actor,audit_reference) values($1,$2,$3,$4)",
            [f.survey, randomUUID(), f.actors.creator.participant, randomUUID()],
          );
        await db.query("set local session_replication_role='origin'");
        await caller(db);
        expect(
          (await ui(db, f, "list")).items.some(
            (i: { observationId: string }) => i.observationId === f.observation,
          ),
        ).toBe(false);
        await rejected(db, uiSql, [...f.args.slice(0, 4), "preview", f.observation, null, null]);
        await rejected(db, uiSql, [
          ...f.args.slice(0, 4),
          "request",
          f.observation,
          f.args[6],
          before.manifest,
        ]);
        await owner(db);
        expect(
          (
            await db.query(
              "select count(*)::int n from private.test_delete_jobs where scope_id=$1",
              [f.scope],
            )
          ).rows[0].n,
        ).toBe(0);
      }),
  );
  test("keyset pages pass twenty ineligible rows, retain timestamp precision and recheck scope", () =>
    isolated(async (db, f) => {
      await db.query("set local session_replication_role='replica'");
      for (let n = 0; n < 20; n++) {
        const id = randomUUID();
        await db.query(
          "insert into public.observations(id,survey_id,creator_participant_id,current_vernacular_name,created_at) values($1,$2,$3,$4,now()+interval '1 minute')",
          [id, f.survey, f.actors.creator.participant, `blocked-${n}`],
        );
        await db.query(
          "insert into public.media_assets(owner_id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes) values($1,$2,$3,'image',$4,'image/jpeg',123)",
          [f.actors.creator.id, id, randomUUID(), randomUUID()],
        );
      }
      await db.query("set local session_replication_role='origin'");
      await caller(db);
      const first = await ui(db, f, "list");
      expect(first.items).toHaveLength(20);
      expect(first.items.every((i: { eligible: boolean }) => !i.eligible)).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      const second = await ui(db, f, "list", null, null, {
        stream: "observations",
        cursor: first.nextCursor,
      });
      expect(
        second.items.some(
          (i: { observationId: string; eligible: boolean }) =>
            i.observationId === f.observation && i.eligible,
        ),
      ).toBe(true);
      expect(
        new Set(
          [...first.items, ...second.items].map((i: { observationId: string }) => i.observationId),
        ).size,
      ).toBe(first.items.length + second.items.length);
      expect(
        await ui(db, f, "list", null, null, { stream: "observations", cursor: first.nextCursor }),
      ).toEqual(second);
      expect(second.nextCursor).toBeNull();
      expect(JSON.stringify(second)).not.toContain(f.scope);
      await owner(db);
      await db.query("update private.test_delete_scopes set enabled=false where id=$1", [f.scope]);
      await caller(db);
      expect(
        (await ui(db, f, "list", null, null, { stream: "observations", cursor: first.nextCursor }))
          .items,
      ).toEqual([]);
    }));
  test("deleted Observation jobs older than twenty remain reachable via their independent request cursor", () =>
    isolated(async (db, f) => {
      const ids = [f.observation];
      await db.query("set local session_replication_role='replica'");
      for (let n = 0; n < 20; n++) {
        const id = randomUUID();
        ids.push(id);
        await db.query(
          "insert into public.observations(id,survey_id,creator_participant_id) values($1,$2,$3)",
          [id, f.survey, f.actors.creator.participant],
        );
      }
      await db.query(
        "delete from public.session_memberships where survey_id=$1 and participant_id=$2",
        [f.survey, f.actors.creator.participant],
      );
      await db.query("set local session_replication_role='origin'");
      await caller(db);
      for (const id of ids) {
        const preview = await ui(db, f, "preview", id);
        const job = await ui(db, f, "request", id, randomUUID(), preview.manifest);
        await db.query("select private.test_delete_reconcile($1,true)", [job.job_id]);
      }
      const first = await ui(db, f, "list");
      expect(first.jobs).toHaveLength(20);
      expect(first.nextJobsCursor).not.toBeNull();
      const second = await ui(db, f, "list", null, null, {
        stream: "jobs",
        cursor: first.nextJobsCursor,
      });
      expect(second.jobs).toHaveLength(1);
      expect(second.nextJobsCursor).toBeNull();
      expect(second.items).toEqual([]);
      expect(
        new Set([...first.jobs, ...second.jobs].map((j: { requestId: string }) => j.requestId))
          .size,
      ).toBe(21);
      expect(
        [...first.jobs, ...second.jobs].every((j: { status: string }) => j.status === "done"),
      ).toBe(true);
      const old = second.jobs[0];
      expect(await ui(db, f, "inspect", old.observationId, old.requestId)).toEqual({
        status: "done",
      });
    }));
  test("a different valid Account cannot list, preview or inspect the original actor's target", () =>
    isolated(async (db, f) => {
      const other = f.actors.other;
      await claims(db, other);
      const d = (
        await db.query("select * from public.ensure_device_installation_context($1)", [
          randomUUID(),
        ])
      ).rows[0];
      const session = randomUUID();
      await db.query("insert into auth.sessions(id,user_id) values($1,$2)", [session, other.id]);
      const binding = JSON.stringify([
        d.installation_id,
        d.auth_context_id,
        d.participant_id,
        d.binding_id,
        Number(d.binding_epoch),
        d.auth_kind,
      ]);
      const alternate = { ...f, args: [other.id, f.args[1], binding, session, ...f.args.slice(4)] };
      await caller(db);
      const preview = await ui(db, f, "preview");
      await ui(db, f, "request", f.observation, f.args[6] as string, preview.manifest);
      expect(await ui(db, alternate, "list")).toEqual({
        items: [],
        jobs: [],
        nextCursor: null,
        nextJobsCursor: null,
      });
      expect(await ui(db, alternate, "inspect")).toEqual({ status: "needs_check" });
      await rejected(db, uiSql, [
        ...alternate.args.slice(0, 4),
        "preview",
        f.observation,
        null,
        null,
      ]);
      await rejected(db, uiSql, [
        ...alternate.args.slice(0, 4),
        "request",
        f.observation,
        f.args[6],
        preview.manifest,
      ]);
    }));
  test.each(["session", "binding"])("%s revocation closes all self-read surfaces", (kind) =>
    isolated(async (db, f) => {
      await caller(db);
      const preview = await ui(db, f, "preview");
      await ui(db, f, "request", f.observation, f.args[6] as string, preview.manifest);
      await owner(db);
      if (kind === "session") await db.query("delete from auth.sessions where id=$1", [f.session]);
      else
        await db.query(
          "update public.device_installations set state='retired',retired_at=now() where installation_id=($1::jsonb->>0)::uuid",
          [f.binding],
        );
      await caller(db);
      for (const action of ["list", "preview", "inspect"])
        await rejected(db, uiSql, [...f.args.slice(0, 4), action, f.observation, f.args[6], null]);
    }),
  );
  test("current contributor can preview, admit one job, inspect and finish; list is a safe DTO", () =>
    isolated(async (db, f) => {
      await caller(db);
      const list = await ui(db, f, "list");
      expect(
        list.items.find((i: { observationId: string }) => i.observationId === f.observation)
          .eligible,
      ).toBe(true);
      expect(JSON.stringify(list)).not.toContain("review_sha256");
      expect(JSON.stringify(list)).not.toContain(f.scope);
      const preview = await ui(db, f, "preview");
      expect(preview.summary.observationId).toBe(f.observation);
      const job = await ui(db, f, "request", f.observation, f.args[6] as string, preview.manifest);
      expect(await ui(db, f, "inspect")).toEqual({ status: "processing" });
      const bundleInspect = async () =>
        (
          await db.query(
            "select private.test_delete_bundle_ui($1,$2,$3,$4,'inspect',$5,$6) payload",
            [...f.args.slice(0, 4), f.observation, f.args[6]],
          )
        ).rows[0].payload;
      expect(await bundleInspect()).toEqual({ status: "processing" });
      await db.query("select private.test_delete_reconcile($1,true)", [job.job_id]);
      expect(await ui(db, f, "inspect")).toEqual({ status: "done" });
      expect(await bundleInspect()).toEqual({ status: "done" });
      const recovered = await ui(db, f, "list");
      expect(recovered.jobs).toEqual([
        { observationId: f.observation, requestId: f.args[6], status: "done" },
      ]);
      expect(
        recovered.items.some((i: { observationId: string }) => i.observationId === f.observation),
      ).toBe(false);
    }));
  test("absent, other target and another current Auth Session never disclose a job", () =>
    isolated(async (db, f) => {
      await caller(db);
      const preview = await ui(db, f, "preview");
      await ui(db, f, "request", f.observation, f.args[6] as string, preview.manifest);
      expect(await ui(db, f, "inspect", randomUUID())).toEqual({ status: "needs_check" });
      expect(await ui(db, f, "inspect", f.observation, randomUUID())).toEqual({
        status: "needs_check",
      });
      await owner(db);
      const session = randomUUID();
      await db.query("insert into auth.sessions(id,user_id) values($1,$2)", [
        session,
        f.actors.creator.id,
      ]);
      const alternate = { ...f, args: [...f.args.slice(0, 3), session, ...f.args.slice(4)] };
      await caller(db);
      expect(await ui(db, alternate, "inspect")).toEqual({ status: "needs_check" });
      expect((await ui(db, alternate, "list")).jobs).toEqual([]);
      await rejected(db, uiSql, [
        ...alternate.args.slice(0, 4),
        "request",
        f.observation,
        f.args[6],
        preview.manifest,
      ]);
    }));
  test.each(["ended", "archived", "revoked", "expired", "removed"])(
    "%s preserves scoped self deletion without widening ordinary SELECT",
    (state) =>
      isolated(async (db, f) => {
        await db.query("set local session_replication_role='replica'");
        if (state === "revoked")
          await db.query(
            "update public.session_memberships set status='revoked',revoked_at=now(),revoked_by_participant_id=$2,revoke_reason='synthetic test' where survey_id=$1 and participant_id=$2",
            [f.survey, f.actors.creator.participant],
          );
        if (state === "expired")
          await db.query(
            "update public.session_memberships set valid_from=now()-interval '2 days',valid_until=now()-interval '1 day' where survey_id=$1 and participant_id=$2",
            [f.survey, f.actors.creator.participant],
          );
        if (state === "removed")
          await db.query(
            "delete from public.session_memberships where survey_id=$1 and participant_id=$2",
            [f.survey, f.actors.creator.participant],
          );
        if (state === "ended" || state === "archived")
          await db.query("update public.surveys set ended_at=now(),archived_at=now() where id=$1", [
            f.survey,
          ]);
        if (state === "archived")
          await db.query("update public.observations set archived_at=now() where id=$1", [
            f.observation,
          ]);
        await db.query("set local session_replication_role='origin'");
        await claims(db, f.actors.creator);
        await db.query("set local role authenticated");
        const readable = (
          await db.query("select id from public.observations where id=$1", [f.observation])
        ).rows;
        expect(readable).toHaveLength(["revoked", "expired", "removed"].includes(state) ? 0 : 1);
        await db.query("reset role");
        await caller(db);
        expect(
          (await ui(db, f, "list")).items.find(
            (i: { observationId: string }) => i.observationId === f.observation,
          ).eligible,
        ).toBe(true);
        const preview = await ui(db, f, "preview");
        expect(Object.keys(preview.summary).sort()).toEqual([
          "name",
          "observationId",
          "observedAt",
        ]);
        const job = await ui(
          db,
          f,
          "request",
          f.observation,
          f.args[6] as string,
          preview.manifest,
        );
        expect(await ui(db, f, "inspect")).toEqual({ status: "processing" });
        await db.query("select private.test_delete_reconcile($1,true)", [job.job_id]);
        expect(await ui(db, f, "inspect")).toEqual({ status: "done" });
      }),
  );
  test("scope/Observation changes invalidate consent; Media records are ineligible without a job", () =>
    isolated(async (db, f) => {
      await caller(db);
      const preview = await ui(db, f, "preview");
      await owner(db);
      await db.query("update private.test_delete_scopes set review_sha256=$1 where id=$2", [
        "cd".repeat(32),
        f.scope,
      ]);
      const mediaObservation = (
        await db.query("select observation_id from public.media_assets where id=$1", [f.own[0]])
      ).rows[0].observation_id;
      await caller(db);
      await rejected(db, uiSql, [
        ...f.args.slice(0, 4),
        "request",
        f.observation,
        f.args[6],
        preview.manifest,
      ]);
      await rejected(db, uiSql, [...f.args.slice(0, 4), "preview", mediaObservation, null, null]);
      expect(
        (await ui(db, f, "list")).items.find(
          (i: { observationId: string }) => i.observationId === mediaObservation,
        ).eligible,
      ).toBe(false);
      await owner(db);
      expect(
        (
          await db.query("select count(*)::int n from private.test_delete_jobs where scope_id=$1", [
            f.scope,
          ])
        ).rows[0].n,
      ).toBe(0);
    }));
  test("no general EXECUTE, private table grant or helper grant was added", () =>
    isolated(async (db) => {
      for (const role of ["anon", "authenticated", "service_role"]) {
        expect(
          (
            await db.query(
              "select has_function_privilege($1,'private.test_delete_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)','execute') allowed",
              [role],
            )
          ).rows[0].allowed,
        ).toBe(false);
        expect(
          (
            await db.query(
              "select has_table_privilege($1,'private.test_delete_jobs','select') allowed",
              [role],
            )
          ).rows[0].allowed,
        ).toBe(false);
      }
      expect(
        (
          await db.query(
            "select has_function_privilege('test_delete_server','private.test_delete_ui_scope(uuid,uuid,uuid,uuid)','execute') allowed",
          )
        ).rows[0].allowed,
      ).toBe(false);
    }));
});

describe("v0.5 Media-independent Observation deletion", () => {
  test("a pre-deletion Repeatable Read snapshot cannot regenerate a tombstoned ID", async () => {
    const seed = await admin.connect();
    let f: Awaited<ReturnType<typeof fixture>>;
    try {
      await seed.query("begin");
      f = await fixture(seed);
      await seed.query("commit");
    } finally {
      await seed.query("rollback");
      seed.release();
    }
    const stale = await admin.connect();
    try {
      await stale.query("begin isolation level repeatable read");
      await claims(stale, f.actors.creator);
      await stale.query("set local role authenticated");
      expect(
        (await stale.query("select id from public.observations where id=$1", [f.observation])).rows,
      ).toHaveLength(1);
      const db = createTestDeleteDb(dedicatedConfig());
      const identity = {
        subject: f.args[0] as string,
        anonymous: false,
        expiresAt: f.args[1] as string,
        binding: f.binding,
        authSessionId: f.session,
      };
      const preview = await db.request(identity, f.scope, f.observation, null, null, true);
      const job = await db.request(identity, f.scope, f.observation, randomUUID(), preview, false);
      await db.reconcileInternal(job.job_id as string, true);
      // The old snapshot still sees the deleted row, but INSERT must use a fresh
      // fence boundary rather than treating an invisible tombstone as absent.
      expect(
        (await stale.query("select id from public.observations where id=$1", [f.observation])).rows,
      ).toHaveLength(1);
      await expect(
        stale.query(
          "insert into public.observations(id,survey_id,client_sync_id) values($1,$2,$3)",
          [f.observation, f.survey, f.sync],
        ),
      ).rejects.toMatchObject({ code: "42501", message: "test_delete_read_committed_required" });
    } finally {
      await stale.query("rollback");
      stale.release();
    }
  });
  test("normal client cannot backdate INSERT or move created_at into an approved period", async () =>
    isolated(async (db, f) => {
      await db.query("set local role authenticated");
      await rejected(
        db,
        "insert into public.observations(survey_id,created_at) values($1,now()-interval '1 year')",
        [f.survey],
      );
      await rejected(
        db,
        "update public.observations set created_at=created_at-interval '1 year' where id=$1",
        [f.observation],
      );
      const row = (
        await db.query(
          "insert into public.observations(survey_id) values($1) returning created_at=transaction_timestamp() as server_time",
          [f.survey],
        )
      ).rows[0];
      expect(row.server_time).toBe(true);
    }));
  test("read-only done inspection refuses incomplete tombstone evidence", async () =>
    isolated(async (db, f) => {
      const job = await accepted(db, f);
      await db.query("select private.test_delete_reconcile($1,true)", [job.job_id]);
      await owner(db);
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "delete from private.test_delete_tombstones where id_kind='client_sync' and target_id=$1",
        [f.sync],
      );
      await db.query("set local session_replication_role='origin'");
      await caller(db);
      await rejected(db, "select private.test_delete_reconcile($1,false)", [job.job_id]);
    }));
  test("catalog grants no table capability or general EXECUTE to application roles", async () => {
    for (const role of ["anon", "authenticated", "service_role", "test_delete_server"]) {
      const tables = (
        await admin.query(
          `select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='private' and c.relname in ('test_delete_scopes','test_delete_jobs','test_delete_tombstones')
        and has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`,
          [role],
        )
      ).rows;
      expect(tables).toEqual([]);
      if (role !== "test_delete_server")
        expect(
          (
            await admin.query(
              `select proname from pg_proc where pronamespace='private'::regnamespace
        and proname like 'test_delete_%' and has_function_privilege($1,oid,'EXECUTE')`,
              [role],
            )
          ).rows,
        ).toEqual([]);
    }
    expect(
      (
        await admin.query(`select proname from pg_proc where pronamespace='private'::regnamespace
      and proname like 'test_delete_%' and (proconfig is distinct from array['search_path=""']::text[]
        or proowner<>'postgres'::regrole)`)
      ).rows,
    ).toEqual([]);
  });
  test("synthetic active fence denies both Storage branches, R3 replay/resume and M4 final authorization", async () =>
    isolated(async (db, f) => {
      // Boundary-only fault fixture. Media admission is OFF and can never create
      // this job through the protocol. No Storage bytes or cleanup are involved.
      const parent = (
        await db.query("select observation_id from public.media_assets where id=$1", [f.own[0]])
      ).rows[0].observation_id;
      const reserve = async () =>
        (
          await db.query(
            "select private.reserve_native_media_upload($1,$2,$3,$4,$5,$6,'image/jpeg',$7) payload",
            [
              f.args[0],
              f.args[1],
              f.binding,
              parent,
              randomUUID(),
              originalBytes.length,
              originalDigest,
            ],
          )
        ).rows[0].payload;
      const normal = await reserve(),
        expired = await reserve();
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "update private.media_upload_reservations set expires_at=clock_timestamp()-interval '1 second',created_at=clock_timestamp()-interval '1 hour' where id=$1",
        [expired.id],
      );
      await db.query("set local session_replication_role='origin'");
      await db.query("select private.resume_native_media_upload($1,$2,$3,$4,$5,$6,$7)", [
        f.args[0],
        f.args[1],
        f.binding,
        expired.id,
        expired.operation_id,
        randomUUID(),
        f.session,
      ]);
      const protectedId = (
        await db.query(
          "insert into private.protected_media_objects(media_asset_id,object_class) values($1,'original') returning id",
          [f.own[0]],
        )
      ).rows[0].id;
      await db.query(
        "insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path) select $1,storage_bucket,storage_path from public.media_assets where id=$2",
        [protectedId, f.own[0]],
      );
      const prep = (
        await db.query(
          "select private.resolve_media_delivery($1,false,$2,'original',null,$3) payload",
          [f.args[0], f.own[0], f.args[1]],
        )
      ).rows[0].payload;
      await db.query(
        "select set_config('request.jwt.claims',$1,true),set_config('storage.operation','storage.object.upload',true)",
        [
          JSON.stringify({
            sub: f.args[0],
            role: "authenticated",
            is_anonymous: false,
            session_id: f.session,
            exp: 4070908800,
          }),
        ],
      );
      for (const r of [normal, expired]) {
        await db.query("savepoint probe");
        await db.query("set local role authenticated");
        await db.query("insert into storage.objects(bucket_id,name) values('v2-media',$1)", [
          r.storage_path,
        ]);
        await db.query("rollback to savepoint probe");
      }
      await db.query(
        `insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,identity_manifest)
      values($1,$2,$3,$4,'{}')`,
        [randomUUID(), f.args[0], f.scope, parent],
      );
      for (const r of [normal, expired]) {
        await db.query("set local role authenticated");
        await rejected(db, "insert into storage.objects(bucket_id,name) values('v2-media',$1)", [
          r.storage_path,
        ]);
        await db.query("reset role");
        await rejected(db, "select private.inspect_native_media_upload_bound($1,$2,$3,$4,$5,$6)", [
          f.args[0],
          f.args[1],
          f.binding,
          r.id,
          r.operation_id,
          f.session,
        ]);
        await rejected(
          db,
          "select private.finish_native_media_upload_bound($1,$2,$3,$4,$5,'absent',null,null,null,$6)",
          [f.args[0], f.args[1], f.binding, r.id, r.operation_id, f.session],
        );
      }
      await rejected(db, "select private.resume_native_media_upload($1,$2,$3,$4,$5,$6,$7)", [
        f.args[0],
        f.args[1],
        f.binding,
        expired.id,
        expired.operation_id,
        randomUUID(),
        f.session,
      ]);
      await rejected(db, "select private.authorize_original_media_delivery($1,$2,false,$3)", [
        prep.request_id,
        f.args[0],
        f.args[1],
      ]);
      await rejected(
        db,
        "insert into private.protected_media_objects(media_asset_id,object_class) values($1,'original')",
        [f.own[1]],
      );
    }));

  test("DB finalization failure atomically rolls back tombstones, histories and target deletion", async () =>
    isolated(async (db, f) => {
      const job = await accepted(db, f);
      await owner(db);
      await db.query(`create function private.test_delete_fixture_refuse() returns trigger language plpgsql as $$
      begin raise exception 'synthetic finalization failure'; end $$;
      create trigger test_delete_fixture_refuse after delete on public.observations for each row
      execute function private.test_delete_fixture_refuse()`);
      await caller(db);
      await rejected(db, "select private.test_delete_reconcile($1,true)", [job.job_id]);
      expect(
        (await db.query("select private.test_delete_reconcile($1,false) payload", [job.job_id]))
          .rows[0].payload.state,
      ).toBe("active");
      await owner(db);
      expect(
        (
          await db.query(
            "select job_id from private.test_delete_parent_provenance where job_id=$1",
            [job.job_id],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await db.query(
            "select count(*)::int n from private.test_delete_tombstones where target_id=$1",
            [f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (
          await db.query("select count(*)::int n from public.observations where id=$1", [
            f.observation,
          ])
        ).rows[0].n,
      ).toBe(1);
    }));
  test("seals and deletes only same-owner correction history, retaining ordinary immutable guards", async () =>
    isolated(async (db, f) => {
      await db.query(
        "select public.correct_observation_time($1,now()+interval '1 second','unknown','synthetic own correction')",
        [f.observation],
      );
      await db.query(
        `insert into public.place_change_events(owner_id,entity_type,observation_id,new_site_id,changed_by,reason)
        values($1,'observation',$2,$3,$1,'synthetic own place correction')`,
        [f.actors.creator.id, f.observation, f.site],
      );
      const before = (
        await db.query(
          "select id from public.observation_time_change_events where observation_id=$1",
          [f.observation],
        )
      ).rows;
      expect(before).toHaveLength(1);
      await rejected(db, "delete from public.observation_time_change_events where id=$1", [
        before[0].id,
      ]);
      const job = await accepted(db, f);
      await rejected(
        db,
        "update public.observation_time_change_events set reason='changed' where id=$1",
        [before[0].id],
      );
      expect(
        (await db.query("select private.test_delete_reconcile($1,true) payload", [job.job_id]))
          .rows[0].payload.state,
      ).toBe("done");
      await owner(db);
      const provenance = (
        await db.query(
          `select parent_kind,parent_id,evidence_kind from private.test_delete_parent_provenance
            where job_id=$1`,
          [job.job_id],
        )
      ).rows;
      expect(provenance).toEqual(
        expect.arrayContaining([
          { parent_kind: "survey", parent_id: f.survey, evidence_kind: "observation" },
          { parent_kind: "site", parent_id: f.site, evidence_kind: "observation" },
          { parent_kind: "site", parent_id: f.site, evidence_kind: "place_change" },
        ]),
      );
      await rejected(db, "delete from private.test_delete_parent_provenance where job_id=$1", [
        job.job_id,
      ]);
      await rejected(db, "truncate private.test_delete_parent_provenance");
      expect(
        (
          await db.query(
            "select count(*)::int n from public.observation_time_change_events where observation_id=$1",
            [f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (
          await db.query(
            "select count(*)::int n from public.place_change_events where observation_id=$1",
            [f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
    }));

  test("reviewed legacy T0 allowlist is Survey-specific and cannot be used for T1", async () =>
    isolated(async (db, f) => {
      await db.query("set local session_replication_role='replica'");
      await db.query("delete from private.official_survey_create_operations where survey_id=$1", [
        f.survey,
      ]);
      await db.query("set local session_replication_role='origin'");
      await db.query(
        "update private.test_delete_scopes set lineage='reviewed_legacy_T0',legacy_native_created_until=now()+interval '1 second' where id=$1",
        [f.scope],
      );
      await rejected(db, "update private.test_delete_scopes set stage='T1' where id=$1", [f.scope]);
      const job = await accepted(db, f);
      expect(
        (await db.query("select private.test_delete_reconcile($1,true) payload", [job.job_id]))
          .rows[0].payload.state,
      ).toBe("done");
    }));
  test.skipIf(!STACK_AVAILABLE)(
    "real Auth/HTTP admission, session loss, same-job completion and denied Storage PUT",
    async () => {
      const users = {} as Record<Label, TestUser>;
      const clients = {} as Record<Label, SupabaseClient>;
      let creatorToken = "";
      for (const label of labels) {
        const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const email = `test-delete-${label}-${randomUUID()}@stack-test.local`;
        const { data, error } = await client.auth.signUp({
          email,
          password: "Passw0rd!delete-local",
        });
        if (error || !data.user || !data.session) throw new Error("isolated signup failed");
        users[label] = { id: data.user.id, email };
        clients[label] = client;
        if (label === "creator") creatorToken = data.session.access_token;
      }
      const seed = await admin.connect();
      let f: Awaited<ReturnType<typeof fixture>>;
      try {
        await seed.query("begin");
        f = await fixture(seed, users);
        await seed.query("commit");
      } finally {
        await seed.query("rollback");
        seed.release();
      }
      const installation = randomUUID();
      const context = await clients.creator.rpc("ensure_device_installation_context", {
        p_installation_id: installation,
      });
      expect(context.error).toBeNull();
      const request = new Request("http://local/test-delete", {
        headers: {
          authorization: `Bearer ${creatorToken}`,
          "x-installation-id": installation,
          "x-auth-context-id": context.data[0].auth_context_id,
        },
      });
      const identity = await createUploadIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY)(
        request,
        AbortSignal.timeout(5000),
      );
      const db = createTestDeleteDb(dedicatedConfig());
      expect((await db.ui(identity, "list")).items).toBeDefined();
      const preview = await db.request(identity, f.scope, f.observation, null, null, true);
      const requestId = randomUUID();
      const job = await db.request(identity, f.scope, f.observation, requestId, preview, false);
      // This exact-key PUT has no reservation; it must fail at the real Storage API.
      const upload = await clients.creator.storage
        .from("v2-media")
        .upload(`${identity.subject}/native-v2/${randomUUID()}`, originalBytes, {
          contentType: "image/jpeg",
          upsert: false,
        });
      expect(upload.error).not.toBeNull();
      await admin.query("delete from auth.sessions where id=$1", [identity.authSessionId]);
      await expect(
        db.request(identity, f.scope, f.observation, requestId, preview, false),
      ).rejects.toThrow();
      expect((await db.reconcileInternal(job.job_id as string, true)).state).toBe("done");
      expect((await db.inspectInternal(requestId)).state).toBe("done");
    },
  );
  test("NOWAIT parent lock orders admission and new references without deadlock", async () => {
    const seed = await admin.connect();
    let f: Awaited<ReturnType<typeof fixture>>;
    try {
      await seed.query("begin");
      f = await fixture(seed);
      await seed.query("commit");
    } finally {
      await seed.query("rollback");
      seed.release();
    }
    const a = await admin.connect(),
      b = await admin.connect();
    try {
      await a.query("begin");
      await b.query("begin");
      await b.query("select private.test_delete_assert_unfenced($1)", [f.observation]);
      await caller(a);
      // b holds SHARE before admission; UPDATE NOWAIT cannot misclassify it as empty.
      await rejected(a, requestSql, f.args);
      await b.query("rollback");
      const preview = await checked(a, f.args);
      const job = await checked(a, [...f.args.slice(0, 7), preview, false]);
      await b.query("begin");
      // Admission owns UPDATE; an incoming parent reference cannot pass.
      await rejected(b, "select private.test_delete_assert_unfenced($1)", [f.observation]);
      await a.query("commit");
      await rejected(b, "select private.test_delete_assert_unfenced($1)", [f.observation]);
      await b.query("rollback");
      const db = createTestDeleteDb(dedicatedConfig());
      expect((await db.reconcileInternal(job.job_id, false)).state).toBe("active");
      expect((await db.reconcileInternal(job.job_id, true)).state).toBe("done");
    } finally {
      await a.query("rollback");
      await b.query("rollback");
      await owner(a);
      a.release();
      b.release();
    }
  });

  test("lost request/finalize COMMIT replies use read-only same-request reconciliation", async () => {
    const seed = await admin.connect();
    let f: Awaited<ReturnType<typeof fixture>>;
    try {
      await seed.query("begin");
      f = await fixture(seed);
      await seed.query("commit");
    } finally {
      await seed.query("rollback");
      seed.release();
    }
    const db = createTestDeleteDb(dedicatedConfig());
    const identity = {
      subject: f.args[0] as string,
      anonymous: false,
      expiresAt: f.args[1] as string,
      binding: f.binding,
      authSessionId: f.session,
    };
    const preview = await db.request(identity, f.scope, f.observation, null, null, true);
    // The real PostgreSQL COMMIT finishes, but the adapter loses its reply.
    async function loseCommit(run: () => Promise<unknown>) {
      const original = Client.prototype.query;
      const spy = vi.spyOn(Client.prototype, "query").mockImplementation(async function (
        this: Client,
        ...args: unknown[]
      ) {
        const result = await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
        if (args[0] === "commit") throw new Error("synthetic lost COMMIT response");
        return result;
      } as typeof original);
      try {
        await expect(run()).rejects.toThrow("test_delete_unknown_or_unavailable");
      } finally {
        spy.mockRestore();
      }
    }
    await loseCommit(() =>
      db.request(identity, f.scope, f.observation, f.args[6] as string, preview, false),
    );
    const job = await db.inspectInternal(f.args[6] as string);
    expect(job.state).toBe("active");
    await loseCommit(() => db.reconcileInternal(job.job_id as string, true));
    expect((await db.inspectInternal(f.args[6] as string)).state).toBe("done");
    expect((await db.reconcileInternal(job.job_id as string, false)).state).toBe("done");
    expect(
      (
        await admin.query(
          "select count(*)::int n from private.test_delete_jobs where request_id=$1",
          [f.args[6]],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  test("scope shutdown blocks new jobs and unstarted finalization, keeping the active job inspectable", async () =>
    isolated(async (db, f) => {
      const job = await accepted(db, f);
      await owner(db);
      await db.query("update private.test_delete_scopes set enabled=false where id=$1", [f.scope]);
      await caller(db);
      expect(
        (await db.query("select private.test_delete_reconcile($1,false) payload", [job.job_id]))
          .rows[0].payload.state,
      ).toBe("active");
      await rejected(db, "select private.test_delete_reconcile($1,true)", [job.job_id]);
      await owner(db);
      expect(
        (
          await db.query("select count(*)::int n from public.observations where id=$1", [
            f.observation,
          ])
        ).rows[0].n,
      ).toBe(1);
    }));
  test("seals one job, deletes only its row, tombstones both IDs and reconciles after binding revocation", async () =>
    isolated(async (db, f) => {
      const job = await accepted(db, f);
      expect(await checked(db, f.args)).toEqual(job);
      await owner(db);
      await db.query(
        "update public.device_installations set state='retired',retired_at=now() where installation_id=($1::jsonb->>0)::uuid",
        [f.binding],
      );
      await caller(db);
      await rejected(db, requestSql, f.args);
      expect(
        (await db.query("select private.test_delete_reconcile($1,true) payload", [job.job_id]))
          .rows[0].payload.state,
      ).toBe("done");
      expect(
        (await db.query("select private.test_delete_find_job($1) payload", [f.args[6]])).rows[0]
          .payload.state,
      ).toBe("done");
      await owner(db);
      expect(
        (
          await db.query("select count(*)::int n from public.observations where id=$1", [
            f.observation,
          ])
        ).rows[0].n,
      ).toBe(0);
      expect(
        (
          await db.query(
            "select count(*)::int n from private.test_delete_tombstones where target_id=any($1::uuid[])",
            [[f.observation, f.sync]],
          )
        ).rows[0].n,
      ).toBe(2);
      expect(
        (
          await db.query(
            "select count(*)::int n from public.media_assets where observation_id=$1",
            [f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (
          await db.query("select count(*)::int n from public.observations where id=$1", [
            f.legacyObservation,
          ])
        ).rows[0].n,
      ).toBe(1);
    }));

  test.each([
    "account",
    "anonymous",
    "binding",
    "session",
    "expired",
    "creator",
    "other_observer",
    "shared",
    "period",
    "scope",
    "v1",
    "lineage",
    "science",
    "external",
    "media",
    "history",
    "sealed",
    "cutover",
    "reservation",
  ])("rejects %s before any job exists", async (kind) =>
    isolated(async (db, f) => {
      const args = [...f.args];
      if (kind === "account") args[0] = f.actors.other.id;
      if (kind === "anonymous")
        await db.query("update auth.users set is_anonymous=true where id=$1", [f.args[0]]);
      if (kind === "binding")
        args[2] = JSON.stringify([randomUUID(), ...JSON.parse(f.binding).slice(1)]);
      if (kind === "session") args[3] = randomUUID();
      if (kind === "expired") args[1] = "2000-01-01";
      if (kind === "other_observer")
        await db.query("update public.observations set observer_id=$1 where id=$2", [
          f.actors.other.id,
          f.observation,
        ]);
      if (kind === "shared")
        await db.query(
          "update public.observations set observation_visibility='members' where id=$1",
          [f.observation],
        );
      if (kind === "period")
        await db.query(
          "update private.test_delete_scopes set created_from=now()-interval '2 days',created_until=now()-interval '1 day' where id=$1",
          [f.scope],
        );
      if (kind === "scope")
        await db.query("update private.test_delete_scopes set enabled=false where id=$1", [
          f.scope,
        ]);
      if (kind === "science")
        await db.query(
          "update private.test_delete_scopes set scientific_nonadoption_confirmed=false where id=$1",
          [f.scope],
        );
      if (kind === "external")
        await db.query(
          "update private.test_delete_scopes set external_use_review_complete=false where id=$1",
          [f.scope],
        );
      if (kind === "reservation") {
        await db.query("set local role media_upload_server");
        await db.query(
          "select private.reserve_native_media_upload($1,$2,$3,$4,$5,$6,'image/jpeg',$7)",
          [
            f.args[0],
            f.args[1],
            f.binding,
            f.observation,
            randomUUID(),
            originalBytes.length,
            originalDigest,
          ],
        );
        await db.query("reset role");
      }
      if (["creator", "v1", "lineage", "media", "history", "sealed", "cutover"].includes(kind)) {
        await db.query("set local session_replication_role='replica'");
        if (kind === "sealed")
          await db.query(
            `insert into private.media_storage_seals(survey_id,operation_id,authorized_actor,audit_reference)
          values($1,$2,$3,$4)`,
            [f.survey, randomUUID(), f.actors.creator.participant, randomUUID()],
          );
        if (kind === "cutover")
          await db.query(
            `insert into private.cutover_readiness_artifacts(survey_id,intended_program_id,
          revision,manifest_format_version,manifest_digest_sha256,verified_at) values($1,$2,1,1,$3,now())`,
            [f.survey, f.program, "cd".repeat(32)],
          );
        if (kind === "creator")
          await db.query("update public.observations set creator_participant_id=$1 where id=$2", [
            f.actors.other.participant,
            f.observation,
          ]);
        if (kind === "v1")
          await db.query("update public.surveys set authz_version=1 where id=$1", [f.survey]);
        if (kind === "lineage")
          await db.query(
            "delete from private.official_survey_create_operations where survey_id=$1",
            [f.survey],
          );
        if (kind === "media")
          await db.query("update public.media_assets set observation_id=$1 where id=$2", [
            f.observation,
            f.own[0],
          ]);
        if (kind === "history")
          await db.query(
            `insert into public.observation_time_change_events(owner_id,observation_id,
        old_observed_at,new_observed_at,old_source,new_source,changed_by,reason)
          values($1,$2,now(),now()+interval '1 second','unknown','unknown',$3,'synthetic')`,
            [f.actors.creator.id, f.observation, f.actors.other.id],
          );
        await db.query("set local session_replication_role='origin'");
      }
      await caller(db);
      await rejected(db, requestSql, args);
      await owner(db);
      expect(
        (
          await db.query(
            "select count(*)::int n from private.test_delete_jobs where observation_id=$1",
            [f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
    }),
  );

  test("refuses stale preview, target substitution, all direct DML and GUC/backend/xid spoofing", async () =>
    isolated(async (db, f) => {
      await caller(db);
      const preview = await checked(db, f.args);
      await rejected(db, requestSql, [...f.args.slice(0, 7), {}, false]);
      const job = await checked(db, [...f.args.slice(0, 7), preview, false]);
      const other = [...f.args];
      other[5] = f.legacyObservation;
      await rejected(db, requestSql, other);
      await rejected(db, "delete from public.observations where id=$1", [f.observation]);
      await rejected(
        db,
        "update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id() where id=$1",
        [job.job_id],
      );
      await db.query("select set_config('test_delete.job_id',$1,true)", [job.job_id]);
      await rejected(db, "delete from public.observations where id=$1", [f.observation]);
      await rejected(db, "truncate public.observations cascade");
      await rejected(db, "select private.test_delete_assert_caller()");
      await owner(db);
      for (const role of ["anon", "authenticated", "service_role"]) {
        await db.query(`set local role ${role}`);
        await rejected(db, "select private.test_delete_reconcile($1,true)", [job.job_id]);
        await db.query("reset role");
      }
    }));

  test("active fence and done tombstone reject old Queue/VLF IDs and fresh client_sync replay", async () =>
    isolated(async (db, f) => {
      const job = await accepted(db, f);
      await owner(db);
      await rejected(db, "update public.observations set notes='changed' where id=$1", [
        f.observation,
      ]);
      await rejected(db, "select private.test_delete_assert_unfenced($1)", [f.observation]);
      await db.query("set local role media_upload_server");
      await rejected(
        db,
        "select private.reserve_native_media_upload($1,$2,$3,$4,$5,$6,'image/jpeg',$7)",
        [
          f.args[0],
          f.args[1],
          f.binding,
          f.observation,
          randomUUID(),
          originalBytes.length,
          originalDigest,
        ],
      );
      await db.query("reset role");
      await caller(db);
      await db.query("select private.test_delete_reconcile($1,true)", [job.job_id]);
      await owner(db);
      await rejected(
        db,
        "insert into public.observations(id,survey_id,client_sync_id) values($1,$2,$3)",
        [f.observation, f.survey, f.sync],
      );
      await rejected(
        db,
        "insert into public.observations(id,survey_id,client_sync_id) values($1,$2,$3)",
        [randomUUID(), f.survey, f.sync],
      );
    }));

  test("catalog closes tables, role, functions, mutable manifest, TRUNCATE and unknown jobs", async () =>
    isolated(async (db, f) => {
      const job = await accepted(db, f);
      await owner(db);
      const roles = (
        await db.query(
          "select rolcanlogin,rolinherit,rolbypassrls from pg_roles where rolname='test_delete_server'",
        )
      ).rows[0];
      expect(roles).toEqual({ rolcanlogin: false, rolinherit: false, rolbypassrls: false });
      await rejected(db, "update private.test_delete_jobs set identity_manifest='{}' where id=$1", [
        job.job_id,
      ]);
      await rejected(db, "truncate private.test_delete_jobs cascade");
      await caller(db);
      await rejected(db, "select private.test_delete_reconcile($1,true)", [randomUUID()]);
    }));
});

describe("v0.6 single-photo target preview", () => {
  test("resolves the native receipt and exact keys under the owner scope without changing records", async () => {
    await isolated(async (db, f) => {
      const subject = f.actors.creator.id;
      const participant = f.actors.creator.participant;
      const media = randomUUID();
      const reservation = randomUUID();
      const operation = randomUUID();
      const original = `${subject}/native-v2/${reservation}`;
      const thumbnail = `${subject}/observations/${f.observation}/derived/${media}/v1/thumbnail.webp`;
      const object = randomUUID();
      const objectKey = randomUUID();
      await db.query("set local session_replication_role='replica'");
      await db.query(
        `insert into private.media_upload_reservations
        (id,operation_id,storage_bucket,storage_path,observation_id,survey_id,participant_id,
        auth_subject,binding_id,binding_epoch,membership_generation,expected_size_bytes,
        expected_mime_type,expected_sha256,expires_at,state)
        values($1,$2,'v2-media',$3,$4,$5,$6,$7,$8,$9,1,$10,'image/jpeg',$11,
        clock_timestamp()+interval '30 minutes','finalized')`,
        [
          reservation,
          operation,
          original,
          f.observation,
          f.survey,
          participant,
          subject,
          JSON.parse(f.binding)[3],
          JSON.parse(f.binding)[4],
          originalBytes.length,
          originalDigest,
        ],
      );
      await db.query(
        `insert into public.media_assets
        (id,owner_id,observation_id,client_sync_id,media_type,media_role,storage_bucket,
        storage_path,mime_type,file_size_bytes,checksum_sha256,upload_status,uploaded_at)
        values($1,$2,$3,$4,'image','original','v2-media',$5,'image/jpeg',$6,$7,'uploaded',now())`,
        [media, subject, f.observation, operation, original, originalBytes.length, originalDigest],
      );
      await db.query(
        "insert into private.protected_media_objects(id,media_asset_id,object_class) values($1,$2,'original')",
        [object, media],
      );
      await db.query(
        "insert into private.protected_media_object_keys(id,protected_media_object_id,storage_bucket,storage_path) values($1,$2,'v2-media',$3)",
        [objectKey, object, original],
      );
      await db.query(
        `insert into private.media_creator_attributions
        (media_asset_id,participant_id,source_kind,source_reservation_id)
        values($1,$2,'native_v2_reservation',$3)`,
        [media, participant, reservation],
      );
      await db.query(
        `insert into private.media_upload_receipts
        (reservation_id,operation_id,media_asset_id,protected_object_id,protected_key_id,
        verified_size_bytes,verified_mime_type,verified_sha256)
        values($1,$2,$3,$4,$5,$6,'image/jpeg',$7)`,
        [reservation, operation, media, object, objectKey, originalBytes.length, originalDigest],
      );
      await db.query("set local session_replication_role='origin'");
      const sql = "select private.test_delete_photo_target($1,$2,$3,$4,$5) payload";
      const args = [...f.args.slice(0, 4), media];
      await caller(db);
      expect((await db.query(sql, args)).rows[0].payload).toMatchObject({
        kind: "t0_photo",
        media_id: media,
        observation_id: f.observation,
        operation_id: operation,
        reservation_id: reservation,
        original: { bucket: "v2-media", path: original, sha256: originalDigest },
        thumbnail: { bucket: "v2-media", path: thumbnail },
      });
      await rejected(db, sql, [...args.slice(0, 4), f.own[0]]);
      await rejected(db, sql, [f.actors.other.id, ...args.slice(1)]);
      await owner(db);
      const inventory =
        "select private.owner_original_custody_inventory($1,$2,$3,$4,$5,$6) payload";
      const inventoryArgs = [...f.args.slice(0, 4), f.survey, null];
      const load = async (values = inventoryArgs) =>
        (await db.query(inventory, values)).rows[0].payload;
      await db.query("set local role authenticated");
      await rejected(db, inventory, inventoryArgs);
      await db.query("set local role media_delivery_server");
      const absent = await load();
      expect(absent.rows.find((row: { id: string }) => row.id === media)).toMatchObject({
        availability: "absent",
        sha256: originalDigest,
        holds: ["unavailable"],
      });
      await db.query("reset role");
      await db.query(
        "insert into storage.objects(bucket_id,name,metadata) values('v2-media',$1,$2)",
        [original, JSON.stringify({ size: originalBytes.length, mimetype: "image/jpeg" })],
      );
      await db.query("set local role media_delivery_server");
      const payload = await load();
      expect(payload.rows.find((row: { id: string }) => row.id === media)).toMatchObject({
        lineage: "native",
        availability: "catalog_present",
        sha256: originalDigest,
        size: originalBytes.length,
        mime: "image/jpeg",
        holds: [],
      });
      expect(JSON.stringify(payload)).not.toContain(original);
      expect(JSON.stringify(payload)).not.toContain(objectKey);
      await rejected(db, inventory, [f.actors.other.id, ...inventoryArgs.slice(1)]);
      await rejected(db, inventory, [subject, "2000-01-01", ...inventoryArgs.slice(2)]);
      expect(await load([...inventoryArgs.slice(0, 4), randomUUID(), null])).toBeNull();
      await db.query("reset role");
      expect(
        (
          await db.query(
            "select count(*)::int n from private.test_delete_jobs where observation_id=$1",
            [f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (await db.query("select count(*)::int n from public.media_assets where id=$1", [media]))
          .rows[0].n,
      ).toBe(1);
    });
  });
});
