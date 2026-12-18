import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { finalizationFixture, evidence, reserveSql, inspectSql } from "../fixtures/r3-finalization";
import { originalBytes, originalDigest } from "../fixtures/r3-upload";

afterAll(closeDb);
it("fixes preview-only scope, keeps receipt evidence and archives only after all keys reconcile", async () => {
  const db = await admin.connect();
  const caller = "preview_cleanup_" + randomUUID().replaceAll("-", "");
  try {
    await db.query("begin");
    const f = await finalizationFixture(db);
    const session = randomUUID();
    const observation = randomUUID();
    const actor = f.actors.creator.participant;
    await db.query("reset role");
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "delete from public.session_memberships where survey_id=$1 and participant_id<>$2",
      [f.survey, actor],
    );
    await db.query(
      `insert into public.observations(id,observer_id,owner_id,creator_participant_id,survey_id,client_sync_id,notes)
       values ($1,$2,$2,$3,$4,$5,'body retained by A')`,
      [observation, f.actor.subject, actor, f.survey, randomUUID()],
    );
    await db.query(
      `insert into private.official_survey_create_operations(creator_participant_id,operation_id,survey_id,
        program_id,site_id,requested_start_mode,effective_started_at,effective_time_zone,created_at)
       values ($1,$2,$3,$4,$5,'server_time',now(),'Asia/Tokyo',now())`,
      [actor, randomUUID(), f.survey, f.program, f.site],
    );
    await db.query("set local session_replication_role='origin'");
    await db.query("insert into auth.sessions(id,user_id) values ($1,$2)", [
      session,
      f.actor.subject,
    ]);
    await db.query("select private.test_delete_manage_owner_account($1,$2,true)", [
      f.actor.subject,
      actor,
    ]);
    await db.query("update private.native_media_admission set mode='preview_only'");
    const identity = [...evidence(f.actor), session];
    const upload = async (action: string, intent: unknown) =>
      (
        await db.query("select private.owner_preview_operation($1,$2,$3,$4,$5,$6,$7) result", [
          ...identity,
          observation,
          action,
          intent,
        ])
      ).rows[0].result;
    const attached: { receipt: { mediaId: string; operationId: string }; path: string }[] = [];
    for (const sourceMime of ["image/png", "video/mp4"]) {
      const legacy = sourceMime === "image/png";
      if (!legacy) await db.query("update private.owner_preview_generation set generation=2");
      const intent = {
        mediaId: randomUUID(),
        operationId: randomUUID(),
        sourceId: randomUUID(),
        sourceSize: 100,
        sourceMime,
        sourceSha: "ab".repeat(32),
        profile: sourceMime === "image/png" ? "photo-webp-v1" : "poster-webp-v1",
        size: 66,
        width: 8,
        height: 6,
        sha256: "cd".repeat(32),
        sendTicket: randomBytes(32).toString("hex"),
      };
      const { path } = await upload(legacy ? "prepare" : "grant", intent);
      const object = randomUUID();
      await db.query(
        `insert into storage.objects(id,bucket_id,name,version,metadata,user_metadata)
         values ($1,'v2-previews',$2,$3,$4,$5)`,
        [
          object,
          path,
          randomUUID(),
          { size: 66, mimetype: "image/webp" },
          legacy ? null : { ownerPreviewSend: intent.sendTicket },
        ],
      );
      const { receipt } = await upload(legacy ? "finish" : "confirm", {
        ...intent,
        storageObjectId: object,
        storageKey: "v2-previews/" + path,
      });
      attached.push({ receipt, path });
    }
    await db.query(`create role ${caller} login noinherit; grant test_delete_server to ${caller}`);
    const types = ["owner_preview_only"];
    const configure = async (types: string[]) => {
      const {
        rows: [authority],
      } = await db.query(
        "select private.disposal_configure(generation,$1,$2)::text generation from private.disposal_authority",
        [types, caller],
      );
      return {
        allowOwner: true,
        disposalConfig: { version: 1, generation: authority.generation, types },
      };
    };
    const run = async (sql: string, params: unknown[], credential = identity) => {
      await db.query(
        `set local session authorization ${caller}; set local role test_delete_server`,
      );
      const result = (await db.query(sql, [...credential, ...params])).rows[0].result;
      await db.query("reset session authorization; reset role");
      return result;
    };
    const ui = (
      action: string,
      media: string | null,
      request: string,
      input: unknown,
      credential = identity,
    ) =>
      run(
        "select private.media_disposal_ui($1,$2,$3,$4,$5,$6,$7,$8,$9) result",
        [action, observation, media, request, input],
        credential,
      );
    const list = (params: object, credential = identity) =>
      run(
        "select private.test_delete_bundle_ui($1,$2,$3,$4,'list',null,null,$5) result",
        [{ displayVersion: 1, protocolVersion: 2, ...params }],
        credential,
      );
    const denied = async (request: () => Promise<unknown>) => {
      await db.query("savepoint denied");
      try {
        await expect(request()).rejects.toMatchObject({ code: "42501" });
      } finally {
        await db.query("rollback to savepoint denied; release savepoint denied");
      }
    };
    await run("select private.test_delete_candidate($1,$2,$3,$4,$5,true) result", [observation]);
    const unrelatedMarker = randomUUID();
    await db.query(
      "insert into private.test_delete_candidates(auth_subject,participant_id,observation_id) values($1,$2,$3)",
      [f.actor.subject, actor, unrelatedMarker],
    );
    expect((await list({})).items).toMatchObject([{ observationId: observation, eligible: false }]);
    const otherTypes = await configure(["migrated_media"]);
    expect((await list(otherTypes)).items).toMatchObject([
      { observationId: observation, eligible: false },
    ]);
    await denied(() => ui("preview", null, randomUUID(), otherTypes));
    const aOnly = await configure(types);
    expect((await list(aOnly)).items).toMatchObject([
      { observationId: observation, eligible: false, holdReason: "preview_only" },
    ]);
    const admission = await configure([
      "migrated_empty_observation",
      "migrated_media",
      "mixed_observation",
      "owner_preview_only",
      "retired_preview",
      "upper_location",
      "upper_program",
      "upper_site",
      "upper_survey",
    ]);
    expect((await list(admission)).items).toMatchObject([
      { observationId: observation, eligible: false, holdReason: "preview_only" },
    ]);
    await db.query("savepoint missing_drain");
    await expect(
      ui("preview", attached[0].receipt.mediaId, randomUUID(), admission),
    ).rejects.toThrow("disposal_unavailable");
    await db.query("rollback to savepoint missing_drain");
    await db.query(
      `insert into private.media_disposal_drain_receipts(bucket,path,catalog_identity,operation_id,
       after_attempt,verified_at,valid_until,evidence_reference)
       values('v2-previews',$1,private.media_disposal_catalog('v2-previews',$1),$2,0,
       clock_timestamp(),clock_timestamp()+interval '1 minute','synthetic verified legacy receipt')`,
      [attached[0].path, attached[0].receipt.operationId],
    );
    expect((await list(admission)).items).toMatchObject([
      { observationId: observation, eligible: true, mediaCounts: { photos: 1, videos: 1 } },
    ]);
    expect((await ui("preview", null, randomUUID(), admission)).summary.disposal).toMatchObject({
      previewOnly: true,
      wholeObservation: true,
      displays: 2,
    });
    expect(
      (
        await db.query("select 1 from private.test_delete_scopes where review_observation_id=$1", [
          observation,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await db.query("select 1 from private.test_delete_jobs where observation_id=$1", [
          observation,
        ])
      ).rowCount,
    ).toBe(0);
    await db.query("savepoint mixed_closure");
    await db.query("set local session_replication_role='replica'");
    await db.query("update private.media_upload_reservations set observation_id=$1 where id=$2", [
      observation,
      f.reservation.id,
    ]);
    await db.query("set local session_replication_role='origin'");
    expect((await list(admission)).items).toMatchObject([
      { observationId: observation, eligible: false },
    ]);
    await denied(() => ui("preview", null, randomUUID(), admission));
    await db.query("rollback to savepoint mixed_closure; release savepoint mixed_closure");
    const completed = [];
    for (const media of [attached[0].receipt.mediaId, null]) {
      const request = randomUUID();
      const { manifest, summary } = await ui("preview", media, request, admission);
      expect(summary.disposal).toMatchObject({
        previewOnly: true,
        wholeObservation: media === null,
        displays: 1,
      });
      const confirmation = {
        ...admission,
        manifest,
        confirmed: true,
        confirmationVersion: 3,
        expiresMs: Date.now() + 20_000,
      };
      const job = await ui("confirm", media, request, confirmation);
      expect(job.children).toHaveLength(1);
      const [child] = job.children;
      const [key] = child.keys;
      const step = (action: string, childId: string | null, input: unknown) =>
        run("select private.media_disposal_step($1,$2,$3,$4,$5,$6,$7,$8) result", [
          job.jobId,
          action,
          childId,
          input,
        ]);
      expect(await step("begin", null, admission)).toEqual({ state: "started" });
      const claim = randomUUID();
      expect(await step("claim", child.jobId, { ...key, claim })).toEqual({ state: "claimed" });
      // Model the Storage catalogue transaction here. Real HTTP readback and
      // response loss are exercised by the disposable Storage fixture.
      await db.query("set local session_replication_role='replica'");
      await db.query("delete from storage.objects where bucket_id='v2-previews' and name=$1", [
        key.path,
      ]);
      await db.query("set local session_replication_role='origin'");
      expect(
        await step("absent", child.jobId, { ...key, proof: "authorized_storage_get" }),
      ).toEqual({ state: "absent" });
      expect(await step("finalize", null, null)).toMatchObject({ state: "done" });
      expect(await ui("inspect", media, request, null)).toMatchObject({ state: "done" });
      completed.push({ media, request, jobId: job.jobId, confirmation });
      if (media) {
        expect(await upload("list", {})).toEqual([
          { mediaId: attached[1].receipt.mediaId, profile: "poster-webp-v1" },
        ]);
        expect((await upload("read", { mediaId: attached[1].receipt.mediaId })).receipt).toEqual(
          attached[1].receipt,
        );
        expect((await list(admission)).items).toMatchObject([
          { observationId: observation, eligible: true, mediaCounts: { photos: 0, videos: 1 } },
        ]);
        await db.query("savepoint unrelated_archive");
        await db.query("set local session_replication_role='replica'");
        await db.query("update public.observations set archived_at=clock_timestamp() where id=$1", [
          observation,
        ]);
        await db.query("set local session_replication_role='origin'");
        await denied(() => ui("inspect", media, request, null));
        await db.query(
          "rollback to savepoint unrelated_archive; release savepoint unrelated_archive",
        );
      }
    }
    const firstPage = await list(admission);
    expect(firstPage.items).toEqual([]);
    expect(firstPage.jobs).toEqual(
      expect.arrayContaining(
        completed.map(({ request }) =>
          expect.objectContaining({ observationId: observation, requestId: request }),
        ),
      ),
    );
    const after = { at: new Date(Date.now() + 1000).toISOString(), id: randomUUID() };
    expect((await list({ ...admission, stream: "observations", cursor: after })).items).toEqual([]);
    expect(
      (
        await db.query(
          "select observation_id from private.test_delete_candidates where auth_subject=$1",
          [f.actor.subject],
        )
      ).rows,
    ).toEqual([{ observation_id: unrelatedMarker }]);
    const activity = async () =>
      (
        await db.query(
          `select
      (select count(*)::int from private.test_delete_jobs where observation_id=$1) as jobs,
      (select count(*)::int from private.media_disposal_claims) as claims,
      (select count(*)::int from storage.objects where bucket_id='v2-previews' and name=any($2)) as objects`,
          [observation, attached.map(({ path }) => path)],
        )
      ).rows[0];
    const beforeReplay = await activity();
    expect(beforeReplay.objects).toBe(0);
    for (const { media, request, jobId, confirmation } of completed) {
      expect(await ui("inspect", media, request, null)).toMatchObject({
        state: "done",
        jobId,
        requestId: request,
      });
      expect(await ui("confirm", media, request, confirmation)).toMatchObject({
        state: "done",
        jobId,
      });
    }
    expect(await activity()).toEqual(beforeReplay);
    const old = completed[0];
    await denied(() => ui("inspect", null, old.request, null));
    const expired = [...identity.slice(0, 3), randomUUID()];
    await denied(() => ui("inspect", old.media, old.request, null, expired));
    await denied(() => list(admission, expired));
    await db.query("savepoint reappeared_storage");
    await db.query("set local session_replication_role='replica'");
    await db.query("insert into storage.objects(bucket_id,name) values ('v2-previews',$1)", [
      attached[0].path,
    ]);
    await db.query("set local session_replication_role='origin'");
    await denied(() => ui("inspect", old.media, old.request, null));
    await db.query(
      "rollback to savepoint reappeared_storage; release savepoint reappeared_storage",
    );
    const retained = (
      await db.query("select archived_at,notes from public.observations where id=$1", [observation])
    ).rows[0];
    expect(retained).toMatchObject({ archived_at: expect.any(Date), notes: "body retained by A" });
    expect(
      (
        await db.query(
          `select count(*)::int count from private.owner_preview_sources s
       join private.owner_preview_receipts r using (media_id,operation_id,storage_path) where s.observation_id=$1`,
          [observation],
        )
      ).rows[0].count,
    ).toBe(2);
    expect(
      (
        await db.query("select 1 from private.media_upload_reservations where id=$1", [
          f.reservation.id,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await db.query("rollback");
    db.release();
  }
});

it("orders closed original admission, recovery, owner preview receipts and revocation", async () => {
  const db = await admin.connect();
  const denied = async (sql: string, args: unknown[] = []) => {
    await db.query("savepoint refuse");
    try {
      await expect(db.query(sql, args)).rejects.toThrow();
    } finally {
      await db.query("rollback to savepoint refuse");
    }
  };
  try {
    await db.query("begin");
    const f = await finalizationFixture(db);
    const session = randomUUID();
    await db.query("reset role");
    await db.query("insert into auth.sessions(id,user_id) values ($1,$2)", [
      session,
      f.actor.subject,
    ]);
    const r = f.reservation,
      id = randomUUID(),
      operation = randomUUID();
    const intent = {
      mediaId: id,
      operationId: operation,
      sourceId: randomUUID(),
      sourceSize: originalBytes.length,
      sourceMime: "image/jpeg",
      sourceSha: originalDigest,
      profile: "photo-webp-v1",
      size: 32,
      width: 4,
      height: 3,
      sha256: "cd".repeat(32),
    };
    const sql = "select private.owner_preview_operation($1,$2,$3,$4,$5,$6,$7) result";
    const args = (action: string, data: unknown = intent) => [
      ...evidence(f.actor),
      session,
      f.observation,
      action,
      data,
    ];
    const run = async (action: string, data?: unknown) =>
      (await db.query(sql, args(action, data))).rows[0].result;
    await denied(sql, args("prepare"));
    expect((await db.query("select mode from private.native_media_admission")).rows[0].mode).toBe(
      "accept_original",
    );
    const expired: { id: string; operation_id: string; storage_path: string }[] = [];
    for (let i = 0; i < 2; i++) {
      await db.query("set local role media_upload_server");
      const { payload } = (
        await db.query(reserveSql, [
          ...evidence(f.actor),
          f.observation,
          randomUUID(),
          originalBytes.length,
          "image/jpeg",
          originalDigest,
        ])
      ).rows[0];
      await db.query("reset role");
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 minute',state='uncertain' where id=$1",
        [payload.id],
      );
      await db.query("set local session_replication_role='origin'");
      expired.push(payload);
    }
    const resume = "select private.resume_native_media_upload($1,$2,$3,$4,$5,$6,$7) payload";
    const permitArgs = (index: number) => [
      ...evidence(f.actor),
      expired[index].id,
      expired[index].operation_id,
      randomUUID(),
      session,
    ];
    await db.query("set local role media_upload_server");
    expect((await db.query(resume, permitArgs(0))).rows[0].payload.resume_permit.id).toBeTruthy();
    await db.query("reset role");
    await db.query("update private.native_media_admission set mode='preview_only'");
    await db.query("set local role media_upload_server");
    await denied(resume, permitArgs(1));
    await denied(reserveSql, [
      ...evidence(f.actor),
      f.observation,
      randomUUID(),
      originalBytes.length,
      "image/jpeg",
      originalDigest,
    ]);
    expect(
      (await db.query(inspectSql, [...evidence(f.actor), r.id, r.operation_id])).rows[0].payload
        .reservation.id,
    ).toBe(r.id);
    const prepared = await run("prepare");
    expect(prepared).toEqual({ path: id + "/" + operation + ".webp", receipt: null });
    await denied(sql, args("finish"));
    await denied(sql, args("prepare", { ...intent, operationId: randomUUID() }));
    await db.query("reset role");
    await denied("insert into storage.objects(bucket_id,name) values ('v2-media',$1)", [
      expired[0].storage_path,
    ]);
    await denied("insert into storage.objects(bucket_id,name) values ('v2-media',$1)", [
      r.storage_path,
    ]);
    await db.query(
      "insert into storage.objects(bucket_id,name,metadata) values ('v2-previews',$1,$2)",
      [prepared.path, { size: 32, mimetype: "image/webp" }],
    );
    await db.query("set local role media_upload_server");
    expect((await run("inspect")).receipt).toBeNull();
    const receipt = (await run("finish")).receipt;
    expect(receipt).toMatchObject({
      state: "preview_finalized",
      mediaId: id,
      observationId: f.observation,
      operationId: operation,
      sha256: intent.sha256,
    });
    expect((await run("finish")).receipt).toEqual(receipt);
    expect(await run("list", {})).toEqual([{ mediaId: id, profile: "photo-webp-v1" }]);
    expect((await run("release", { mediaId: id })).receipt).toEqual(receipt);
    const inventory = "select private.owner_original_custody_inventory($1,$2,$3,$4,$5,$6) payload";
    const inventoryArgs = [...evidence(f.actor), session, f.survey, null];
    await denied(inventory, inventoryArgs);
    await db.query("set local role media_delivery_server");
    const snapshot = (await db.query(inventory, inventoryArgs)).rows[0].payload;
    expect(snapshot.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id,
          lineage: "preview_only",
          availability: "not_received",
          sha256: null,
        }),
        expect.objectContaining({ id: expired[0].id, lineage: "unresolved", sha256: null }),
      ]),
    );
    expect(JSON.stringify(snapshot)).not.toContain(intent.sourceSha);
    expect(JSON.stringify(snapshot)).not.toContain(prepared.path);
    await db.query("reset role");
    await denied("select private.test_delete_bundle_rows($1,$2,'[]')", [
      f.observation,
      f.actor.subject,
    ]);
    await db.query("set local role media_upload_server");
    await denied(sql, [...evidence(f.actor), session, randomUUID(), "read", { mediaId: id }]);
    const changed = JSON.parse(f.actor.binding);
    changed[4]++;
    await denied(sql, [
      f.actor.subject,
      f.actor.expiresAt,
      JSON.stringify(changed),
      session,
      f.observation,
      "read",
      { mediaId: id },
    ]);
    for (const label of ["viewer", "other"] as const) {
      const identity = await f.identity(label);
      await db.query("reset role");
      const auth = randomUUID();
      await db.query("insert into auth.sessions(id,user_id) values ($1,$2)", [
        auth,
        identity.subject,
      ]);
      await db.query("set local role media_upload_server");
      await denied(sql, [...evidence(identity), auth, f.observation, "read", { mediaId: id }]);
      await db.query("set local role media_delivery_server");
      expect(
        (await db.query(inventory, [...evidence(identity), auth, f.survey, null])).rows[0].payload,
      ).toEqual(label === "viewer" ? null : { rows: [], next: null });
    }
    await db.query("reset role");
    expect(
      (
        await db.query(
          "select count(*)::int n from private.media_upload_receipts where media_asset_id=$1",
          [id],
        )
      ).rows[0].n,
    ).toBe(0);
    await db.query("set local role authenticated");
    expect(
      (await db.query("select id from storage.objects where bucket_id='v2-previews'")).rowCount,
    ).toBe(0);
    await denied("insert into storage.objects(bucket_id,name) values ('v2-previews',$1)", [
      randomUUID(),
    ]);
    await denied(sql, args("read"));
    await db.query("reset role");
    const pending = { ...intent, mediaId: randomUUID(), operationId: randomUUID() };
    const late = await run("prepare", pending);
    await db.query("update private.owner_preview_generation set generation=2");
    expect((await run("release", { mediaId: id })).receipt).toEqual(receipt);
    await denied(
      "insert into storage.objects(bucket_id,name,version) values ('v2-previews',$1,$2)",
      [late.path, randomUUID()],
    );
    const ticket = randomBytes(32).toString("hex");
    const next = {
      ...intent,
      mediaId: randomUUID(),
      operationId: randomUUID(),
      sendTicket: ticket,
    };
    const grant = await run("grant", next);
    expect(grant).toMatchObject({ generation: 2, granted: true, receipt: null });
    expect(
      await run("grant", { ...next, sendTicket: randomBytes(32).toString("hex") }),
    ).toMatchObject({ generation: 2, granted: false, receipt: null });
    const final =
      "insert into storage.objects(id,bucket_id,name,version,metadata,user_metadata) values ($1,'v2-previews',$2,$3,$4,$5)";
    const object = randomUUID();
    const version = randomUUID();
    const registration = [object, grant.path, version, { size: 32, mimetype: "image/webp" }];
    await denied(final, [...registration, { ownerPreviewSend: randomBytes(32).toString("hex") }]);
    await db.query(final, [...registration, { ownerPreviewSend: ticket }]);
    await denied(sql, args("finish", next));
    expect((await run("inspect", next)).receipt).toBeNull();
    await denied(
      sql,
      args("confirm", {
        ...next,
        storageObjectId: randomUUID(),
        storageKey: "v2-previews/" + grant.path,
      }),
    );
    expect(
      (
        await run("confirm", {
          ...next,
          storageObjectId: object,
          storageKey: "v2-previews/" + grant.path,
        })
      ).receipt,
    ).toMatchObject({ mediaId: next.mediaId, operationId: next.operationId });
    await denied("update storage.objects set version=$2 where id=$1", [object, randomUUID()]);
    await denied("delete from storage.objects where id=$1", [object]);
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update public.session_memberships set generation=generation+1 where survey_id=$1 and participant_id=$2",
      [f.survey, f.actors.creator.participant],
    );
    await db.query("set local session_replication_role='origin'");
    await db.query("set local role media_upload_server");
    await denied(sql, args("read"));
  } finally {
    await db.query("rollback");
    db.release();
  }
});
