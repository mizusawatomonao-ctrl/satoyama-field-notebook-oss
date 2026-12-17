import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { createClient } from "@supabase/supabase-js";
import { expect, it, vi } from "vitest";
import { m6ApprovalFixture } from "../fixtures/m6-approval";
import { nativeVideo } from "../fixtures/native-video";
import { createLocalM6AtomicWriter } from "../../src/lib/m6-cutover/atomic-writer";
import { createLocalM6M7Transition } from "../../src/lib/m6-cutover/local-transition";
import { createUploadIdentityVerifier } from "../../src/lib/media/native-v2/identity";
import { createTestDeleteDb } from "../../src/lib/test-delete/server";
import { createOwnerObservationDeleteServer } from "../../src/lib/test-delete/observation-server";
import { createRetirementStorage } from "../../src/lib/media/original-custody/retirement-storage";
import { readBack } from "../../src/lib/media/original-custody/browser";
import { createRetirementWorkflow, type Target } from "../../tools/original-retirement/workflow";
import { createDrainReviewer } from "../../tools/original-retirement/drain";

vi.mock("server-only", () => ({}));
const runtimeFile = process.env.M6_M7_RUNTIME_FILE;
if (process.env.CI && !runtimeFile) throw new Error("private synthetic Runtime is required");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfwAAAAASUVORK5CYII=",
  "base64",
);
const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQqGYUr/+BiOh/AAA=", "base64");
const signal = () => AbortSignal.timeout(30_000);
let video: Buffer | undefined;

it
  .skipIf(!runtimeFile)
  .each(["migrated closure", "retired display in a mixed closure", "retired attachment only"])(
  "verifies the official Storage boundary for %s",
  async (variant) => {
    const runtime = JSON.parse(readFileSync(runtimeFile!, "utf8")) as {
      projectUrl: string;
      publishableKey: string;
      serviceKey: string;
      adminUrl: string;
      writerUrl: string;
    };
    for (const url of [runtime.projectUrl, runtime.adminUrl, runtime.writerUrl])
      if (new URL(url).hostname !== "127.0.0.1") throw new Error("loopback fixture required");
    const pool = new Pool({ connectionString: runtime.adminUrl });
    const service = createClient(runtime.projectUrl, runtime.serviceKey, {
      auth: { persistSession: false },
    });
    const storage = service.storage.from("media");
    const login = `media_disposal_${randomBytes(8).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    const dbUrl = new URL(runtime.adminUrl);
    dbUrl.username = login;
    dbUrl.password = password;
    const auth = async () => {
      const email = `sfn-disposal-${randomUUID()}@test.local`;
      const account = await service.auth.admin.createUser({ email, password, email_confirm: true });
      if (!account.data.user) throw new Error(account.error?.message);
      const client = createClient(runtime.projectUrl, runtime.publishableKey, {
        auth: { persistSession: false },
      });
      const signed = await client.auth.signInWithPassword({ email, password });
      if (!signed.data.session) throw new Error(signed.error?.message);
      return { id: account.data.user.id, token: signed.data.session.access_token };
    };
    let generation: string | undefined;
    let retirementSubject: string | undefined;
    try {
      const owner = await auth();
      const grantor = await auth();
      const fixtureDb = await pool.connect();
      const fixture = await (async () => {
        try {
          return await m6ApprovalFixture(fixtureDb, {
            accounts: { owner: owner.id, grantor: grantor.id },
            originals: [png, png, png, png],
            video: { index: 3, bytes: (video ??= await nativeVideo()) },
            omitCrossSurveyCorrection: true,
            derivative: { width: 1, height: 1, bytes: webp },
            storageKey: (subject, id, index) =>
              `${subject}/disposal-originals/${id}.${index === 3 ? "mp4" : "png"}`,
            upload: async (key, data, contentType) => {
              const result = await storage.upload(key, data, { contentType, upsert: false });
              if (result.error) throw new Error(result.error.message);
            },
          });
        } finally {
          fixtureDb.release();
        }
      })();
      const request = (body?: unknown) =>
        new Request(`${runtime.projectUrl}/fixture`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.token}`,
            "content-type": "application/json",
            "x-installation-id": fixture.context.installation_id,
            "x-auth-context-id": fixture.context.auth_context_id,
          },
          body: JSON.stringify(body ?? fixture.target),
        });
      const transitionConfig = {
        projectUrl: runtime.projectUrl,
        publishableKey: runtime.publishableKey,
        connectionString: runtime.writerUrl,
        material: fixture.material,
        isolatedSupabaseDatabase: true,
      };
      const approval = createLocalM6AtomicWriter(transitionConfig);
      const transition = createLocalM6M7Transition({
        ...transitionConfig,
        storageReadCredential: runtime.serviceKey,
        syntheticDerivativeExpectations: [fixture.derivativeExpectation!],
      });
      expect((await approval(request(), signal())).status).toBe("registered");
      for (const phase of ["seal", "cutover"] as const)
        expect(
          (
            await transition(
              request({ phase, request_id: randomUUID(), approval: fixture.target }),
              signal(),
            )
          ).phase,
        ).toBe(phase);

      const observationId = fixture.observations[0];
      const requestId = randomUUID();
      const mediaId = fixture.media[0];
      const surveyId = fixture.target.survey_id;
      const retire = variant !== "migrated closure";
      const individual = variant === "retired attachment only";
      const targetMediaId = individual ? mediaId : null;
      const target = { observationId, requestId, ...(individual && { mediaId }) };
      const types = retire
        ? ["migrated_media", "mixed_observation", "retired_preview"]
        : ["migrated_media"];
      const config = {
        allowOwner: true,
        disposalConfig: { version: 1, generation: "", types },
      };
      const env = {
        NEXT_PUBLIC_SUPABASE_URL: runtime.projectUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: runtime.publishableKey,
        NATIVE_MEDIA_UPLOAD_STORAGE_KEY: runtime.serviceKey,
        TEST_DELETE_DATABASE_URL: dbUrl.href,
        TEST_DELETE_UI_ENABLED: "true",
        TEST_DELETE_NO_MEDIA_ENABLED: "true",
        TEST_DELETE_OBSERVATION_ENABLED: "true",
        TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED: "true",
      };
      await pool.query(
        `create role ${login} login noinherit password '${password}'; grant test_delete_server to ${login}`,
      );
      const db = createTestDeleteDb({ connectionString: dbUrl.href, ssl: false });
      const identity = await createUploadIdentityVerifier(
        runtime.projectUrl,
        runtime.publishableKey,
      )(request(), signal());
      await pool.query("select private.test_delete_manage_owner_account($1,$2,true)", [
        owner.id,
        fixture.ownerParticipant,
      ]);
      const original = (
        await pool.query("select storage_path from public.media_assets where id=$1", [mediaId])
      ).rows[0].storage_path;
      const operation = randomUUID();
      let retirementEvidence: unknown;
      const readRetirement = async () =>
        (
          await pool.query(
            `select to_jsonb(r)-array['disposal_media_detached','disposal_observation_detached','live_media_id','live_observation_id'] original,
          to_jsonb(d) receipt,
          (select jsonb_agg(to_jsonb(e) order by e.attempt,e.event) from private.original_retirement_events e where e.operation_id=r.id) events,
          r.live_media_id, r.live_observation_id
        from private.original_retirements r join private.original_retirement_drain_receipts d on d.operation_id=r.id
        where r.id=$1`,
            [operation],
          )
        ).rows[0];
      if (retire) {
        retirementSubject = owner.id;
        await pool.query(
          `insert into private.original_retirement_control(subject,admit_until,delete_until)
          values($1,clock_timestamp()+interval '30 minutes',clock_timestamp()+interval '30 minutes')`,
          [owner.id],
        );
        const workflow = createRetirementWorkflow({
          entry: (action, item, input) =>
            db.retireOriginal(identity, action, item.survey, item.id, item.operation, input),
          storage: createRetirementStorage(runtime.projectUrl, runtime.serviceKey),
          reviewDrain: createDrainReviewer({
            async observe(targets) {
              return new Map(
                targets.map(({ operation }) => [
                  operation,
                  { reference: "isolated migrated object and no preceding Storage work", work: [] },
                ]),
              );
            },
            async record(target, reference) {
              const {
                rows: [row],
              } = await pool.query(
                `with checked as (select clock_timestamp() verified_at)
                insert into private.original_retirement_drain_receipts
                  (operation_id,storage_identity,after_attempt,verified_at,valid_until,evidence_reference)
                select r.id,r.storage_identity,0,checked.verified_at,checked.verified_at+interval '5 minutes',$5
                  from private.original_retirements r cross join checked
                  where r.id=$1 and r.approval_sha256=$2 and r.storage_identity=$3
                    and r.storage_identity=private.original_retirement_catalog_identity(r.bucket,r.path)
                    and r.media_id=$4 and r.state='retirement_pending'
                    and not exists(select 1 from private.original_retirement_events e where e.operation_id=r.id)
                  returning jsonb_build_object('verifiedAt',verified_at,'validUntil',valid_until,
                    'evidenceReference',evidence_reference) receipt`,
                [
                  target.operation,
                  target.approval,
                  target.storageIdentity,
                  target.media,
                  reference,
                ],
              );
              return row.receipt;
            },
          }),
          async external(row) {
            const verified = await readBack(
              row,
              new File([new Uint8Array(png)], "external.png", { type: "image/png" }),
              "fixture",
              () => {},
            );
            return verified.state === "match"
              ? {
                  digest: verified.sha256,
                  size: png.length,
                  metadata: verified.metadata ?? undefined,
                  metadataState: verified.metadataState,
                }
              : null;
          },
        });
        const planned = await workflow.plan(
          {
            id: mediaId,
            survey: surveyId,
            observation: observationId,
            lineage: "legacy",
            size: png.length,
            mime: "image/png",
            sha256: createHash("sha256").update(png).digest("hex"),
            operation,
            fingerprint: null,
            checks: { external: false, display: false, metadata: false },
            hold: null,
          } satisfies Target,
          signal(),
        );
        expect(planned.hold).toBeNull();
        const approvedPlan = new TextEncoder().encode(
          JSON.stringify({
            schema: "satoyama-original-retirement-plan",
            version: 1,
            project: "synthetic",
            targets: [planned],
          }),
        );
        const approval = createHash("sha256").update(approvedPlan).digest("hex");
        expect(await workflow.runBatch(approvedPlan, approval, signal())).toMatchObject([
          { state: "server_original_retired", hold: null, outcome: "succeeded" },
        ]);
        retirementEvidence = await readRetirement();
        expect((await storage.download(original)).error).not.toBeNull();
      }
      generation = (
        await pool.query(
          `select private.disposal_configure(generation,$2,$1)::text generation
      from private.disposal_authority`,
          [login, types],
        )
      ).rows[0].generation;
      config.disposalConfig.generation = generation!;
      await expect(
        db.mediaDisposalUi(identity, "preview", observationId, targetMediaId, requestId, config),
      ).rejects.toThrow();

      // The fixture completed only its own official uploads before sealing and
      // issued no later writer capability. Bind that evidence to each locator.
      const nonTarget = (
        await pool.query("select storage_path from public.media_assets where id=$1", [
          fixture.media[1],
        ])
      ).rows[0].storage_path;
      const keys: string[] = (
        await pool.query(
          `insert into private.media_disposal_drain_receipts
      select k.storage_bucket,k.storage_path,private.media_disposal_catalog(k.storage_bucket,k.storage_path),
        coalesce(r.id,cut.operation_id),0,clock_timestamp(),clock_timestamp()+interval '10 minutes','synthetic completed physical uploads for this locator'
      from private.protected_media_object_keys k join private.protected_media_objects po on po.id=k.protected_media_object_id
      join public.media_assets m on m.id=po.media_asset_id
      join private.legacy_survey_cutover_completions cut on cut.survey_id=$2
      left join private.original_retirements r on r.media_id=m.id
      where m.observation_id=$1 and ($3::uuid is null or m.id=$3)
        and (r.id is null or (k.storage_bucket,k.storage_path)<>(r.bucket,r.path)) returning path`,
          [observationId, surveyId, targetMediaId],
        )
      ).rows.map((row) => row.path);
      expect(keys).toHaveLength(individual ? 1 : retire ? 2 : 3);
      const before = (
        await pool.query(
          `select to_jsonb(k) seal,to_jsonb(c) completion
      from private.legacy_survey_cutover_completions c
      join private.m6_selected_seal_receipts k on k.readiness_id=c.readiness_id where c.survey_id=$1`,
          [surveyId],
        )
      ).rows;
      const withoutAuthority = createOwnerObservationDeleteServer(env, db);
      if (!retire) {
        const stoppedObservation = fixture.observations[1];
        expect(
          await withoutAuthority(request(), {
            action: "candidate",
            observationId: stoppedObservation,
          }),
        ).toMatchObject({ status: "candidate", stopAvailable: true });
        expect(
          await withoutAuthority(request(), { action: "stop", observationId: stoppedObservation }),
        ).toEqual({ status: "stopped" });
        expect(
          await withoutAuthority(request(), {
            action: "candidate",
            observationId: stoppedObservation,
          }),
        ).toEqual({ status: "candidate", marked: false });
      }
      expect((await withoutAuthority(request(), { action: "preview", ...target })).status).toBe(
        "needs_check",
      );
      const run = createOwnerObservationDeleteServer(
        { ...env, TEST_DELETE_DISPOSAL_AUTHORITY: JSON.stringify(config.disposalConfig) },
        db,
      );
      const preview = await run(request(), { action: "preview", ...target });
      expect(preview).toMatchObject({
        status: "preview",
        confirmationVersion: 3,
        summary: { attachments: { photos: 1, videos: individual ? 0 : 1 } },
      });
      if (preview.status !== "preview") throw new Error("synthetic disposition preview refused");
      const consent = {
        action: "confirm" as const,
        ...target,
        token: preview.token,
        confirmationVersion: 3 as const,
        confirmed: true as const,
      };

      if (retire) {
        expect(await run(request(), consent)).toMatchObject({ status: "done", requestId });
      } else {
        const pin = "disposal_pin_" + randomBytes(6).toString("hex");
        await pool.query(
          `create table private.${pin}(observation uuid references public.observations(id) on delete restrict)`,
        );
        try {
          await pool.query(`insert into private.${pin} values($1)`, [observationId]);
          expect(await run(request(), consent)).toEqual({ status: "review_again" });
          expect(
            (
              await pool.query("select 1 from private.test_delete_jobs where request_id=$1", [
                requestId,
              ])
            ).rowCount,
          ).toBe(0);
          for (const path of keys) expect((await storage.download(path)).error).toBeNull();
        } finally {
          await pool.query(`drop table private.${pin}`);
        }
        const enabled = {
          ...env,
          TEST_DELETE_DISPOSAL_AUTHORITY: JSON.stringify(config.disposalConfig),
        };
        const startLost = createOwnerObservationDeleteServer(enabled, {
          ...db,
          async mediaDisposalStep(...args) {
            const result = await db.mediaDisposalStep(...args);
            if (args[2] === "begin") throw new Error("synthetic start response loss");
            return result;
          },
        });
        expect(await startLost(request(), consent)).toMatchObject({
          status: "needs_check",
          requestId,
        });
        expect(
          (
            await pool.query(
              `select 1 from private.media_disposal_claims where job_id in
          (select id from private.test_delete_jobs where request_id=$1)`,
              [requestId],
            )
          ).rowCount,
        ).toBe(0);
        for (const path of keys) expect((await storage.download(path)).error).toBeNull();

        let issued: { bucket: string; path: string; claim: string } | undefined;
        const claimLost = createOwnerObservationDeleteServer(enabled, {
          ...db,
          async mediaDisposalStep(...args) {
            const result = await db.mediaDisposalStep(...args);
            if (args[2] === "claim") {
              issued = args[4] as typeof issued;
              throw new Error("synthetic claim response loss");
            }
            return result;
          },
        });
        expect(await claimLost(request(), { action: "inspect", ...target })).toMatchObject({
          status: "needs_check",
          requestId,
        });
        if (!issued) throw new Error("claim did not commit");
        const exact = issued as { bucket: string; path: string; claim: string };
        for (const path of keys) expect((await storage.download(path)).error).toBeNull();
        const keyURL = (path: string) =>
          `${runtime.projectUrl}/storage/v1/object/media/${path.split("/").map(encodeURIComponent).join("/")}`;
        const caller = {
          apikey: runtime.serviceKey,
          authorization: `Bearer ${runtime.serviceKey}`,
        };
        const signed = { ...caller, "x-sfn-disposal-claim": exact.claim };
        const priorBytes = async (path: string) =>
          Buffer.from(await (await storage.download(path)).data!.arrayBuffer());
        const rejected = async (path: string, headers: Record<string, string>) => {
          const before = await priorBytes(path);
          const response = await fetch(keyURL(path), { method: "DELETE", headers });
          expect(response.ok).toBe(false);
          await response.body?.cancel();
          expect(await priorBytes(path)).toEqual(before);
        };
        await rejected(exact.path, caller);
        await rejected(nonTarget, signed);
        await rejected(exact.path, {
          ...signed,
          apikey: runtime.publishableKey,
          authorization: `Bearer ${owner.token}`,
        });
        const batch = await fetch(`${runtime.projectUrl}/storage/v1/object/media`, {
          method: "DELETE",
          headers: { ...signed, "content-type": "application/json" },
          body: JSON.stringify({ prefixes: [exact.path] }),
        });
        expect(batch.ok).toBe(false);
        await batch.body?.cancel();
        const { until } = (
          await pool.query(
            "select valid_until until from private.media_disposal_claims where path=$1",
            [exact.path],
          )
        ).rows[0];
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.max(0, Number(until) - Date.now()) + 150),
        );
        await rejected(exact.path, signed);
        await pool.query(
          `insert into private.media_disposal_drain_receipts
          select bucket,path,catalog_identity,operation_id,1,clock_timestamp(),clock_timestamp()+interval '5 minutes','fixture expired unsent claim'
          from private.media_disposal_drain_receipts where path=$1 and after_attempt=0`,
          [exact.path],
        );
        generation = (
          await pool.query("select private.disposal_configure($1,'{}',null)::text generation", [
            generation,
          ])
        ).rows[0].generation;

        const transport = globalThis.fetch;
        let removed = false;
        const failOnce = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const headers = new Headers(init?.headers);
          if (removed || init?.method !== "DELETE" || !headers.has("x-sfn-disposal-claim"))
            return transport(input, init);
          expect(headers.get("x-sfn-disposal-claim")).not.toBe(exact.claim);
          const response = await transport(input, init);
          if (!response.ok) return response;
          removed = true;
          await response.body?.cancel();
          throw new Error("synthetic response lost after deleting the first key");
        });
        try {
          expect(await withoutAuthority(request(), { action: "inspect", ...target })).toMatchObject(
            { status: "needs_check", requestId },
          );
        } finally {
          failOnce.mockRestore();
        }
        expect(removed).toBe(true);
        expect(
          (await pool.query("select 1 from public.observations where id=$1", [observationId]))
            .rowCount,
        ).toBe(1);
        expect(await withoutAuthority(request(), { action: "inspect", ...target })).toMatchObject({
          status: "done",
          requestId,
        });
      }
      for (const path of keys) expect((await storage.download(path)).error).not.toBeNull();
      expect((await storage.download(nonTarget)).error).toBeNull();
      expect(
        (await pool.query("select id from public.observations where id=$1", [observationId]))
          .rowCount,
      ).toBe(individual ? 1 : 0);
      if (retire) {
        expect(await readRetirement()).toEqual({
          ...(retirementEvidence as Record<string, unknown>),
          live_media_id: null,
          live_observation_id: individual ? observationId : null,
        });
        expect(
          (
            await pool.query("select 1 from private.media_disposal_claims where path=$1", [
              original,
            ])
          ).rowCount,
        ).toBe(0);
      }
      expect(
        (
          await pool.query(
            "select live_media_asset_id from private.media_creator_attributions where media_asset_id=$1",
            [mediaId],
          )
        ).rows,
      ).toEqual([{ live_media_asset_id: null }]);
      expect(
        (
          await pool.query(
            `select to_jsonb(k) seal,to_jsonb(c) completion
      from private.legacy_survey_cutover_completions c
      join private.m6_selected_seal_receipts k on k.readiness_id=c.readiness_id where c.survey_id=$1`,
            [surveyId],
          )
        ).rows,
      ).toEqual(before);
      expect(
        (await storage.upload(keys[0], png, { contentType: "image/png" })).error,
      ).not.toBeNull();
      const reader = await pool.connect();
      try {
        const state = (
          await reader.query(`select private.media_disposal_inventory($1,$2,$3,$4) value`, [
            owner.id,
            fixture.ownerParticipant,
            surveyId,
            observationId,
          ])
        ).rows[0].value;
        expect(state).toMatchObject({ state: individual ? "present" : "disposed" });
      } finally {
        reader.release();
      }
    } finally {
      if (generation)
        await pool.query("select private.disposal_configure($1,'{}',null)", [generation]);
      if (retirementSubject)
        await pool.query("delete from private.original_retirement_control where subject=$1", [
          retirementSubject,
        ]);
      await pool.query(`drop role if exists ${login}`);
      await pool.end();
    }
  },
  120_000,
);
