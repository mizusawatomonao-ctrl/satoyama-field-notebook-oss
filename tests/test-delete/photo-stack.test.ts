import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { afterAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createTestDeleteDb } from "../../src/lib/test-delete/server";
import { reconcilePhoto } from "../../src/lib/test-delete/photo-server";
import {
  createOwnerObservationDeleteServer,
  reconcileObservation,
} from "../../src/lib/test-delete/observation-server";
import { nativeVideo } from "../fixtures/native-video";
import { createPhotoStorage } from "../../src/lib/test-delete/photo-storage";
import { createUploadIdentityVerifier } from "../../src/lib/media/native-v2/identity";
import { createOriginalVerifier } from "../../src/lib/media/native-v2/storage";
import { nativeUpload } from "../../src/lib/media/native-v2/protocol";
import { ensureThumbnail } from "../../src/lib/media/thumbnail/service";
import { createThumbnailStorage } from "../../src/lib/media/thumbnail/prepare";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { finalizationFixture } from "../fixtures/r3-finalization";
import { cleanupFinalizationFixture, dedicatedUploadCaller } from "../fixtures/r3-server";
import { DATABASE_URL } from "../rls/config";
import { claims } from "../fixtures/m3-media";
import { dedicatedDeliveryCaller } from "../fixtures/m4b-server";
import { createStoragePreparer } from "../../src/lib/media/delivery/storage";
import { deliver } from "../../src/lib/media/delivery/protocol";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createDerivativeValidator } from "../../src/lib/media/delivery/derivative-validator";
import { createRetirementStorage } from "../../src/lib/media/original-custody/retirement-storage";
import { readBack } from "../../src/lib/media/original-custody/browser";
import { createRetirementWorkflow, type Target } from "../../tools/original-retirement/workflow";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";

afterAll(closeDb);
const digest = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
async function reached(gate: Promise<void>, pending: ReturnType<typeof reconcilePhoto>) {
  await Promise.race([
    gate,
    pending.then((result) => {
      throw new Error(`Reconciliation finished before the control point: ${result.status}`);
    }),
  ]);
}
async function fixture(bundle = false, legacy = true) {
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const server = createClient(SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `delete-photo-${randomUUID()}@stack-test.local`;
  const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!photo" });
  if (error || !data.session || !data.user) throw new Error("signup failed");
  const installation = randomUUID();
  const context = await client.rpc("ensure_device_installation_context", {
    p_installation_id: installation,
  });
  const headers = {
    authorization: `Bearer ${data.session.access_token}`,
    "x-installation-id": installation,
    "x-auth-context-id": context.data[0].auth_context_id,
  };
  const verify = createUploadIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY);
  const request = () => new Request("http://local/photo-delete", { headers });
  const identity = await verify(request(), AbortSignal.timeout(5000));
  const upload = await dedicatedUploadCaller();
  const role = `photo_delete_${randomUUID().replaceAll("-", "")}`,
    password = randomUUID();
  await admin.query(
    `create role ${role} login noinherit password '${password}'; grant test_delete_server to ${role}`,
  );
  const url = new URL(DATABASE_URL);
  url.username = role;
  url.password = password;
  const config = { connectionString: url.toString() };
  const db = createTestDeleteDb(config);
  const seed = await admin.connect();
  let f!: Awaited<ReturnType<typeof finalizationFixture>>;
  try {
    await seed.query("begin");
    f = await finalizationFixture(seed, { creator: { id: data.user.id, email } });
    await seed.query("set local session_replication_role='replica'");
    if (bundle) {
      const observation = randomUUID();
      await seed.query(
        `insert into public.observations(id,observer_id,creator_participant_id,survey_id,client_sync_id,current_vernacular_name)
        values($1,$2,$3,$4,$5,'本人が選ぶ未採用観察')`,
        [observation, data.user.id, f.actors.creator.participant, f.survey, randomUUID()],
      );
      f = { ...f, observation };
    }
    await seed.query(
      `insert into private.official_survey_create_operations(creator_participant_id,operation_id,survey_id,program_id,site_id,requested_start_mode,effective_started_at,effective_time_zone,created_at)
      values($1,$2,$3,$4,$5,'server_time',now(),'Asia/Tokyo',now()-interval '1 second')`,
      [f.actors.creator.participant, randomUUID(), f.survey, f.program, f.site],
    );
    await seed.query("set local session_replication_role='origin'");
    if (legacy)
      await seed.query(
        `insert into private.test_delete_scopes(auth_subject,participant_id,survey_id,stage,created_from,created_until,lineage,review_sha256,reviewed_at,scientific_nonadoption_confirmed,external_use_review_complete,enabled)
      values($1,$2,$3,'T0',now()-interval '1 day',now()+interval '1 day','official_operation',$4,now(),true,true,true)`,
        [data.user.id, f.actors.creator.participant, f.survey, "ab".repeat(32)],
      );
    await seed.query("commit");
  } finally {
    await seed.query("rollback");
    seed.release();
  }
  const original = createOriginalVerifier(SUPABASE_URL, key);
  const bytes = await sharp({ create: { width: 900, height: 600, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const objects: string[] = [];
  async function add(input = { bytes, mime: "image/png" }) {
    const operationId = randomUUID();
    const r = await upload.db.reserve(
      identity,
      {
        observationId: f.observation,
        operationId,
        size: input.bytes.length,
        mime: input.mime,
        sha256: digest(input.bytes),
      },
      AbortSignal.timeout(5000),
    );
    objects.push(r.storage_path);
    const put = await client.storage
      .from("v2-media")
      .upload(r.storage_path, input.bytes, { contentType: input.mime, upsert: false });
    expect(put.error).toBeNull();
    const verified = await original(r, AbortSignal.timeout(5000));
    const finished = await upload.db.finish(
      identity,
      { operationId, reservationId: r.id },
      verified,
      AbortSignal.timeout(5000),
    );
    if (!finished.receipt) throw new Error("receipt missing");
    const mediaId = finished.receipt.media_asset_id;
    const thumbnail = `${identity.subject}/observations/${f.observation}/derived/${mediaId}/v1/${input.mime.startsWith("video/") ? "poster" : "thumbnail"}.webp`;
    objects.push(thumbnail);
    return { mediaId, r, thumbnail, ref: { operationId, reservationId: r.id } };
  }
  const generate = (mediaId: string, storage = createThumbnailStorage(SUPABASE_URL, key)) =>
    ensureThumbnail(
      new Request(`http://local/api/media/${mediaId}/thumbnail`, { method: "POST", headers }),
      mediaId,
      { verify, allowsAccount: () => true, db: upload.db, storage },
    );
  const admit = async (mediaId: string) => {
    const requestId = randomUUID();
    const preview = await db.photoUi(identity, "preview", f.observation, mediaId, requestId);
    const job = await db.photoUi(
      identity,
      "request",
      f.observation,
      mediaId,
      requestId,
      preview.manifest,
    );
    return { jobId: job.job_id as string, requestId, manifest: preview.manifest };
  };
  const storage = createPhotoStorage(SUPABASE_URL, key);
  return {
    headers,
    f,
    identity,
    db,
    storage,
    key,
    server,
    client,
    upload,
    bytes,
    add,
    generate,
    admit,
    config,
    async editBody(notes: string) {
      const c = await admin.connect();
      try {
        await c.query("begin");
        await claims(c, f.actors.creator);
        await c.query("set local role authenticated");
        await c.query("update public.observations set notes=$1 where id=$2", [
          notes,
          f.observation,
        ]);
        await c.query("commit");
      } finally {
        await c.query("rollback");
        c.release();
      }
    },
    async replay(input: unknown) {
      return nativeUpload(
        new Request("http://local/upload", {
          method: "POST",
          headers,
          body: JSON.stringify(input),
        }),
        { verify, db: upload.db, original, resumeEnabled: true },
      );
    },
    async close() {
      await server.storage.from("v2-media").remove(objects);
      const c = await admin.connect();
      try {
        await c.query("begin; set local session_replication_role='replica'");
        await c.query("delete from private.test_delete_tombstones where auth_subject=$1", [
          identity.subject,
        ]);
        await c.query(
          "delete from private.test_delete_jobs where auth_subject=$1 and parent_job_id is not null",
          [identity.subject],
        );
        await c.query("delete from private.test_delete_jobs where auth_subject=$1", [
          identity.subject,
        ]);
        await c.query("delete from private.test_delete_scopes where auth_subject=$1", [
          identity.subject,
        ]);
        await c.query("delete from private.test_delete_candidates where auth_subject=$1", [
          identity.subject,
        ]);
        await c.query("delete from private.test_delete_owner_accounts where auth_subject=$1", [
          identity.subject,
        ]);
        await c.query("delete from private.official_survey_create_operations where survey_id=$1", [
          f.survey,
        ]);
        await c.query("commit");
      } finally {
        await c.query("rollback");
        c.release();
      }
      await cleanupFinalizationFixture(f);
      await upload.close();
      await admin.query(`drop role ${role}`);
    },
  };
}

describe.skipIf(!STACK_AVAILABLE)("C uses the official Storage API on the exact original", () => {
  async function externalProof(bytes: Buffer, row: Parameters<typeof readBack>[0]) {
    const file = new File([new Uint8Array(bytes)], "external.png", { type: "image/png" });
    const read = await readBack(row, file, "fixture external", () => {});
    return read.state === "match"
      ? {
          digest: read.sha256,
          size: bytes.length,
          metadata: read.metadata ?? undefined,
          metadataState: read.metadataState,
        }
      : read.state === "mismatch"
        ? { state: "mismatch" as const }
        : null;
  }

  async function removeRetirementFixture(subject: string, operation: string) {
    const reset = await admin.connect();
    try {
      await reset.query("begin; set local session_replication_role='replica'");
      await reset.query("delete from private.original_retirement_events where operation_id=$1", [
        operation,
      ]);
      await reset.query(
        "delete from private.original_retirement_drain_receipts where operation_id=$1",
        [operation],
      );
      await reset.query("delete from private.original_retirements where id=$1", [operation]);
      await reset.query("delete from private.original_retirement_control where subject=$1", [
        subject,
      ]);
      await reset.query("commit");
    } finally {
      await reset.query("rollback");
      reset.release();
    }
  }

  async function recordDrainBatch(operations: string[], approval: string, evidence: string) {
    const receipt = await admin.query(
      `with checked as (select statement_timestamp() as verified_at)
      insert into private.original_retirement_drain_receipts
        (operation_id,storage_identity,after_attempt,verified_at,valid_until,evidence_reference)
      select r.id,r.storage_identity,coalesce(previous.attempt,0),checked.verified_at,
        checked.verified_at+interval '5 minutes',$3
      from private.original_retirements r cross join checked
      left join lateral (
        select e.attempt,(e.evidence->>'until')::timestamptz as valid_until
        from private.original_retirement_events e
        where e.operation_id=r.id and e.event='delete_started'
        order by e.attempt desc limit 1
      ) previous on true
      where r.id=any($1::uuid[]) and r.approval_sha256=$2
        and r.state in ('retirement_pending','retirement_uncertain')
        and (previous.attempt is null or previous.valid_until<=checked.verified_at)
        and r.storage_identity=private.original_retirement_catalog_identity(r.bucket,r.path)
        and not exists(select 1 from private.original_retirement_events e where e.operation_id=r.id
          and e.event in ('confirmed_absent','reappeared'))
      on conflict(operation_id) do update set
        storage_identity=excluded.storage_identity,after_attempt=excluded.after_attempt,
        verified_at=excluded.verified_at,valid_until=excluded.valid_until,
        evidence_reference=excluded.evidence_reference
      returning operation_id,after_attempt,evidence_reference`,
      [operations, approval, evidence],
    );
    return receipt.rows;
  }

  it("disposes a native retired attachment, then uses its typed history in a mixed observation", async () => {
    const x = await fixture(true, false);
    const operation = randomUUID();
    const approval = "ac".repeat(32);
    const subject = x.identity.subject;
    const actor = x.f.actors.creator.participant;
    const signal = () => AbortSignal.timeout(30_000);
    const target = { observationId: x.f.observation, requestId: randomUUID() };
    let generation: string | undefined;
    const ownedMedia: string[] = [];
    try {
      const selected = await x.add();
      const other = await x.add();
      ownedMedia.push(selected.mediaId, other.mediaId);
      expect((await x.generate(selected.mediaId)).status).toBe(204);
      expect((await x.generate(other.mediaId)).status).toBe(204);
      const setup = await admin.connect();
      try {
        await setup.query("begin; set local session_replication_role='replica'");
        await setup.query(
          "delete from public.session_memberships where survey_id=$1 and participant_id<>$2",
          [x.f.survey, actor],
        );
        await setup.query(
          `update private.media_upload_reservations set created_at=now()-interval '2 hours',
          expires_at=now()-interval '1 hour' where id=any($1::uuid[])`,
          [[selected.r.id, other.r.id]],
        );
        await setup.query("commit");
      } finally {
        await setup.query("rollback");
        setup.release();
      }
      await admin.query(
        "insert into private.original_retirement_control(subject,admit_until,delete_until) values($1,now()+interval '1 hour',now()+interval '1 hour')",
        [subject],
      );
      const workflow = createRetirementWorkflow({
        entry: (action, item, input) =>
          x.db.retireOriginal(x.identity, action, item.survey, item.id, item.operation, input),
        storage: createRetirementStorage(SUPABASE_URL, x.key),
        external: (row) => externalProof(x.bytes, row),
      });
      const planned = await workflow.plan(
        {
          id: selected.mediaId,
          survey: x.f.survey,
          observation: x.f.observation,
          operation,
          lineage: "native",
          mime: "image/png",
          sha256: digest(x.bytes),
          size: x.bytes.length,
          fingerprint: null,
          checks: { external: false, display: false, metadata: false },
          hold: null,
        },
        signal(),
      );
      expect(planned.hold).toBeNull();
      expect(await workflow.process("stage", planned, approval, signal())).toMatchObject({
        state: "retirement_pending",
        hold: null,
      });
      expect(await recordDrainBatch([operation], approval, "fixture original only")).toHaveLength(
        1,
      );
      expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
        state: "server_original_retired",
        hold: null,
      });
      await admin.query("select private.test_delete_manage_owner_account($1,$2,true)", [
        subject,
        actor,
      ]);
      const types = ["mixed_observation", "retired_preview"];
      generation = (
        await admin.query(
          `select private.disposal_configure(generation,$2,$1)::text generation
        from private.disposal_authority`,
          [new URL(x.config.connectionString).username, types],
        )
      ).rows[0].generation;
      const run = createOwnerObservationDeleteServer(
        {
          TEST_DELETE_UI_ENABLED: "true",
          TEST_DELETE_NO_MEDIA_ENABLED: "true",
          TEST_DELETE_OBSERVATION_ENABLED: "true",
          TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED: "true",
          TEST_DELETE_DATABASE_URL: x.config.connectionString,
          TEST_DELETE_DISPOSAL_AUTHORITY: JSON.stringify({ version: 1, generation, types }),
          NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
          NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: SUPABASE_ANON_KEY,
          NATIVE_MEDIA_UPLOAD_STORAGE_KEY: x.key,
        },
        x.db,
      );
      const request = () => new Request("http://local/disposal", { headers: x.headers });
      const gallery = await admin.connect();
      try {
        await gallery.query("begin");
        await gallery.query("select 1 from public.observations where id=$1 for share", [
          target.observationId,
        ]);
        expect(await x.db.candidate(x.identity, target.observationId, undefined)).toMatchObject({
          status: "candidate",
          stopAvailable: true,
        });
        await expect(x.db.candidate(x.identity, target.observationId, true)).rejects.toThrow(
          "test_delete_unavailable",
        );
      } finally {
        await gallery.query("rollback");
        gallery.release();
      }
      const attachment = { ...target, mediaId: selected.mediaId };
      expect(await run(request(), { action: "preview", ...attachment })).toEqual({
        status: "needs_check",
      });
      await admin.query(
        `insert into private.media_disposal_drain_receipts
        values('v2-media',$1,private.media_disposal_catalog('v2-media',$1),$2,0,clock_timestamp(),
          clock_timestamp()+interval '5 minutes','fixture completed thumbnail POST')`,
        [selected.thumbnail, operation],
      );
      const preview = await run(request(), { action: "preview", ...attachment });
      expect(preview).toMatchObject({
        status: "preview",
        summary: { disposal: { originals: 0, retired: 1, displays: 1 } },
      });
      if (preview.status !== "preview") throw new Error("native C display preview refused");
      expect(
        await run(request(), {
          action: "confirm",
          ...attachment,
          token: preview.token,
          confirmationVersion: 3,
          confirmed: true,
        }),
      ).toMatchObject({ status: "done", requestId: target.requestId });
      const storage = x.server.storage.from("v2-media");
      expect((await storage.download(selected.thumbnail)).error).not.toBeNull();
      expect((await storage.download(other.r.storage_path)).error).toBeNull();
      expect(
        (
          await admin.query("select 1 from private.media_disposal_claims where path=$1", [
            selected.r.storage_path,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await admin.query(
            "select live_media_id,live_observation_id from private.original_retirements where id=$1",
            [operation],
          )
        ).rows,
      ).toEqual([{ live_media_id: null, live_observation_id: target.observationId }]);
      const whole = { observationId: target.observationId, requestId: randomUUID() };
      expect(await run(request(), { action: "preview", ...whole })).toEqual({
        status: "needs_check",
      });
      await admin.query(
        `insert into private.media_disposal_drain_receipts
        select 'v2-media',p,private.media_disposal_catalog('v2-media',p),$2,0,clock_timestamp(),
          clock_timestamp()+interval '5 minutes','fixture finalized upload and completed thumbnail POST'
        from unnest($1::text[]) p`,
        [[other.r.storage_path, other.thumbnail], other.ref.operationId],
      );
      const mixed = await run(request(), { action: "preview", ...whole });
      expect(mixed).toMatchObject({
        status: "preview",
        summary: { disposal: { originals: 1, displays: 1, wholeObservation: true } },
      });
      if (mixed.status !== "preview") throw new Error("native mixed preview refused");
      expect(
        await run(request(), {
          action: "confirm",
          ...whole,
          token: mixed.token,
          confirmationVersion: 3,
          confirmed: true,
        }),
      ).toMatchObject({ status: "done", requestId: whole.requestId });
      expect((await storage.download(other.r.storage_path)).error).not.toBeNull();
      expect(
        (
          await admin.query("select id from public.observations where id=$1", [
            target.observationId,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await admin.query(
            "select live_media_id,live_observation_id from private.original_retirements where id=$1",
            [operation],
          )
        ).rows,
      ).toEqual([{ live_media_id: null, live_observation_id: null }]);
      expect(
        (
          await admin.query(
            "select live_observation_id from private.media_upload_reservations where id=any($1::uuid[])",
            [[selected.r.id, other.r.id]],
          )
        ).rows,
      ).toEqual([{ live_observation_id: null }, { live_observation_id: null }]);
    } finally {
      if (generation)
        await admin.query("select private.disposal_configure($1,'{}',null)", [generation]);
      const cleanup = await admin.connect();
      try {
        await cleanup.query("begin; set local session_replication_role='replica'");
        await cleanup.query(
          `delete from private.media_disposal_claims where job_id in
          (select id from private.test_delete_jobs where auth_subject=$1)`,
          [subject],
        );
        await cleanup.query(
          `delete from private.media_disposal_tombstones where job_id in
          (select id from private.test_delete_jobs where auth_subject=$1)`,
          [subject],
        );
        await cleanup.query(
          `delete from private.media_disposal_drain_receipts where operation_id=$1
          or operation_id in (select operation_id from private.media_upload_reservations where auth_subject=$2)`,
          [operation, subject],
        );
        await cleanup.query(
          `delete from private.protected_media_object_keys where protected_media_object_id in
          (select id from private.protected_media_objects where disposal_detached and media_asset_id=any($1::uuid[]))`,
          [ownedMedia],
        );
        await cleanup.query(
          "delete from private.protected_media_objects where disposal_detached and media_asset_id=any($1::uuid[])",
          [ownedMedia],
        );
        await cleanup.query("commit");
      } finally {
        await cleanup.query("rollback");
        cleanup.release();
      }
      await removeRetirementFixture(subject, operation);
      await x.close();
    }
  });

  it("plans a sealed legacy original with both windows closed and preserves its ICC preview on retirement", async () => {
    const x = await fixture();
    const signal = () => AbortSignal.timeout(45_000);
    const operation = randomUUID(),
      id = randomUUID(),
      readiness = randomUUID(),
      seal = randomUUID();
    const subject = x.identity.subject;
    const { survey, observation, program } = x.f;
    const actor = x.f.actors.creator.participant;
    const original = `${subject}/fixture/${id}.png`;
    const display = `${subject}/fixture/${id}/preview.webp`;
    const digestValue = digest(x.bytes),
      approval = "b".repeat(64);
    const trusted = createRetirementStorage(SUPABASE_URL, x.key);
    try {
      const derivative = await sharp(x.bytes)
        .withIccProfile("srgb")
        .webp()
        .toBuffer({ resolveWithObject: true });
      expect(
        (
          await x.server.storage
            .from("media")
            .upload(original, x.bytes, { contentType: "image/png" })
        ).error,
      ).toBeNull();
      expect(
        (
          await x.server.storage
            .from("media")
            .upload(display, derivative.data, { contentType: "image/webp" })
        ).error,
      ).toBeNull();
      const seed = await admin.connect();
      try {
        await seed.query("begin; set local session_replication_role='replica'");
        await seed.query(
          `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,storage_bucket,
          storage_path,mime_type,file_size_bytes,original_filename,checksum_sha256,upload_status,uploaded_at)
          values($1,$2,$3,$7,'image','media',$4,'image/png',$5,'fixture.png',$6,'uploaded',now())`,
          [id, subject, observation, original, x.bytes.length, digestValue, randomUUID()],
        );
        await seed.query(
          `insert into private.media_creator_attributions
          (media_asset_id,participant_id,source_kind,source_legacy_owner_id)
          values($1,$2,'legacy_owner_mapping',$3)`,
          [id, actor, subject],
        );
        await seed.query(
          `insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size)
          values($1,'preview',1,$2,'image/webp',$3,$4,$5)`,
          [id, display, derivative.info.width, derivative.info.height, derivative.data.length],
        );
        await seed.query(
          `with objects as (
          insert into private.protected_media_objects(media_asset_id,object_class,derivative_kind,profile_version)
          values($1,'original',null,null),($1,'derivative','preview',1) returning id,object_class
        ) insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
          select id,'media',case object_class when 'original' then $2 else $3 end from objects`,
          [id, original, display],
        );
        await seed.query(
          `insert into private.cutover_readiness_artifacts
          (id,survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
          values($1,$2,$3,1,1,$4,now())`,
          [readiness, survey, program, digestValue],
        );
        await seed.query(
          `insert into private.media_storage_seals(survey_id,operation_id,authorized_actor,audit_reference)
          values($1,$2,$3,$4)`,
          [survey, seal, actor, randomUUID()],
        );
        await seed.query(
          `insert into private.m6_selected_seal_receipts
          (survey_id,approval_revision,readiness_id,operation_id,source_snapshot,byte_evidence,sealed_at)
          values($1,1,$2,$3,'{}',$4,now())`,
          [
            survey,
            readiness,
            seal,
            JSON.stringify({
              results: [
                {
                  media_id: id,
                  object_class: "original",
                  media_role: "original",
                  bucket: "media",
                  key: original,
                  status: "MATCH",
                  retrieval_complete: true,
                  observed_byte_size: x.bytes.length,
                  observed_sha256: digestValue,
                },
              ],
            }),
          ],
        );
        await seed.query(
          `insert into private.legacy_survey_cutover_completions
          (survey_id,operation_id,correlation_id,readiness_id,program_id,manifest_digest_sha256,
            actor_participant_id,recorded_creator_participant_id,creator_membership_generation,
            cutover_at,from_authz_version,to_authz_version,legacy_started_at,legacy_field_end_version,actual_field_finish_known)
          values($1,$2,$2,$3,$4,$5,$6,$6,1,now(),1,2,now(),0,false)`,
          [survey, randomUUID(), readiness, program, digestValue, actor],
        );
        await seed.query("commit");
      } finally {
        await seed.query("rollback");
        seed.release();
      }
      expect((await x.server.storage.from("media").remove([original])).error).toBeTruthy();
      await admin.query("insert into private.original_retirement_control(subject) values($1)", [
        subject,
      ]);
      const workflow = createRetirementWorkflow({
        entry: (action, item, input) =>
          x.db.retireOriginal(x.identity, action, item.survey, item.id, item.operation, input),
        storage: trusted,
        external: (row) => externalProof(x.bytes, row),
      });
      const plan = await workflow.plan(
        {
          id,
          survey,
          observation,
          lineage: "legacy",
          operation,
          sha256: digestValue,
          size: x.bytes.length,
          mime: "image/png",
          fingerprint: null,
          checks: { external: false, display: false, metadata: false },
          hold: null,
        },
        signal(),
      );
      expect(plan).toMatchObject({
        hold: null,
        checks: { external: true, display: true, metadata: true },
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(
        (await admin.query("select id from private.original_retirements where id=$1", [operation]))
          .rowCount,
      ).toBe(0);
      await admin.query(
        `update private.original_retirement_control
        set admit_until=now()+interval '1 hour', delete_until=now()+interval '1 hour'
        where subject=$1`,
        [subject],
      );
      expect(await workflow.process("stage", plan, approval, signal())).toMatchObject({
        state: "retirement_pending",
        hold: null,
      });
      await admin.query(
        `insert into private.original_retirement_drain_receipts(operation_id,storage_identity,valid_until,evidence_reference)
        select id,storage_identity,now()+interval '5 minutes','isolated synthetic legacy Storage'
        from private.original_retirements where id=$1`,
        [operation],
      );
      expect(await workflow.process("execute", plan, approval, signal())).toMatchObject({
        state: "server_original_retired",
        retiredLogicalBytes: x.bytes.length,
      });
      expect((await x.server.storage.from("media").download(original)).error).toBeTruthy();
      const retained = await x.server.storage.from("media").download(display);
      expect(retained.error).toBeNull();
      expect(digest(new Uint8Array(await retained.data!.arrayBuffer()))).toBe(
        digest(derivative.data),
      );
      expect((await x.server.storage.from("media").remove([display])).error).toBeTruthy();
      expect(
        (
          await admin.query(
            `select e.byte_evidence->'results'->0->>'status' historical,
        s.operation_id seal, a.source_kind, m.checksum_sha256 from private.media_storage_seals s
        join private.m6_selected_seal_receipts e on e.survey_id=s.survey_id
        join public.observations o on o.survey_id=s.survey_id
        join public.media_assets m on m.observation_id=o.id
        join private.media_creator_attributions a on a.media_asset_id=m.id where m.id=$1`,
            [id],
          )
        ).rows,
      ).toEqual([
        {
          historical: "MATCH",
          seal,
          source_kind: "legacy_owner_mapping",
          checksum_sha256: digestValue,
        },
      ]);
    } finally {
      await removeRetirementFixture(subject, operation);
      const reset = await admin.connect();
      try {
        await reset.query("begin; set local session_replication_role='replica'");
        await reset.query(
          "delete from private.legacy_survey_cutover_completions where survey_id=$1",
          [survey],
        );
        await reset.query("delete from private.m6_selected_seal_receipts where survey_id=$1", [
          survey,
        ]);
        await reset.query("delete from private.media_storage_seals where survey_id=$1", [survey]);
        await reset.query("delete from private.cutover_readiness_artifacts where id=$1", [
          readiness,
        ]);
        await reset.query(
          `delete from private.protected_media_object_keys k using private.protected_media_objects o
          where k.protected_media_object_id=o.id and o.media_asset_id=$1`,
          [id],
        );
        await reset.query("delete from private.protected_media_objects where media_asset_id=$1", [
          id,
        ]);
        await reset.query(
          "delete from private.media_creator_attributions where media_asset_id=$1",
          [id],
        );
        await reset.query("delete from public.media_derivatives where media_asset_id=$1", [id]);
        await reset.query("delete from public.media_assets where id=$1", [id]);
        await reset.query("commit");
      } finally {
        await reset.query("rollback");
        reset.release();
      }
      await x.server.storage.from("media").remove([original, display]);
      await x.close();
    }
  });

  it("recovers the same operation after each failed attempt without changing its audit history", async () => {
    const x = await fixture();
    const signal = () => AbortSignal.timeout(45_000);
    const approval = "a".repeat(64);
    const operation = randomUUID();
    const secondOperation = randomUUID();
    try {
      const selected = await x.add();
      const second = await x.add();
      const other = await x.add();
      const target: Target = {
        id: selected.mediaId,
        observation: x.f.observation,
        survey: x.f.survey,
        operation,
        lineage: "native",
        mime: "image/png",
        sha256: digest(x.bytes),
        size: x.bytes.length,
        fingerprint: null,
        checks: { external: false, display: false, metadata: false },
        hold: null,
      };
      const trusted = createRetirementStorage(SUPABASE_URL, x.key);
      let deletes = 0;
      let disconnect = false;
      let loseClaim = false;
      let wrongFile = false;
      let changedOriginal = false;
      let expiredAuth = false;
      let preTransportFailure = false;
      let simulateReappearance = false;
      let priorClaim = "";
      let claimExpiry = 0;
      const workflow = createRetirementWorkflow({
        async entry(action, item, input) {
          const view = await x.db.retireOriginal(
            expiredAuth ? { ...x.identity, expiresAt: "2000-01-01T00:00:00Z" } : x.identity,
            action,
            item.survey,
            item.id,
            item.operation,
            input,
          );
          if ((action === "claim" || action === "recover") && view?.claimed) {
            claimExpiry = Date.parse(view.validUntil as string);
            if (loseClaim) {
              priorClaim = (input as { claim: string }).claim;
              throw new Error("commit acknowledgment missing");
            }
          }
          return view;
        },
        storage: {
          ...trusted,
          async original(manifest, active) {
            if (changedOriginal) return "different";
            return simulateReappearance ? "match" : trusted.original(manifest, active);
          },
          async removeOriginal(manifest, claim, active) {
            if (preTransportFailure) {
              // Exercise Storage with the old header while the replacement
              // claim is active. The current request never leaves the client.
              await expect(trusted.removeOriginal(manifest, priorClaim, active)).rejects.toThrow();
              priorClaim = claim;
              throw new Error("transport failed before sending DELETE");
            }
            deletes++;
            await trusted.removeOriginal(manifest, claim, active);
            if (disconnect) throw new Error("response lost");
          },
        },
        external: (row) => externalProof(wrongFile ? Buffer.alloc(x.bytes.length) : x.bytes, row),
      });
      await expect(
        x.db.retireOriginal(x.identity, "plan", target.survey, target.id, operation),
      ).rejects.toThrow();
      await admin.query("insert into private.original_retirement_control(subject) values($1)", [
        x.identity.subject,
      ]);
      await expect(
        x.db.retireOriginal(
          { ...x.identity, subject: randomUUID() },
          "plan",
          target.survey,
          target.id,
          operation,
        ),
      ).rejects.toThrow();
      await expect(workflow.plan(target, signal())).resolves.toMatchObject({
        hold: "upload_operation",
      });
      // This fixture advances the R3 reservation clock without altering any receipt.
      const seed = await admin.connect();
      try {
        await seed.query("begin; set local session_replication_role='replica'");
        await seed.query(
          "update private.media_upload_reservations set created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' where id=any($1::uuid[])",
          [[selected.r.id, second.r.id]],
        );
        await seed.query("commit");
      } finally {
        await seed.query("rollback");
        seed.release();
      }
      await expect(workflow.plan(target, signal())).resolves.toMatchObject({
        hold: "display_missing",
        checkStatus: { external: "not_checked", display: "failed", metadata: "not_checked" },
      });
      expect((await x.generate(target.id)).status).toBe(204);
      expect((await x.generate(second.mediaId)).status).toBe(204);
      wrongFile = true;
      expect(await workflow.plan(target, signal())).toMatchObject({
        hold: "external_readback",
        holdDetail: "external_mismatch",
        checkStatus: { external: "failed", display: "not_checked", metadata: "not_checked" },
      });
      wrongFile = false;
      const planned = await workflow.plan(target, signal());
      expect(planned).toMatchObject({
        hold: null,
        checks: { external: true, display: true, metadata: true },
      });
      expect(planned.fingerprint).toBeTruthy();
      expect(await workflow.process("stage", planned, approval, signal())).toMatchObject({
        hold: "admission_closed",
      });
      const secondPlan = await workflow.plan(
        { ...target, id: second.mediaId, operation: secondOperation },
        signal(),
      );
      await admin.query(
        "update private.original_retirement_control set admit_until=now()+interval '1 hour',delete_until=now()+interval '1 hour'",
      );
      const deliveryBeforeStage = await dedicatedDeliveryCaller();
      const originalSelection = (media: string) =>
        ({ media, objectClass: "original", version: null, range: null }) as const;
      try {
        const pending = await deliveryBeforeStage.db.resolve(
          x.identity,
          originalSelection(planned.id),
          signal(),
        );
        const releasing = await deliveryBeforeStage.db.resolve(
          x.identity,
          originalSelection(secondPlan.id),
          signal(),
        );
        await deliveryBeforeStage.db.finalize(
          releasing,
          x.identity,
          originalSelection(secondPlan.id),
          signal(),
        );
        expect(await workflow.process("stage", planned, approval, signal())).toMatchObject({
          state: "retirement_pending",
          hold: null,
        });
        expect(await workflow.process("stage", secondPlan, approval, signal())).toMatchObject({
          state: "retirement_pending",
          hold: null,
        });
        expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
          hold: "drain_unverified",
          holdDetail: "original_delivery_active",
        });
        await deliveryBeforeStage.db.discard(pending);
      } finally {
        await deliveryBeforeStage.close();
      }
      await expect(workflow.plan(planned, signal())).resolves.toMatchObject({
        holdDetail: "existing_retirement_operation",
      });
      expect(await workflow.process("execute", secondPlan, approval, signal())).toMatchObject({
        hold: "drain_unverified",
        holdDetail: "original_delivery_active",
      });
      await expect(x.admit(target.id)).rejects.toThrow();
      await expect(x.admit(other.mediaId)).rejects.toThrow();
      await expect(
        x.db.bundleUi(x.identity, "preview", x.f.observation, randomUUID()),
      ).rejects.toThrow();
      expect((await x.generate(target.id)).status).toBe(404);
      expect(
        (
          await x.server.storage.from("v2-media").upload(selected.r.storage_path, x.bytes, {
            contentType: "image/png",
            upsert: true,
          })
        ).error,
      ).toBeTruthy();
      await expect(workflow.process("execute", planned, approval, signal())).resolves.toMatchObject(
        {
          hold: "drain_unverified",
        },
      );
      expect(deletes).toBe(0);
      expect(
        await recordDrainBatch([operation, secondOperation], approval, "isolated shared drain"),
      ).toEqual(
        expect.arrayContaining(
          [operation, secondOperation].map((id) => ({
            operation_id: id,
            after_attempt: 0,
            evidence_reference: "isolated shared drain",
          })),
        ),
      );
      await admin.query(
        `update private.original_retirement_drain_receipts set
          storage_identity=jsonb_set(storage_identity,'{version}','"fixture-wrong-version"')
          where operation_id=$1`,
        [operation],
      );
      expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
        holdDetail: "drain_identity_mismatch",
      });
      await recordDrainBatch([operation], approval, "isolated restored identity");
      await admin.query(
        `update private.original_retirement_drain_receipts set
          verified_at=now()-interval '2 seconds',valid_until=now()-interval '1 second'
          where operation_id=$1`,
        [operation],
      );
      expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
        holdDetail: "drain_expired",
        outcome: "expired",
      });
      expect(deletes).toBe(0);
      await recordDrainBatch([operation], approval, "isolated current readback");
      // The database commits attempt 1, but the caller loses the acknowledgement.
      loseClaim = true;
      expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
        state: "retirement_uncertain",
      });
      expect(deletes).toBe(0);
      expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
        hold: "absence_unverified",
      });
      expect(deletes).toBe(0);
      loseClaim = false;
      expect(
        (await x.server.storage.from("v2-media").download(selected.r.storage_path)).error,
      ).toBeNull();
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        hold: "prior_claim_active",
      });
      expect(await recordDrainBatch([operation], approval, "too early")).toEqual([]);
      await delay(Math.max(0, claimExpiry - Date.now()) + 100);
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        hold: "prior_delete_unverified",
      });
      const firstAudit = await admin.query(
        "select event,attempt,evidence from private.original_retirement_events where operation_id=$1 order by attempt,event",
        [operation],
      );
      expect(firstAudit.rows.map(({ event, attempt }) => [event, attempt])).toEqual([
        ["delete_started", 1],
        ["uncertain", 1],
      ]);
      expect(
        await recordDrainBatch([operation], approval, "isolated attempt 1 drained"),
      ).toMatchObject([{ operation_id: operation, after_attempt: 1 }]);

      // Attempt 2 commits, but the current DELETE fails before transport.
      preTransportFailure = true;
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        state: "retirement_uncertain",
        hold: "outcome_unknown",
      });
      preTransportFailure = false;
      expect(deletes).toBe(0);
      expect(
        (await x.server.storage.from("v2-media").download(selected.r.storage_path)).error,
      ).toBeNull();
      await delay(Math.max(0, claimExpiry - Date.now()) + 100);
      expect(
        await recordDrainBatch([operation], approval, "isolated attempt 2 drained"),
      ).toMatchObject([{ operation_id: operation, after_attempt: 2 }]);

      wrongFile = true;
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        hold: "external_readback",
      });
      wrongFile = false;
      changedOriginal = true;
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        hold: "storage_identity_unverified",
      });
      changedOriginal = false;
      expiredAuth = true;
      expect((await workflow.process("recover", planned, approval, signal())).hold).toBeTruthy();
      expiredAuth = false;
      expect(
        await workflow.process(
          "recover",
          { ...planned, fingerprint: "0".repeat(64) },
          approval,
          signal(),
        ),
      ).toMatchObject({ hold: "plan_changed" });
      expect(await workflow.process("recover", planned, "c".repeat(64), signal())).toMatchObject({
        hold: "plan_changed",
      });
      await admin.query("update private.original_retirement_control set delete_until=null");
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        hold: "delete_window_closed",
      });
      expect(deletes).toBe(0);
      await admin.query(
        "update private.original_retirement_control set admit_until=null,delete_until=now()+interval '1 hour'",
      );
      disconnect = true;
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        state: "retirement_uncertain",
      });
      expect(deletes).toBe(1);
      await admin.query(
        "update private.original_retirement_control set admit_until=null,delete_until=null",
      );
      expect(await workflow.process("reconcile", planned, approval, signal())).toMatchObject({
        state: "server_original_retired",
        retiredLogicalBytes: x.bytes.length,
        hold: null,
      });
      const history = await admin.query(
        "select attempt,event,evidence from private.original_retirement_events where operation_id=$1 order by attempt,event",
        [operation],
      );
      expect(history.rows.map(({ event, attempt }) => [event, attempt])).toEqual([
        ["confirmed_absent", 0],
        ["delete_started", 1],
        ["uncertain", 1],
        ["delete_started", 2],
        ["uncertain", 2],
        ["delete_started", 3],
        ["uncertain", 3],
      ]);
      expect(history.rows.slice(1, 3)).toEqual(firstAudit.rows);
      expect(await workflow.process("reconcile", planned, approval, signal())).toMatchObject({
        state: "server_original_retired",
      });
      expect(await workflow.process("execute", planned, approval, signal())).toMatchObject({
        state: "server_original_retired",
        outcome: "succeeded",
      });
      expect(deletes).toBe(1);
      expect(
        (await x.server.storage.from("v2-media").download(other.r.storage_path)).error,
      ).toBeNull();
      expect(
        (await x.server.storage.from("v2-media").download(selected.thumbnail)).error,
      ).toBeNull();
      expect(
        (await x.server.storage.from("v2-media").download(selected.r.storage_path)).error,
      ).toBeTruthy();
      const audit = await admin.query(
        `select m.id,m.checksum_sha256, r.verified_sha256, o.id observation
        from public.media_assets m join private.media_upload_receipts r on r.media_asset_id=m.id
        join public.observations o on o.id=m.observation_id where m.id=$1`,
        [target.id],
      );
      expect(audit.rows).toEqual([
        {
          id: target.id,
          checksum_sha256: target.sha256,
          verified_sha256: target.sha256,
          observation: target.observation,
        },
      ]);
      const verify = createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY);
      const delivery = await dedicatedDeliveryCaller();
      try {
        const deps = {
          verify,
          db: delivery.db,
          prepare: createStoragePreparer(SUPABASE_URL, x.key),
          accountActive: verify.accountActive,
          register: () => () => {},
        };
        for (const range of [null, "bytes=0-10"]) {
          const response = await deliver(
            new Request("http://local/delivery?class=original", {
              headers: { ...x.headers, ...(range ? { range } : {}) },
            }),
            target.id,
            deps,
          );
          expect(response.ok).toBe(false);
        }
        const preview = await deliver(
          new Request("http://local/delivery?class=thumbnail&version=1", {
            headers: x.headers,
          }),
          target.id,
          deps,
        );
        expect(preview.status).toBe(200);
        expect((await preview.arrayBuffer()).byteLength).toBeGreaterThan(0);
        const custody = await delivery.db.originalCustodyInventory(
          { ...x.identity, authSessionId: x.identity.authSessionId! },
          target.survey,
          null,
          signal(),
        );
        expect(custody).toMatchObject({
          rows: expect.arrayContaining([
            expect.objectContaining({
              id: target.id,
              availability: "server_original_retired",
              sha256: target.sha256,
              metadata: expect.objectContaining({ width: 900, height: 600 }),
            }),
          ]),
        });
        const detail = await delivery.db.confirmObservationList(
          { ...x.identity, authSessionId: x.identity.authSessionId! },
          {
            binding: JSON.parse(x.identity.binding),
            survey: target.survey,
            rows: [{ id: target.observation, media: null }],
            candidates: {},
            images: true,
            detail: true,
            migratedMedia: true,
          },
          signal(),
        );
        expect(detail).toMatchObject({
          detail: [
            {
              entries: expect.arrayContaining([
                expect.objectContaining({
                  media_asset_id: target.id,
                  original_availability: "server_original_retired",
                  original_provenance: expect.objectContaining({
                    sha256: target.sha256,
                    metadata: expect.objectContaining({ width: 900, height: 600 }),
                  }),
                }),
              ]),
              derivatives: expect.arrayContaining([
                expect.objectContaining({ id: target.id, decision: "delivery" }),
              ]),
            },
          ],
        });
      } finally {
        await delivery.close();
      }
      simulateReappearance = true;
      expect(await workflow.process("recover", planned, approval, signal())).toMatchObject({
        state: "retirement_uncertain",
        hold: "original_reappeared",
      });
      expect(deletes).toBe(1);
    } finally {
      await removeRetirementFixture(x.identity.subject, operation);
      await removeRetirementFixture(x.identity.subject, secondOperation);
      await x.close();
    }
  });
});

describe.skipIf(!STACK_AVAILABLE)("T0 whole observation real Storage deletion", () => {
  const signal = () => AbortSignal.timeout(40000);
  async function admit(x: Awaited<ReturnType<typeof fixture>>) {
    const requestId = randomUUID();
    const preview = await x.db.bundleUi(x.identity, "preview", x.f.observation, requestId);
    const job = await x.db.bundleUi(
      x.identity,
      "request",
      x.f.observation,
      requestId,
      preview.manifest,
    );
    return { id: String(job.job_id), requestId, preview };
  }
  it("recovers H2 with the same photo/video jobs and refreshes the other proof during a target hold", async () => {
    const x = await fixture(true);
    try {
      const photo = await x.add();
      const video = await x.add({ bytes: await nativeVideo(), mime: "video/mp4" });
      const job = await admit(x);
      const read = async () =>
        (
          await admin.query(
            `select id,media_id,state,cleanup_evidence->-1->>'result' as latest,
           cleanup_evidence->-1->>'at' as checked_at
         from private.test_delete_jobs where id=$1 or parent_job_id=$1 order by media_id nulls last`,
            [job.id],
          )
        ).rows;
      const interrupted = {
        ...x.db,
        bundleInternal: (id: string, action: "read" | "begin_delete" | "finalize") => {
          if (action === "finalize") throw new Error("parent acknowledgement interrupted");
          return x.db.bundleInternal(id, action);
        },
      };
      expect(await reconcileObservation(interrupted, x.storage, job.id, signal())).toEqual({
        status: "attachments_done",
      });
      const [first, second, parent] = await read();
      expect(parent).toMatchObject({ id: job.id, state: "active" });
      expect([first.state, second.state]).toEqual(["done", "done"]);
      const held = {
        ...x.storage,
        inspect: vi.fn(async (...args: Parameters<typeof x.storage.inspect>) => {
          if (args[0].media_id === first.media_id)
            throw new Error("temporary exact-key lookup failure");
          return x.storage.inspect(...args);
        }),
      };
      expect(await reconcilePhoto(x.db, held, first.id, signal())).toEqual({
        status: "needs_check",
      });
      expect(
        await reconcilePhoto(
          x.db,
          {
            ...held,
            inspect: async () => {
              throw new Error("earlier lookup failure");
            },
          },
          second.id,
          signal(),
        ),
      ).toEqual({ status: "needs_check" });
      expect((await read()).map((row) => row.latest)).toEqual(["needs_check", "needs_check", null]);
      const remove = vi.fn(x.storage.remove);
      expect(await reconcileObservation(x.db, { ...held, remove }, job.id, signal())).toEqual({
        status: "needs_check",
      });
      expect(remove).not.toHaveBeenCalled();
      expect((await read()).map((row) => row.latest)).toEqual(["needs_check", "done", null]);
      expect((await x.db.bundleUi(x.identity, "list")).jobs).toEqual([
        { observationId: x.f.observation, requestId: job.requestId, status: "needs_check" },
      ]);
      expect(
        (await admin.query("select id from public.observations where id=$1", [x.f.observation]))
          .rowCount,
      ).toBe(1);
      expect(
        (
          await admin.query(
            "select target_id from private.test_delete_tombstones where id_kind='observation' and target_id=$1",
            [x.f.observation],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        await reconcileObservation(x.db, { ...x.storage, remove }, job.id, signal()),
      ).toMatchObject({ status: "done" });
      expect(remove).not.toHaveBeenCalled();
      expect((await read()).map(({ id, state, latest }) => ({ id, state, latest }))).toEqual(
        [first.id, second.id, parent.id].map((id) => ({ id, state: "done", latest: "done" })),
      );
      expect(
        (await admin.query("select id from public.observations where id=$1", [x.f.observation]))
          .rowCount,
      ).toBe(0);
      expect(
        (
          await admin.query(
            "select target_id from private.test_delete_tombstones where id_kind='observation' and target_id=$1",
            [x.f.observation],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await admin.query("select id from public.media_assets where id=any($1::uuid[])", [
            [photo.mediaId, video.mediaId, ...x.f.own.slice(0, 1)],
          ])
        ).rows,
      ).toEqual([{ id: x.f.own[0] }]);
      for (const target of [photo, video])
        for (const path of [target.r.storage_path, target.thumbnail])
          expect((await x.server.storage.from("v2-media").download(path)).error).not.toBeNull();
    } finally {
      await x.close();
    }
  });
  it.each([false, true])(
    "admits registered owner-only work atomically (with an R3 original: %s)",
    async (withMedia) => {
      const x = await fixture(true, false);
      try {
        const media = withMedia ? await x.add() : null;
        const requestId = randomUUID();
        const preview = () =>
          x.db.bundleUi(x.identity, "preview", x.f.observation, requestId, { allowOwner: true });
        const register = (enabled: boolean) =>
          admin.query("select private.test_delete_manage_owner_account($1,$2,$3)", [
            x.identity.subject,
            x.f.actors.creator.participant,
            enabled,
          ]);
        await expect(preview()).rejects.toThrow();
        await register(true);
        expect(await x.db.candidate(x.identity, x.f.observation, true)).toEqual({
          status: "candidate",
          marked: true,
        });
        expect(
          (await x.db.bundleUi(x.identity, "list", null, null, { allowOwner: true })).items,
        ).toEqual([
          expect.objectContaining({ observationId: x.f.observation, eligible: true, marked: true }),
        ]);
        const value = await preview();
        const manifest = value.manifest as { media: unknown[]; scope: Record<string, unknown> };
        expect(manifest.media).toHaveLength(withMedia ? 1 : 0);
        expect(manifest.scope).toMatchObject({
          scope_mode: "owner_observation",
          account_revision: "1",
          reviewed_at: null,
        });
        const scopes = () =>
          admin.query("select id,reviewed_at from private.test_delete_scopes where survey_id=$1", [
            x.f.survey,
          ]);
        expect((await scopes()).rowCount).toBe(0);
        const input = {
          manifest,
          confirmed: true,
          confirmationVersion: 1,
          expiresMs: Date.now() + 60000,
          allowOwner: true,
        };
        const confirm = (review: typeof input = input) =>
          x.db.bundleUi(x.identity, "request", x.f.observation, requestId, review);
        await expect(confirm({ ...input, expiresMs: 0 })).rejects.toThrow();
        expect((await scopes()).rowCount).toBe(0);
        if (media) {
          const guard = `reject_child_${randomUUID().replaceAll("-", "")}`;
          await admin.query(`create function private.${guard}() returns trigger language plpgsql as $$
            begin
              if new.observation_id='${x.f.observation}' and new.parent_job_id is not null then
                raise exception 'test_child_admission_rolled_back' using errcode='42501';
              end if;
              return new;
            end $$;
            create trigger ${guard} before insert on private.test_delete_jobs
              for each row execute function private.${guard}()`);
          try {
            await expect(confirm()).rejects.toThrow();
            expect((await scopes()).rowCount).toBe(0);
            expect(
              (
                await admin.query(
                  "select id from private.test_delete_jobs where observation_id=$1",
                  [x.f.observation],
                )
              ).rowCount,
            ).toBe(0);
          } finally {
            await admin.query(
              `drop trigger ${guard} on private.test_delete_jobs; drop function private.${guard}()`,
            );
          }
        }
        const job = await confirm();
        expect(await confirm()).toMatchObject({ job_id: job.job_id });
        expect((await scopes()).rows).toEqual([{ id: requestId, reviewed_at: expect.any(Date) }]);
        await expect(
          x.db.request(x.identity, requestId, x.f.observation, randomUUID(), null, true),
        ).rejects.toThrow();
        if (media)
          await expect(
            x.db.photoUi(x.identity, "preview", x.f.observation, media.mediaId, randomUUID()),
          ).rejects.toThrow();
        const parent = String(job.job_id);
        await expect(x.db.bundleInternal(parent, "begin_delete")).rejects.toThrow();
        const steps = x.db.bundleSteps(x.identity, parent);
        if (media) {
          const child = (
            await admin.query("select id from private.test_delete_jobs where parent_job_id=$1", [
              parent,
            ])
          ).rows[0];
          await expect(steps.photoInternal(child.id, "begin_delete")).rejects.toThrow();
          await steps.bundleInternal(parent, "begin_delete");
          await register(false);
        }
        expect(
          await reconcileObservation({ ...x.db, ...steps }, x.storage, parent, signal()),
        ).toMatchObject({ status: "done" });
        expect(
          (
            await admin.query(
              "select observation_id from private.test_delete_candidates where observation_id=$1",
              [x.f.observation],
            )
          ).rowCount,
        ).toBe(0);
        await expect(x.db.candidate(x.identity, x.f.observation, true)).rejects.toThrow();
      } finally {
        await x.close();
      }
    },
  );
  it.each(["account", "legacy"] as const)(
    "orders an unstarted request against its %s writer",
    async (writer) => {
      const x = await fixture(true, false);
      const writerDb = await admin.connect();
      try {
        const actor = [x.identity.subject, x.f.actors.creator.participant];
        await admin.query("select private.test_delete_manage_owner_account($1,$2,true)", actor);
        const media = await x.add();
        const requestId = randomUUID();
        const preview = () =>
          x.db.bundleUi(x.identity, "preview", x.f.observation, requestId, { allowOwner: true });
        const initial = await preview();
        const input = {
          allowOwner: true,
          manifest: initial.manifest,
          confirmed: true,
          confirmationVersion: 1,
          expiresMs: Date.now() + 60000,
        };
        const confirm = () =>
          x.db.bundleUi(x.identity, "request", x.f.observation, requestId, input);
        await writerDb.query("begin");
        if (writer === "account") {
          await writerDb.query(
            "select private.test_delete_manage_owner_account($1,$2,false)",
            actor,
          );
        } else {
          await writerDb.query(
            `insert into private.test_delete_scopes(auth_subject,participant_id,survey_id,
          stage,created_from,created_until,lineage,review_sha256,reviewed_at,
          scientific_nonadoption_confirmed,external_use_review_complete,enabled)
          values($1,$2,$3,'T0',now()-interval '1 day',now()+interval '1 day','official_operation',$4,now(),true,true,false)`,
            [...actor, x.f.survey, "ab".repeat(32)],
          );
        }
        await expect(confirm()).rejects.toThrow();
        await writerDb.query("rollback");
        const accepted = await confirm();
        const parent = String(accepted.job_id);
        if (writer === "account") {
          await admin.query("select private.test_delete_manage_owner_account($1,$2,false)", actor);
          await admin.query("select private.test_delete_manage_owner_account($1,$2,true)", actor);
        } else {
          const old = (
            await admin.query(
              `insert into private.test_delete_scopes(auth_subject,participant_id,survey_id,
          stage,created_from,created_until,lineage,review_sha256,reviewed_at,
          scientific_nonadoption_confirmed,external_use_review_complete,enabled)
          values($1,$2,$3,'T0',now()-interval '1 day',now()+interval '1 day','official_operation',$4,now(),true,true,true)
          returning id`,
              [...actor, x.f.survey, "ab".repeat(32)],
            )
          ).rows[0];
          await admin.query("update private.test_delete_scopes set enabled=false where id=$1", [
            old.id,
          ]);
          await expect(preview()).rejects.toThrow();
        }
        const remove = vi.fn(x.storage.remove);
        const scoped = { ...x.db, ...x.db.bundleSteps(x.identity, parent) };
        expect(
          await reconcileObservation(scoped, { ...x.storage, remove }, parent, signal()),
        ).toEqual({ status: "needs_check" });
        expect(remove).not.toHaveBeenCalled();
        expect(
          (await x.server.storage.from("v2-media").download(media.r.storage_path)).error,
        ).toBeNull();
        expect(
          (
            await admin.query(
              "select scope_id,state,cleanup_evidence from private.test_delete_jobs where id=$1",
              [parent],
            )
          ).rows,
        ).toEqual([{ scope_id: requestId, state: "active", cleanup_evidence: [] }]);
      } finally {
        await writerDb.query("rollback");
        writerDb.release();
        await x.close();
      }
    },
  );
  it("keeps internal children out of the old photo history and prevents independent child start", async () => {
    const x = await fixture(true);
    try {
      const media = await x.add();
      const job = await admit(x);
      expect(await x.db.photoUi(x.identity, "history", x.f.observation)).toEqual({ jobs: [] });
      const child = (
        await admin.query(
          "select request_id from private.test_delete_jobs where parent_job_id=$1",
          [job.id],
        )
      ).rows[0];
      await expect(
        x.db.photoUi(x.identity, "inspect", x.f.observation, media.mediaId, child.request_id),
      ).rejects.toThrow();
      await expect(
        x.db.photoUi(x.identity, "request", x.f.observation, media.mediaId, child.request_id),
      ).rejects.toThrow();
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      const remove = vi.fn(x.storage.remove);
      expect(await reconcileObservation(x.db, { ...x.storage, remove }, job.id, signal())).toEqual({
        status: "needs_check",
      });
      expect(remove).not.toHaveBeenCalled();
      await admin.query("update private.test_delete_scopes set enabled=true where survey_id=$1", [
        x.f.survey,
      ]);
      expect(await reconcileObservation(x.db, x.storage, job.id, signal())).toMatchObject({
        status: "done",
      });
    } finally {
      await x.close();
    }
  });
  it("also reconciles an earlier deleted photo after the parent body is gone, without replacing its job", async () => {
    const x = await fixture(true);
    try {
      const m = await x.add();
      const previous = await x.admit(m.mediaId);
      expect((await reconcilePhoto(x.db, x.storage, previous.jobId, signal())).status).toBe("done");
      const job = await admit(x);
      expect(await reconcileObservation(x.db, x.storage, job.id, signal())).toMatchObject({
        status: "done",
      });
      expect(
        (
          await x.server.storage
            .from("v2-media")
            .upload(m.r.storage_path, x.bytes, { contentType: "image/png" })
        ).error,
      ).toBeNull();
      expect(await reconcileObservation(x.db, x.storage, job.id, signal())).toMatchObject({
        status: "done",
      });
      expect(
        (await x.server.storage.from("v2-media").download(m.r.storage_path)).error,
      ).not.toBeNull();
      expect(
        (
          await admin.query("select id from private.test_delete_jobs where media_id=$1", [
            m.mediaId,
          ])
        ).rows,
      ).toEqual([{ id: previous.jobId }]);
    } finally {
      await x.close();
    }
  });
  it("no-media body deletion keeps exact correction history semantics and another observation intact", async () => {
    const x = await fixture(true);
    try {
      const other = (
        await admin.query(
          "select to_jsonb(o) row from public.observations o where id=(select observation_id from public.media_assets where id=$1)",
          [x.f.own[0]],
        )
      ).rows[0].row;
      await admin.query(
        `insert into public.place_change_events(owner_id,entity_type,observation_id,new_site_id,changed_by,reason)
        values($1,'observation',$2,$3,$1,'synthetic same-owner correction')`,
        [x.identity.subject, x.f.observation, x.f.site],
      );
      const job = await admit(x);
      expect(job.preview.summary).toMatchObject({ attachments: { history: 1 } });
      expect(await reconcileObservation(x.db, x.storage, job.id, signal())).toMatchObject({
        status: "done",
      });
      expect(
        (
          await admin.query("select to_jsonb(o) row from public.observations o where id=$1", [
            other.id,
          ])
        ).rows[0].row,
      ).toEqual(other);
      expect(
        (await x.db.bundleUi(x.identity, "list", null, null, { stream: "jobs" })).jobs,
      ).toEqual([expect.objectContaining({ requestId: job.requestId })]);
      expect(
        (
          await admin.query("select id from public.place_change_events where observation_id=$1", [
            x.f.observation,
          ])
        ).rows,
      ).toEqual([]);
      await expect(
        x.db.bundleUi(
          { ...x.identity, subject: x.f.actors.viewer.id },
          "inspect",
          x.f.observation,
          job.requestId,
        ),
      ).rejects.toThrow();
      const peer = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const login = await peer.auth.signInWithPassword({
        email: x.f.actors.creator.email,
        password: "Passw0rd!photo",
      });
      expect(login.error).toBeNull();
      const session = login.data.session!;
      const installation = randomUUID();
      const context = await peer.rpc("ensure_device_installation_context", {
        p_installation_id: installation,
      });
      const second = await createUploadIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY)(
        new Request("http://local/second-device", {
          headers: {
            authorization: `Bearer ${session.access_token}`,
            "x-installation-id": installation,
            "x-auth-context-id": context.data[0].auth_context_id,
          },
        }),
        signal(),
      );
      expect(second.binding).not.toBe(x.identity.binding);
      expect(second.authSessionId).not.toBe(x.identity.authSessionId);
      expect((await x.db.bundleUi(second, "inspect", x.f.observation, job.requestId)).job_id).toBe(
        job.id,
      );
      const replay = await peer.from("observations").insert({
        id: x.f.observation,
        observer_id: x.identity.subject,
        creator_participant_id: x.f.actors.creator.participant,
        survey_id: x.f.survey,
        client_sync_id: randomUUID(),
      });
      expect(replay.error?.message).toContain("test_delete_fenced");
      const c = await admin.connect();
      try {
        await c.query("begin");
        await claims(c, x.f.actors.creator);
        await c.query("set local role authenticated");
        await expect(
          c.query(
            "insert into public.observations(id,observer_id,creator_participant_id,survey_id,client_sync_id) values($1,$2,$3,$4,$5)",
            [
              x.f.observation,
              x.identity.subject,
              x.f.actors.creator.participant,
              x.f.survey,
              randomUUID(),
            ],
          ),
        ).rejects.toThrow();
      } finally {
        await c.query("rollback");
        c.release();
      }
    } finally {
      await x.close();
    }
  });
  it("deletes body, two photos, a video, thumbnails/poster and exact evidence; old-device replay cannot revive them", async () => {
    const x = await fixture(true);
    try {
      const first = await x.add(),
        second = await x.add();
      const videoOriginal = await nativeVideo();
      const video = await x.add({ bytes: videoOriginal, mime: "video/mp4" });
      for (const m of [first, second, video])
        expect((await x.generate(m.mediaId)).status).toBe(204);
      const poster = await (
        await x.server.storage.from("v2-media").download(video.thumbnail)
      ).data!.arrayBuffer();
      const job = await admit(x);
      expect(job.preview.summary).toMatchObject({
        attachments: { photos: 2, videos: 1, derivatives: 3 },
      });
      await expect(x.editBody("cannot change an admitted bundle")).rejects.toThrow();
      expect(await reconcileObservation(x.db, x.storage, job.id, signal())).toMatchObject({
        status: "done",
      });
      expect(
        (await admin.query("select id from public.observations where id=$1", [x.f.observation]))
          .rowCount,
      ).toBe(0);
      expect(
        (
          await admin.query("select id from public.media_assets where observation_id=$1", [
            x.f.observation,
          ])
        ).rowCount,
      ).toBe(0);
      for (const m of [first, second, video]) {
        expect(
          (await x.server.storage.from("v2-media").download(m.r.storage_path)).error,
        ).not.toBeNull();
        expect(
          (await x.server.storage.from("v2-media").download(m.thumbnail)).error,
        ).not.toBeNull();
        expect(await (await x.replay({ action: "finalize", ...m.ref })).json()).toMatchObject({
          status: "deleted",
        });
        const put = await x.client.storage
          .from("v2-media")
          .upload(m.r.storage_path, x.bytes, { contentType: "image/png" });
        expect(put.error).not.toBeNull();
      }
      const prior = await x.db.bundleUi(x.identity, "inspect", x.f.observation, job.requestId);
      expect(prior.job_id).toBe(job.id);
      expect(
        await reconcileObservation(createTestDeleteDb(x.config), x.storage, job.id, signal()),
      ).toMatchObject({ status: "done" });
      const history = await x.db.bundleUi(x.identity, "list", null, null, { stream: "jobs" });
      expect(history.jobs).toEqual([expect.objectContaining({ requestId: job.requestId })]);
      // Late writes at the same video/poster keys keep the original byte proof,
      // even after the parent body has been removed.
      expect(
        (
          await x.server.storage
            .from("v2-media")
            .upload(video.r.storage_path, videoOriginal, { contentType: "video/mp4" })
        ).error,
      ).toBeNull();
      expect(
        (
          await x.server.storage
            .from("v2-media")
            .upload(video.thumbnail, poster, { contentType: "image/webp" })
        ).error,
      ).toBeNull();
      expect(
        await reconcileObservation(createTestDeleteDb(x.config), x.storage, job.id, signal()),
      ).toMatchObject({ status: "done" });
      expect(
        (await x.server.storage.from("v2-media").download(video.thumbnail)).error,
      ).not.toBeNull();
    } finally {
      await x.close();
    }
  });
  it.each([false, true])(
    "resumes past two completed attachments after timeout with the same parent/children (late write: %s)",
    async (lateWrite) => {
      const x = await fixture(true);
      try {
        const media = [await x.add(), await x.add(), await x.add()];
        const job = await admit(x);
        const children = () =>
          admin.query(
            "select id,media_id,state from private.test_delete_jobs where parent_job_id=$1 order by media_id",
            [job.id],
          );
        const initial = (await children()).rows;
        // Each request has enough time for two children, never all three.
        // Abort only after the real child's final durable proof and lease work.
        const resume = async (db = x.db) => {
          const controller = new AbortController();
          let completed = 0;
          return reconcileObservation(
            {
              ...db,
              async photoLease<T>(id: string, work: (lease: AbortSignal) => Promise<T>) {
                return db.photoLease(id, async (lease) => {
                  const result = await work(lease);
                  if (id !== job.id && ++completed === 2)
                    controller.abort(new DOMException("request deadline", "TimeoutError"));
                  return result;
                });
              },
            },
            x.storage,
            job.id,
            controller.signal,
          );
        };
        expect(await resume()).toEqual({ status: "needs_check" });
        const partial = (await children()).rows;
        const done = partial.filter((c) => c.state === "done");
        const pending = partial.filter((c) => c.state === "active");
        expect(done).toHaveLength(2);
        expect(pending).toHaveLength(1);
        expect(
          (await admin.query("select id from public.observations where id=$1", [x.f.observation]))
            .rowCount,
        ).toBe(1);
        const inspected: string[] = [];
        let inject = lateWrite;
        const db = {
          ...createTestDeleteDb(x.config),
          async photoInternal(...args: Parameters<typeof x.db.photoInternal>) {
            if (args[1] === "read") inspected.push(args[0]);
            return x.db.photoInternal(...args);
          },
          async bundleInternal(...args: Parameters<typeof x.db.bundleInternal>) {
            if (args[1] === "finalize" && inject) {
              inject = false;
              // An already checked prefix reappears after the resume's plan.
              const first = media.find((m) => m.mediaId === done[0].media_id)!;
              expect(
                (
                  await x.server.storage
                    .from("v2-media")
                    .upload(first.r.storage_path, x.bytes, { contentType: "image/png" })
                ).error,
              ).toBeNull();
            }
            return x.db.bundleInternal(...args);
          },
        };
        const result = await resume(db);
        expect(new Set(inspected)).toEqual(new Set([pending[0].id]));
        if (lateWrite) {
          expect(result).toEqual({ status: "needs_check" });
          expect(
            (await admin.query("select id from public.observations where id=$1", [x.f.observation]))
              .rowCount,
          ).toBe(1);
          inspected.length = 0;
          expect(await resume(db)).toMatchObject({ status: "done" });
          expect(new Set(inspected)).toEqual(new Set([done[0].id]));
        } else expect(result).toMatchObject({ status: "done" });
        expect((await children()).rows).toEqual(initial.map((c) => ({ ...c, state: "done" })));
        expect(
          (
            await admin.query(
              "select id,request_id,state from private.test_delete_jobs where observation_id=$1 and target_kind='t0_observation'",
              [x.f.observation],
            )
          ).rows,
        ).toEqual([{ id: job.id, request_id: job.requestId, state: "done" }]);
        expect(
          (await admin.query("select id from public.observations where id=$1", [x.f.observation]))
            .rowCount,
        ).toBe(0);
        for (const m of media)
          expect(
            (await x.server.storage.from("v2-media").download(m.r.storage_path)).error,
          ).not.toBeNull();
      } finally {
        await x.close();
      }
    },
  );
  it("recovers a partially deleted bundle after Storage response loss and scope shutdown, with the same IDs", async () => {
    const x = await fixture(true);
    try {
      await x.add();
      await x.add();
      const job = await admit(x);
      let lose = true;
      const storage = {
        ...x.storage,
        async remove(...args: Parameters<typeof x.storage.remove>) {
          await x.storage.remove(...args);
          if (lose) {
            lose = false;
            throw Error("lost Storage acknowledgement");
          }
        },
      };
      expect(await reconcileObservation(x.db, storage, job.id, signal())).toEqual({
        status: "needs_check",
      });
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      expect(
        await reconcileObservation(createTestDeleteDb(x.config), x.storage, job.id, signal()),
      ).toMatchObject({ status: "done" });
      expect(
        (
          await admin.query("select id from private.test_delete_jobs where parent_job_id=$1", [
            job.id,
          ])
        ).rowCount,
      ).toBe(2);
    } finally {
      await x.close();
    }
  });
  it("does not delete any bytes when scope shutdown commits before destructive start", async () => {
    const x = await fixture(true);
    try {
      const m = await x.add();
      const job = await admit(x);
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      const remove = vi.fn(x.storage.remove);
      expect(await reconcileObservation(x.db, { ...x.storage, remove }, job.id, signal())).toEqual({
        status: "needs_check",
      });
      expect(remove).not.toHaveBeenCalled();
      expect((await x.server.storage.from("v2-media").download(m.r.storage_path)).error).toBeNull();
    } finally {
      await x.close();
    }
  });
  it("unknown parent start COMMIT cannot call Storage; same-job inspection recovers", async () => {
    const x = await fixture(true);
    try {
      await x.add();
      const job = await admit(x);
      let lose = true;
      const db = {
        ...x.db,
        async bundleInternal(...args: Parameters<typeof x.db.bundleInternal>) {
          const r = await x.db.bundleInternal(...args);
          if (args[1] === "begin_delete" && lose) {
            lose = false;
            throw Error("lost commit");
          }
          return r;
        },
      };
      const remove = vi.fn(x.storage.remove);
      expect(await reconcileObservation(db, { ...x.storage, remove }, job.id, signal())).toEqual({
        status: "needs_check",
      });
      expect(remove).not.toHaveBeenCalled();
      expect(await reconcileObservation(x.db, x.storage, job.id, signal())).toMatchObject({
        status: "done",
      });
    } finally {
      await x.close();
    }
  });
  it.each([
    "science",
    "other_owner",
    "shared_key",
    "source",
    "v1",
    "sealed",
    "unknown_fk",
    "pending_upload",
  ] as const)("holds %s without admission or byte removal", async (kind) => {
    const x = await fixture(true);
    const table = `bundle_dependency_${randomUUID().replaceAll("-", "")}`;
    try {
      const m = await x.add();
      const c = await admin.connect();
      try {
        await c.query("begin; set local session_replication_role='replica'");
        if (kind === "science")
          await c.query(
            "update private.test_delete_scopes set scientific_nonadoption_confirmed=false where survey_id=$1",
            [x.f.survey],
          );
        if (kind === "other_owner")
          await c.query("update public.media_assets set owner_id=$1 where id=$2", [
            x.f.actors.viewer.id,
            m.mediaId,
          ]);
        if (kind === "shared_key")
          await c.query(
            "insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,mime_type,width,height,byte_size) values($1,'thumbnail',1,$2,'image/webp',10,10,100)",
            [x.f.own[0], m.r.storage_path],
          );
        if (kind === "source")
          await c.query(
            "update public.media_assets set media_role='supporting_evidence',source_media_asset_id=$1 where id=$2",
            [m.mediaId, x.f.own[0]],
          );
        if (kind === "v1")
          await c.query("update public.surveys set authz_version=1 where id=$1", [x.f.survey]);
        if (kind === "sealed")
          await c.query(
            "insert into private.media_storage_seals(survey_id,operation_id,authorized_actor,audit_reference) values($1,$2,$3,$4)",
            [x.f.survey, randomUUID(), x.identity.subject, randomUUID()],
          );
        if (kind === "unknown_fk") {
          await c.query(
            `create table private.${table}(id uuid primary key,observation_id uuid references public.observations(id))`,
          );
          await c.query(`insert into private.${table} values($1,$2)`, [
            randomUUID(),
            x.f.observation,
          ]);
        }
        await c.query("commit");
      } finally {
        await c.query("rollback");
        c.release();
      }
      if (kind === "pending_upload")
        await x.upload.db.reserve(
          x.identity,
          {
            observationId: x.f.observation,
            operationId: randomUUID(),
            size: x.bytes.length,
            mime: "image/png",
            sha256: digest(x.bytes),
          },
          signal(),
        );
      await expect(
        x.db.bundleUi(x.identity, "preview", x.f.observation, randomUUID()),
      ).rejects.toThrow();
      expect(
        (
          await admin.query("select id from private.test_delete_jobs where auth_subject=$1", [
            x.identity.subject,
          ])
        ).rowCount,
      ).toBe(0);
      expect((await x.server.storage.from("v2-media").download(m.r.storage_path)).error).toBeNull();
    } finally {
      if (kind === "unknown_fk") await admin.query(`drop table if exists private.${table}`);
      await x.close();
    }
  });
});

describe.skipIf(!STACK_AVAILABLE)("T0 one-photo real Storage deletion", () => {
  it("authorizes bodyless derivative 304s and refuses cached bytes after another installation's admission, before Storage deletion", async () => {
    const x = await fixture(),
      caller = await dedicatedDeliveryCaller();
    try {
      const first = await x.add(),
        sibling = await x.add();
      expect((await x.generate(first.mediaId)).status).toBe(204);
      expect((await x.generate(sibling.mediaId)).status).toBe(204);
      const verify = createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY);
      const prepare = vi.fn(createStoragePreparer(SUPABASE_URL, x.key, fetch, true));
      const get = (media: string, etag?: string) =>
        deliver(
          new Request(`http://local/api/media/${media}/delivery?class=thumbnail&version=1`, {
            headers: { ...x.headers, ...(etag ? { "If-None-Match": etag } : {}) },
          }),
          media,
          {
            db: caller.db,
            verify,
            accountActive: verify.accountActive,
            prepare,
            register: () => () => {},
            validator: createDerivativeValidator(x.key),
          },
        );
      const firstRead = await get(first.mediaId);
      expect(firstRead.status).toBe(200);
      const etag = firstRead.headers.get("etag")!;
      expect(etag).toMatch(/^"sfn1-[A-Za-z0-9_-]{43}"$/);
      expect((await firstRead.arrayBuffer()).byteLength).toBeGreaterThan(0);
      const otherRead = await get(sibling.mediaId);
      const siblingTag = otherRead.headers.get("etag")!;
      expect(otherRead.status).toBe(200);
      await otherRead.arrayBuffer();
      const reused = await get(first.mediaId, etag);
      expect(reused.status).toBe(304);
      expect((await reused.arrayBuffer()).byteLength).toBe(0);

      const installationB = randomUUID();
      const boundB = await x.client.rpc("ensure_device_installation_context", {
        p_installation_id: installationB,
      });
      expect(boundB.error).toBeNull();
      const identityB = await createUploadIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY)(
        new Request("http://local/delete", {
          headers: {
            ...x.headers,
            "x-installation-id": installationB,
            "x-auth-context-id": boundB.data[0].auth_context_id,
          },
        }),
        AbortSignal.timeout(5000),
      );
      const requestId = randomUUID();
      const preview = await x.db.photoUi(
        identityB,
        "preview",
        x.f.observation,
        first.mediaId,
        requestId,
      );
      const admitted = await x.db.photoUi(
        identityB,
        "request",
        x.f.observation,
        first.mediaId,
        requestId,
        preview.manifest,
      );
      // Admission is committed, but no destructive operation has been requested.
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
      expect((await x.server.storage.from("v2-media").download(first.thumbnail)).error).toBeNull();
      const prepares = prepare.mock.calls.length;
      const blocked = await get(first.mediaId, etag);
      expect(blocked.status).toBe(503);
      expect(await blocked.text()).toBe("");
      expect(blocked.headers.has("etag")).toBe(false);
      expect(prepare).toHaveBeenCalledTimes(prepares);
      const kept = await get(sibling.mediaId, siblingTag);
      expect(kept.status).toBe(304);
      expect((await kept.arrayBuffer()).byteLength).toBe(0);
      expect(
        (await reconcilePhoto(x.db, x.storage, String(admitted.job_id), AbortSignal.timeout(40000)))
          .status,
      ).toBe("done");
      expect((await get(first.mediaId, etag)).status).toBe(503);
      const tx = await admin.connect();
      try {
        await tx.query("begin; set local session_replication_role='replica'");
        await tx.query(
          "update public.session_memberships set status='revoked',revoked_at=now(),revoked_by_participant_id=$2,revoke_reason='cache fixture' where survey_id=$1 and participant_id=$2",
          [x.f.survey, x.f.actors.creator.participant],
        );
        await tx.query("commit");
      } finally {
        await tx.query("rollback");
        tx.release();
      }
      const revoked = await get(sibling.mediaId, siblingTag);
      expect(revoked.status).toBe(503);
      expect(await revoked.text()).toBe("");
      expect(revoked.headers.has("etag")).toBe(false);
    } finally {
      await caller.close();
      await x.close();
    }
  });
  it.each([
    "prepare_modified",
    "prepare_moved",
    "prepare_added",
    "audit_removed",
    "audit_modified",
    "audit_added",
    "persistent_modified",
  ] as const)("P1: closed dependencies still refuse %s", async (mutation) => {
    const x = await fixture();
    const delivery = await dedicatedDeliveryCaller();
    try {
      const first = await x.add(),
        second = await x.add();
      const mediaBefore = (
        await admin.query(
          "select id from public.media_assets where observation_id=$1 order by id",
          [x.f.observation],
        )
      ).rows;
      const selected = {
        media: first.mediaId,
        objectClass: "original" as const,
        version: null,
        range: null,
      };
      const pending = await delivery.db.resolve(x.identity, selected, AbortSignal.timeout(5000));
      const audit = await delivery.db.resolve(x.identity, selected, AbortSignal.timeout(5000));
      const response = await createStoragePreparer(SUPABASE_URL, x.key)(
        audit,
        selected,
        AbortSignal.timeout(5000),
      );
      await delivery.db.finalize(audit, x.identity, selected, AbortSignal.timeout(5000));
      expect(Buffer.from(await response.arrayBuffer())).toEqual(x.bytes);
      const job = await x.admit(first.mediaId);
      const c = await admin.connect();
      try {
        await c.query("begin; set local session_replication_role='replica'");
        if (mutation === "prepare_modified")
          await c.query(
            "update private.media_delivery_preparations set created_at=created_at+interval '1 second' where request_id=$1",
            [pending.request_id],
          );
        if (mutation === "prepare_moved")
          await c.query(
            "update private.media_delivery_preparations set media_asset_id=$2 where request_id=$1",
            [pending.request_id, second.mediaId],
          );
        if (mutation === "prepare_added")
          await c.query(
            "insert into private.media_delivery_preparations select (jsonb_populate_record(null::private.media_delivery_preparations,to_jsonb(p)||jsonb_build_object('request_id',$2::text))).* from private.media_delivery_preparations p where request_id=$1",
            [pending.request_id, randomUUID()],
          );
        if (mutation === "audit_removed")
          await c.query("delete from private.media_original_release_events where request_id=$1", [
            audit.request_id,
          ]);
        if (mutation === "audit_modified")
          await c.query(
            "update private.media_original_release_events set authorized_at=authorized_at+interval '1 second' where request_id=$1",
            [audit.request_id],
          );
        if (mutation === "audit_added")
          await c.query(
            "insert into private.media_original_release_events select (jsonb_populate_record(null::private.media_original_release_events,to_jsonb(e)||jsonb_build_object('request_id',$2::text))).* from private.media_original_release_events e where request_id=$1",
            [audit.request_id, randomUUID()],
          );
        if (mutation === "persistent_modified")
          await c.query(
            "update public.media_assets set file_size_bytes=file_size_bytes+1 where id=$1",
            [first.mediaId],
          );
        await c.query("commit");
      } finally {
        await c.query("rollback");
        c.release();
      }
      await expect(x.db.photoInternal(job.jobId, "read")).rejects.toThrow();
      const remove = vi.fn(x.storage.remove);
      expect(
        (
          await reconcilePhoto(
            x.db,
            { ...x.storage, remove },
            job.jobId,
            AbortSignal.timeout(40000),
          )
        ).status,
      ).toBe("needs_check");
      expect(remove).not.toHaveBeenCalled();
      expect(
        (
          await admin.query(
            "select id from public.media_assets where observation_id=$1 order by id",
            [x.f.observation],
          )
        ).rows,
      ).toEqual(mediaBefore);
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
      expect(
        (await x.server.storage.from("v2-media").download(second.r.storage_path)).error,
      ).toBeNull();
    } finally {
      await delivery.close();
      await x.close();
    }
  });

  it("P1: generic evidence cannot claim destructive start", async () => {
    const x = await fixture();
    try {
      const first = await x.add(),
        job = await x.admit(first.mediaId);
      for (const key of ["storage_started", "destructive_started"])
        await expect(x.db.photoInternal(job.jobId, "evidence", { [key]: true })).rejects.toThrow();
      const known = await x.db.photoInternal(job.jobId, "read");
      expect(known.evidence).toEqual([]);
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
    } finally {
      await x.close();
    }
  });

  it("P1: unknown start COMMIT acknowledgement cannot call Storage DELETE before recovery", async () => {
    const x = await fixture();
    try {
      const first = await x.add(),
        job = await x.admit(first.mediaId);
      let lose = true;
      const unknown = {
        ...x.db,
        async photoInternal(...args: Parameters<typeof x.db.photoInternal>) {
          const result = await x.db.photoInternal(...args);
          if (args[1] === "begin_delete" && lose) {
            lose = false;
            throw new Error("lost start COMMIT response");
          }
          return result;
        },
      };
      const remove = vi.fn(x.storage.remove);
      expect(
        (
          await reconcilePhoto(
            unknown,
            { ...x.storage, remove },
            job.jobId,
            AbortSignal.timeout(40000),
          )
        ).status,
      ).toBe("needs_check");
      expect(remove).not.toHaveBeenCalled();
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      expect(
        (
          await reconcilePhoto(
            createTestDeleteDb(x.config),
            { ...x.storage, remove },
            job.jobId,
            AbortSignal.timeout(40000),
          )
        ).status,
      ).toBe("done");
      expect(remove).toHaveBeenCalledTimes(1);
      const evidence = (await x.db.photoInternal(job.jobId, "read")).evidence as Record<
        string,
        unknown
      >[];
      expect(evidence.filter((e) => e.destructive_started === true)).toHaveLength(1);
    } finally {
      await x.close();
    }
  });
  it("P1: normal M4 discard after rejected final authorization permits same-job deletion", async () => {
    const x = await fixture();
    const delivery = await dedicatedDeliveryCaller();
    const signal = () => AbortSignal.timeout(40000);
    const selection = (media: string) => ({
      media,
      objectClass: "original" as const,
      version: null,
      range: null,
    });
    const prepare = createStoragePreparer(SUPABASE_URL, x.key);
    try {
      const first = await x.add(),
        second = await x.add();
      await x.generate(first.mediaId);
      const target = selection(first.mediaId),
        sibling = selection(second.mediaId);
      const pending = await delivery.db.resolve(x.identity, target, signal());
      const kept = await delivery.db.resolve(x.identity, target, signal());
      const other = await delivery.db.resolve(x.identity, sibling, signal());
      const siblingBefore = (
        await admin.query(
          "select to_jsonb(p) row from private.media_delivery_preparations p where request_id=$1",
          [other.request_id],
        )
      ).rows[0].row;
      const observationBefore = (
        await admin.query("select to_jsonb(o) row from public.observations o where id=$1", [
          x.f.observation,
        ])
      ).rows[0].row;
      const prepared = await prepare(pending, target, signal());
      const job = await x.admit(first.mediaId); // fixed control point: M4 prepared, not authorized
      await expect(delivery.db.finalize(pending, x.identity, target, signal())).rejects.toThrow();
      await prepared.body?.cancel();
      await delivery.db.discard(pending); // ordinary M4 cleanup, no privileged fixture mutation
      expect(
        (
          await admin.query(
            "select request_id from private.media_delivery_preparations where request_id=$1",
            [pending.request_id],
          )
        ).rowCount,
      ).toBe(0);
      await expect(delivery.db.resolve(x.identity, target, signal())).rejects.toThrow();
      expect((await reconcilePhoto(x.db, x.storage, job.jobId, signal())).status).toBe("done");
      expect(
        (await x.db.photoUi(x.identity, "inspect", x.f.observation, first.mediaId, job.requestId))
          .job_id,
      ).toBe(job.jobId);
      expect(
        (
          await admin.query(
            "select request_id from private.media_delivery_preparations where request_id=$1",
            [kept.request_id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await admin.query(
            "select to_jsonb(p) row from private.media_delivery_preparations p where request_id=$1",
            [other.request_id],
          )
        ).rows[0].row,
      ).toEqual(siblingBefore);
      expect(
        (
          await admin.query("select to_jsonb(o) row from public.observations o where id=$1", [
            x.f.observation,
          ])
        ).rows[0].row,
      ).toEqual(observationBefore);
      const response = await prepare(other, sibling, signal());
      await delivery.db.finalize(other, x.identity, sibling, signal());
      expect(Buffer.from(await response.arrayBuffer())).toEqual(x.bytes);
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).not.toBeNull();
      expect(
        (await x.server.storage.from("v2-media").download(second.r.storage_path)).error,
      ).toBeNull();
    } finally {
      await delivery.close();
      await x.close();
    }
  });

  it.each([true, false])(
    "P1: read-only inspection cannot start deletion after scope stop (objects present=%s)",
    async (present) => {
      const x = await fixture();
      let entered!: () => void, release!: () => void;
      const enteredRead = new Promise<void>((r) => {
        entered = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let pending: ReturnType<typeof reconcilePhoto> | undefined;
      try {
        const first = await x.add();
        expect((await x.generate(first.mediaId)).status).toBe(204);
        const job = await x.admit(first.mediaId);
        if (!present)
          expect(
            (
              await x.server.storage
                .from("v2-media")
                .remove([first.r.storage_path, first.thumbnail])
            ).error,
          ).toBeNull();
        let held = true;
        const remove = vi.fn(x.storage.remove);
        pending = reconcilePhoto(
          x.db,
          {
            ...x.storage,
            remove,
            async inspect(...args) {
              const result = await x.storage.inspect(...args);
              if (held) {
                held = false;
                entered();
                await gate;
              }
              return result;
            },
          },
          job.jobId,
          AbortSignal.timeout(40000),
        );
        await reached(enteredRead, pending);
        await admin.query(
          "update private.test_delete_scopes set enabled=false where survey_id=$1",
          [x.f.survey],
        );
        release();
        expect((await pending).status).toBe("needs_check");
        expect(remove).not.toHaveBeenCalled();
        expect(
          (
            await reconcilePhoto(
              x.db,
              { ...x.storage, remove },
              job.jobId,
              AbortSignal.timeout(40000),
            )
          ).status,
        ).toBe("needs_check");
        expect(remove).not.toHaveBeenCalled();
        expect(
          (await admin.query("select id from public.media_assets where id=$1", [first.mediaId]))
            .rowCount,
        ).toBe(1);
        expect(
          (await admin.query("select state from private.test_delete_jobs where id=$1", [job.jobId]))
            .rows[0].state,
        ).toBe("active");
        expect(
          (await x.server.storage.from("v2-media").download(first.r.storage_path)).error === null,
        ).toBe(present);
        expect(
          (await x.server.storage.from("v2-media").download(first.thumbnail)).error === null,
        ).toBe(present);
        // Re-enabling the same scope permits the same fixed job, including DB-first deletion.
        await admin.query("update private.test_delete_scopes set enabled=true where survey_id=$1", [
          x.f.survey,
        ]);
        expect(
          (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
        ).toBe("done");
      } finally {
        release?.();
        await pending?.catch(() => {});
        await x.close();
      }
    },
  );

  it("P1: scope stop after committed destructive start permits recovery of the same job", async () => {
    const x = await fixture();
    let entered!: () => void, release!: () => void;
    const atDelete = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let pending: ReturnType<typeof reconcilePhoto> | undefined;
    try {
      const first = await x.add(),
        second = await x.add();
      await x.generate(first.mediaId);
      const job = await x.admit(first.mediaId);
      pending = reconcilePhoto(
        x.db,
        {
          ...x.storage,
          async remove(...args) {
            entered();
            await gate;
            await x.storage.remove(...args);
            throw new Error("lost destructive operation response");
          },
        },
        job.jobId,
        AbortSignal.timeout(40000),
      );
      await reached(atDelete, pending);
      const committed = (
        await admin.query("select cleanup_evidence from private.test_delete_jobs where id=$1", [
          job.jobId,
        ])
      ).rows[0].cleanup_evidence;
      expect(committed).toEqual(
        expect.arrayContaining([expect.objectContaining({ destructive_started: true })]),
      );
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      release();
      expect((await pending).status).toBe("needs_check");
      expect(
        (await admin.query("select id from public.media_assets where id=$1", [first.mediaId]))
          .rowCount,
      ).toBe(1);
      expect(
        (
          await reconcilePhoto(
            createTestDeleteDb(x.config),
            x.storage,
            job.jobId,
            AbortSignal.timeout(40000),
          )
        ).status,
      ).toBe("done");
      expect(
        (await x.db.photoUi(x.identity, "inspect", x.f.observation, first.mediaId, job.requestId))
          .job_id,
      ).toBe(job.jobId);
      expect(
        (await x.server.storage.from("v2-media").download(second.r.storage_path)).error,
      ).toBeNull();
    } finally {
      release?.();
      await pending?.catch(() => {});
      await x.close();
    }
  });

  it.each(["begin_delete", "finalize"] as const)(
    "P1: scope stop wins immediately before first irreversible %s",
    async (stage) => {
      const x = await fixture();
      let entered!: () => void, release!: () => void;
      const atBoundary = new Promise<void>((r) => {
        entered = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let pending: ReturnType<typeof reconcilePhoto> | undefined;
      try {
        const first = await x.add(),
          job = await x.admit(first.mediaId);
        if (stage === "finalize")
          expect(
            (await x.server.storage.from("v2-media").remove([first.r.storage_path])).error,
          ).toBeNull();
        let held = true;
        const db = {
          ...x.db,
          async photoInternal(...args: Parameters<typeof x.db.photoInternal>) {
            if (args[1] === stage && held) {
              held = false;
              entered();
              await gate;
            }
            return x.db.photoInternal(...args);
          },
        };
        const remove = vi.fn(x.storage.remove);
        pending = reconcilePhoto(
          db,
          { ...x.storage, remove },
          job.jobId,
          AbortSignal.timeout(40000),
        );
        await reached(atBoundary, pending);
        const before = (
          await admin.query("select cleanup_evidence from private.test_delete_jobs where id=$1", [
            job.jobId,
          ])
        ).rows[0].cleanup_evidence as Record<string, unknown>[];
        expect(before.some((e) => e.result === "matched")).toBe(true);
        expect(before.some((e) => e.destructive_started === true)).toBe(false);
        await admin.query(
          "update private.test_delete_scopes set enabled=false where survey_id=$1",
          [x.f.survey],
        );
        release();
        expect((await pending).status).toBe("needs_check");
        expect(remove).not.toHaveBeenCalled();
        expect(
          (await admin.query("select id from public.media_assets where id=$1", [first.mediaId]))
            .rowCount,
        ).toBe(1);
        const after = (
          await admin.query("select cleanup_evidence from private.test_delete_jobs where id=$1", [
            job.jobId,
          ])
        ).rows[0].cleanup_evidence as Record<string, unknown>[];
        expect(after.some((e) => e.destructive_started === true)).toBe(false);
      } finally {
        release?.();
        await pending?.catch(() => {});
        await x.close();
      }
    },
  );
  it("refuses other identity, shared/protected/unknown dependents, stale consent and arbitrary keys without creating a job", async () => {
    const x = await fixture();
    try {
      const first = await x.add();
      const role = new URL(x.config.connectionString).username;
      const denied = async (
        change: (c: import("pg").PoolClient) => Promise<unknown>,
        subject = x.identity.subject,
      ) => {
        const c = await admin.connect();
        try {
          await c.query("begin; set local session_replication_role='replica'");
          await change(c);
          await c.query("set local session_replication_role='origin'");
          await c.query(`set session authorization ${role}; set local role test_delete_server`);
          await expect(
            c.query("select private.test_delete_photo_target($1,$2,$3,$4,$5)", [
              subject,
              x.identity.expiresAt,
              x.identity.binding,
              x.identity.authSessionId,
              first.mediaId,
            ]),
          ).rejects.toThrow();
        } finally {
          await c.query("rollback; reset session authorization; reset role");
          c.release();
        }
      };
      await denied(async () => {}, x.f.actors.other.id);
      await denied((c) =>
        c.query("update public.observations set observation_visibility='members' where id=$1", [
          x.f.observation,
        ]),
      );
      await denied((c) =>
        c.query(
          "update private.test_delete_scopes set scientific_nonadoption_confirmed=false where survey_id=$1",
          [x.f.survey],
        ),
      );
      await denied((c) =>
        c.query(
          "update public.media_assets set media_role='supporting_evidence',source_media_asset_id=$1 where id=$2",
          [first.mediaId, x.f.own[0]],
        ),
      );
      await denied(async (c) => {
        await c.query(
          "create table public.photo_delete_unexpected(media_id uuid references public.media_assets(id))",
        );
        await c.query("insert into public.photo_delete_unexpected values($1)", [first.mediaId]);
      });
      const requestId = randomUUID();
      const preview = await x.db.photoUi(
        x.identity,
        "preview",
        x.f.observation,
        first.mediaId,
        requestId,
      );
      const altered = structuredClone(preview.manifest) as { original: { path: string } };
      altered.original.path = `${x.identity.subject}/arbitrary`;
      await expect(
        x.db.photoUi(x.identity, "request", x.f.observation, first.mediaId, requestId, altered),
      ).rejects.toThrow();
      expect(
        (
          await admin.query(
            "select count(*)::int n from private.test_delete_jobs where observation_id=$1",
            [x.f.observation],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
      const job = await x.admit(first.mediaId);
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
      await admin.query("update private.test_delete_scopes set enabled=true where survey_id=$1", [
        x.f.survey,
      ]);
      const unreachable = createPhotoStorage(SUPABASE_URL, x.key, () =>
        Promise.resolve(Response.json({ statusCode: "404", error: "not_found" }, { status: 400 })),
      );
      expect(
        (await reconcilePhoto(x.db, unreachable, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
      expect((await x.db.photoInternal(job.jobId, "read")).evidence).toEqual(
        expect.arrayContaining([expect.objectContaining({ orphan_suspected: true })]),
      );
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
    } finally {
      await x.close();
    }
  });
  it("fences one target, deletes only its original and thumbnail, reprocesses late bytes under the same job and keeps the sibling usable", async () => {
    const x = await fixture();
    try {
      const first = await x.add(),
        second = await x.add();
      expect((await x.generate(first.mediaId)).status).toBe(204);
      expect((await x.generate(second.mediaId)).status).toBe(204);
      let originalObservation = (
        await admin.query("select to_jsonb(o) row from public.observations o where id=$1", [
          x.f.observation,
        ])
      ).rows[0].row;
      const thumbnail = (await x.server.storage.from("v2-media").download(first.thumbnail)).data!;
      const job = await x.admit(first.mediaId);
      await x.editBody("削除中も本文を保持・編集できる");
      originalObservation = (
        await admin.query("select to_jsonb(o) row from public.observations o where id=$1", [
          x.f.observation,
        ])
      ).rows[0].row;
      await x.db.photoInternal(job.jobId, "read");
      expect((await x.generate(first.mediaId)).status).toBe(404);
      await expect(
        x.upload.db.inspect(x.identity, first.ref, AbortSignal.timeout(5000)),
      ).rejects.toThrow();
      const replay = await x.replay({ action: "finalize", ...first.ref });
      expect(await replay.json()).toEqual({ status: "deleted" });
      expect(
        (
          await x.client.storage
            .from("v2-media")
            .upload(first.r.storage_path, x.bytes, { contentType: "image/png" })
        ).error,
      ).not.toBeNull();
      const safe = await x.client.rpc("get_observation_media_creator_safe", {
        p_observation_id: x.f.observation,
      });
      expect(safe.data.map((e: { media_asset_id: string }) => e.media_asset_id)).not.toContain(
        first.mediaId,
      );
      expect(safe.data.map((e: { media_asset_id: string }) => e.media_asset_id)).toContain(
        second.mediaId,
      );
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("done");
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).not.toBeNull();
      expect(
        (await x.server.storage.from("v2-media").download(first.thumbnail)).error,
      ).not.toBeNull();
      expect(
        (await x.server.storage.from("v2-media").download(second.r.storage_path)).error,
      ).toBeNull();
      expect(
        (await x.upload.db.inspect(x.identity, second.ref, AbortSignal.timeout(5000))).receipt
          ?.media_asset_id,
      ).toBe(second.mediaId);
      expect(
        (
          await admin.query("select to_jsonb(o) row from public.observations o where id=$1", [
            x.f.observation,
          ])
        ).rows[0].row,
      ).toEqual(originalObservation);
      await x.editBody("削除後も本文を保持・編集できる");
      // Controlled late arrivals model Storage writes admitted before the fence.
      expect(
        (
          await x.server.storage
            .from("v2-media")
            .upload(first.r.storage_path, x.bytes, { contentType: "image/png" })
        ).error,
      ).toBeNull();
      expect(
        (
          await x.server.storage
            .from("v2-media")
            .upload(first.thumbnail, thumbnail, { contentType: "image/webp" })
        ).error,
      ).toBeNull();
      const reopened = await x.db.photoUi(
        x.identity,
        "inspect",
        x.f.observation,
        first.mediaId,
        job.requestId,
      );
      expect(reopened.job_id).toBe(job.jobId);
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("done");
      // Different content at the same key is preserved and never reported done.
      const different = await sharp({
        create: { width: 5, height: 5, channels: 3, background: "blue" },
      })
        .png()
        .toBuffer();
      await x.server.storage
        .from("v2-media")
        .upload(first.r.storage_path, different, { contentType: "image/png" });
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).toBeNull();
      expect(digest(x.bytes)).toBe(first.r.expected_sha256); // retained device input
    } finally {
      await x.close();
    }
  });

  it("recovers partial Storage deletion, unknown DB completion and restart using only the admitted job", async () => {
    const x = await fixture();
    try {
      const first = await x.add();
      expect((await x.generate(first.mediaId)).status).toBe(204);
      const job = await x.admit(first.mediaId);
      let deletes = 0;
      const partial = createPhotoStorage(SUPABASE_URL, x.key, (input, init) => {
        if (init?.method === "DELETE" && ++deletes === 2)
          return Promise.resolve(Response.json({ error: "test failure" }, { status: 503 }));
        return fetch(input, init);
      });
      expect(
        (await reconcilePhoto(x.db, partial, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
      expect(
        (await x.server.storage.from("v2-media").download(first.r.storage_path)).error,
      ).not.toBeNull();
      expect((await x.server.storage.from("v2-media").download(first.thumbnail)).error).toBeNull();
      expect((await x.db.photoInternal(job.jobId, "read")).evidence).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ api_remove: "acknowledged", object: "original" }),
          expect.objectContaining({ api_remove: "unknown", object: "thumbnail" }),
        ]),
      );
      // Shutdown closes admission but must not strand a destructive job.
      await admin.query("update private.test_delete_scopes set enabled=false where survey_id=$1", [
        x.f.survey,
      ]);
      let loseCommit = true;
      const unknown = {
        photoInternal: async (...args: Parameters<typeof x.db.photoInternal>) => {
          const result = await x.db.photoInternal(...args);
          if (args[1] === "finalize" && loseCommit) {
            loseCommit = false;
            throw new Error("lost DB COMMIT response");
          }
          return result;
        },
      };
      expect(
        (await reconcilePhoto(unknown, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
      const restarted = createTestDeleteDb(x.config);
      expect((await restarted.photoUi(x.identity, "history", x.f.observation)).jobs).toContainEqual(
        { mediaId: first.mediaId, requestId: job.requestId },
      );
      expect(
        (await reconcilePhoto(restarted, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("done");
      const badAuth = createPhotoStorage(SUPABASE_URL, x.key, () =>
        Promise.resolve(
          Response.json({ statusCode: "403", error: "Unauthorized" }, { status: 403 }),
        ),
      );
      expect(
        (await reconcilePhoto(restarted, badAuth, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("needs_check");
      expect((await restarted.photoInternal(job.jobId, "read")).state).toBe("done");
    } finally {
      await x.close();
    }
  });

  it("serializes double confirmation and recovers an acknowledged Storage removal whose response was lost", async () => {
    const x = await fixture();
    try {
      const first = await x.add();
      const job = await x.admit(first.mediaId);
      const same = await x.db.photoUi(
        x.identity,
        "request",
        x.f.observation,
        first.mediaId,
        job.requestId,
        job.manifest,
      );
      expect(same.job_id).toBe(job.jobId);
      const outcomes = await Promise.all([
        reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000)),
        reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000)),
      ]);
      expect(outcomes.some((r) => r.status === "done")).toBe(true);
      expect(outcomes.every((r) => r.status === "done" || r.status === "processing")).toBe(true);
      await x.server.storage
        .from("v2-media")
        .upload(first.r.storage_path, x.bytes, { contentType: "image/png" });
      let lost = true;
      const loss = createPhotoStorage(SUPABASE_URL, x.key, async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method === "DELETE" && lost) {
          lost = false;
          await response.body?.cancel();
          throw new TypeError("lost Storage response");
        }
        return response;
      });
      expect((await reconcilePhoto(x.db, loss, job.jobId, AbortSignal.timeout(40000))).status).toBe(
        "needs_check",
      );
      expect(
        (
          await reconcilePhoto(
            createTestDeleteDb(x.config),
            x.storage,
            job.jobId,
            AbortSignal.timeout(40000),
          )
        ).status,
      ).toBe("done");
      const duplicate = await x.add();
      expect(duplicate.mediaId).not.toBe(first.mediaId);
      expect(
        (await x.server.storage.from("v2-media").download(duplicate.r.storage_path)).error,
      ).toBeNull();
    } finally {
      await x.close();
    }
  });

  it("an already-started thumbnail write can finish after admission, but registration and fresh generation are refused", async () => {
    const x = await fixture();
    try {
      const first = await x.add();
      const real = createThumbnailStorage(SUPABASE_URL, x.key);
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((r) => {
        entered = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const inFlight = x.generate(first.mediaId, {
        ...real,
        async store(...args) {
          entered();
          await gate;
          return real.store(...args);
        },
      });
      await started;
      const job = await x.admit(first.mediaId);
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("done");
      release();
      expect((await inFlight).status).toBe(404);
      expect((await x.server.storage.from("v2-media").download(first.thumbnail)).error).toBeNull();
      expect(
        (await reconcilePhoto(x.db, x.storage, job.jobId, AbortSignal.timeout(40000))).status,
      ).toBe("done");
    } finally {
      await x.close();
    }
  });
});
