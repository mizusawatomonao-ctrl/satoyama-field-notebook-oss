import "server-only";
import {
  createTestDeleteDb,
  testDeleteDbConfig,
  TestDeleteListError,
  TestDeleteRejected,
} from "./server";
import { DeliveryError } from "../media/delivery/protocol";
import { createUploadIdentityVerifier } from "../media/native-v2/identity";
import { createPreviewSeal, manifestDigest } from "./preview-seal";
import { createPhotoStorage } from "./photo-storage";
import { reconcilePhoto } from "./photo-server";
import { observationDeleteEnabled } from "./features";
import { readDisposalAuthority } from "./disposal-authority";
import { createMediaDisposalServer } from "./media-disposal-server";
import {
  cleanupStatusVersionHeader,
  deleteOutput,
  summarySchema,
  type ObservationDeleteInput,
  type DeleteOutput,
} from "./contract";

const closedObservation = "t0_observation_v2";
const migratedObservation = "migrated_empty_observation";

/** One durable parent fixes the complete closure. Exact media jobs use #177's
 * bytes/metadata/tombstone reconciliation and their own session leases. */
export async function reconcileObservation(
  db: ReturnType<typeof createTestDeleteDb>,
  storage: ReturnType<typeof createPhotoStorage>,
  jobId: string,
  signal: AbortSignal,
): Promise<DeleteOutput> {
  try {
    return (
      (await db.photoLease(jobId, async (lease) => {
        const bounded = AbortSignal.any([signal, lease]);
        bounded.throwIfAborted();
        await db.bundleInternal(jobId, "begin_delete");
        // Read after the acknowledged start. Durable child proofs carry this
        // sweep across requests; already verified children cannot starve its tail.
        const known = await db.bundleInternal(jobId, "read");
        let held = false;
        for (const child of known.jobs as string[]) {
          bounded.throwIfAborted();
          await db.bundleInternal(jobId, "read");
          const result = await reconcilePhoto(db, storage, child, bounded, {
            readOnly: held,
          });
          if (result.status === "processing") return { status: "processing" } as const;
          if (result.status !== "done") held = true;
        }
        if (held) return { status: "needs_check" } as const;
        bounded.throwIfAborted();
        try {
          const result = await db.bundleInternal(jobId, "finalize");
          return { status: "done", checkedAt: String(result.checkedAt) } as const;
        } catch (error) {
          bounded.throwIfAborted();
          const latest = await db.bundleInternal(jobId, "read");
          if (latest.state === "active" && Array.isArray(latest.jobs) && latest.jobs.length === 0)
            return { status: "attachments_done" } as const;
          throw error;
        }
      })) ?? { status: "processing" }
    );
  } catch {
    return { status: "needs_check" };
  }
}

export function createOwnerObservationDeleteServer(
  env: Record<string, string | undefined> = process.env,
  db = createTestDeleteDb(testDeleteDbConfig(env)),
) {
  const verify = createUploadIdentityVerifier(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
    async (url, options) => {
      const response = await fetch(url, options);
      if (response.status >= 500 || response.status === 429)
        throw new Error("cleanup_auth_transport");
      return response;
    },
  );
  const seal = createPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "");
  const ownerSeal = createPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "", true);
  const migratedSeal = createPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "", false, true);
  const disposeMedia = createMediaDisposalServer(env, db);
  const allowOwner = env.TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED === "true";
  const allowExtended = env.TEST_DELETE_EXTENDED_ENABLED === "true";
  const protocol = { protocolVersion: 2, migratedProtocol: 1 };
  const admission = {
    ...protocol,
    allowOwner,
    allowExtended,
    disposalConfig: readDisposalAuthority(env.TEST_DELETE_DISPOSAL_AUTHORITY),
  };
  const storage = createPhotoStorage(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NATIVE_MEDIA_UPLOAD_STORAGE_KEY ?? "",
  );
  return async (request: Request, input: ObservationDeleteInput): Promise<DeleteOutput> => {
    if (!observationDeleteEnabled(env)) return { status: "unavailable" };
    const statusVersion = request.headers.get(cleanupStatusVersionHeader);
    const showHistory = statusVersion === "1" || statusVersion === "2";
    if (input.action === "list") {
      const identity = await verify(request, AbortSignal.timeout(5000)).catch((error: unknown) => {
        if (error instanceof DeliveryError) throw error;
        throw new TestDeleteListError("identity");
      });
      if (identity.anonymous || !identity.authSessionId) throw new DeliveryError(403);
      const value = await db.bundleUi(identity, "list", null, null, {
        stream: input.stream ?? "both",
        cursor: input.cursor ?? null,
        displayVersion: 1,
        ...admission,
        showHistory,
      });
      const parsed = deleteOutput.safeParse({ status: "listed", ...value });
      if (!parsed.success) throw new TestDeleteListError("response");
      return parsed.data;
    }
    const identity = await verify(request, AbortSignal.timeout(5000));
    if (identity.anonymous || !identity.authSessionId) return { status: "unavailable" };
    if (input.action === "candidate")
      return deleteOutput.parse(await db.candidate(identity, input.observationId, input.marked));
    if (input.action === "stop") {
      const result = await db.stopDisposal(identity, input.observationId);
      return { status: result.state === "stopped" ? "stopped" : "unavailable" };
    }
    const newDisposal = await disposeMedia(
      input,
      identity,
      AbortSignal.any([request.signal, AbortSignal.timeout(40_000)]),
      () => verify(request, AbortSignal.timeout(5000)),
      statusVersion === "2",
    );
    if (newDisposal) return newDisposal;
    const finish = async (
      job: Record<string, unknown>,
      observationId: string,
      requestId: string,
    ) => {
      const jobId = job.job_id;
      if (typeof jobId !== "string") throw new Error("test_delete_current_job_unavailable");
      const persistedId = typeof job.requestId === "string" ? job.requestId : requestId;
      const authorize = async (current = identity) => {
        const known = await db.bundleUi(current, "inspect", observationId, persistedId, {
          showHistory,
          ...protocol,
        });
        if (known.job_id !== jobId || known.requestId !== persistedId.toLowerCase())
          throw new Error("test_delete_current_job_unavailable");
        return known;
      };
      if (job.kind === closedObservation || job.kind === migratedObservation) {
        const known = await authorize(await verify(request, AbortSignal.timeout(5000)));
        if (known.kind === migratedObservation && known.state === "unexplained_missing")
          return deleteOutput.parse({
            status: "needs_check",
            requestId: known.requestId,
            ...(showHistory &&
              typeof known.lastConfirmedAt === "string" && {
                lastConfirmedAt: known.lastConfirmedAt,
              }),
          });
        if (
          known.kind !== job.kind ||
          known.state !== (job.kind === migratedObservation ? "disposed" : "done") ||
          typeof known.checkedAt !== "string"
        )
          throw new Error("test_delete_current_job_unavailable");
        return deleteOutput.parse({
          status: "done",
          requestId: persistedId,
          checkedAt: known.checkedAt,
          ...(showHistory &&
            typeof known.lastConfirmedAt === "string" && {
              lastConfirmedAt: known.lastConfirmedAt,
            }),
        });
      }
      const result = await reconcileObservation(
        { ...db, ...db.bundleSteps(identity, jobId) },
        storage,
        jobId,
        AbortSignal.any([request.signal, AbortSignal.timeout(40_000)]),
      );
      const known = await authorize(await verify(request, AbortSignal.timeout(5000)));
      return deleteOutput.parse({
        ...result,
        requestId: known.requestId,
        ...(showHistory &&
          typeof known.lastConfirmedAt === "string" && {
            lastConfirmedAt: known.lastConfirmedAt,
          }),
      });
    };
    if (input.action === "inspect" || input.action === "preview") {
      const prior = await db.bundleUi(identity, "inspect", input.observationId, input.requestId, {
        showHistory: input.action === "preview" || "statusOnly" in input,
        ...protocol,
      });
      if (
        "statusOnly" in input ||
        (input.action === "preview" && typeof prior.job_id === "string")
      ) {
        if (typeof prior.job_id !== "string" || prior.requestId !== input.requestId.toLowerCase())
          return { status: "unavailable" };
        return deleteOutput.parse({
          status: "needs_check",
          requestId: prior.requestId,
          ...(typeof prior.lastConfirmedAt === "string" && {
            lastConfirmedAt: prior.lastConfirmedAt,
          }),
        });
      }
      if (typeof prior.status === "string") return deleteOutput.parse(prior);
      if (typeof prior.job_id === "string")
        return finish(prior, input.observationId, input.requestId);
      if (prior.state !== "not_found") return { status: "needs_check" };
      let value;
      try {
        value = await db.bundleUi(
          identity,
          "preview",
          input.observationId,
          input.requestId,
          admission,
        );
      } catch (error) {
        const latest = await verify(request, AbortSignal.timeout(5000));
        const raced = await db.bundleUi(
          latest,
          "inspect",
          input.observationId,
          input.requestId,
          protocol,
        );
        if (typeof raced.job_id === "string") {
          if (input.action === "preview") {
            return deleteOutput.parse({ status: "needs_check", requestId: raced.requestId });
          }
          return finish(raced, input.observationId, input.requestId);
        }
        // The second inspect revalidates current Auth/binding. A target that
        // cannot be positively validated stays held without clearing unrelated
        // owner-authorized candidates. This is never a non-admission proof.
        if (raced.state === "not_found") return { status: "needs_check" };
        throw error;
      }
      const manifest = value.manifest as Record<string, unknown>;
      if (
        (manifest.kind !== "t0_observation" &&
          manifest.kind !== closedObservation &&
          manifest.kind !== migratedObservation) ||
        manifest.observation_id !== input.observationId
      )
        throw new Error("test_delete_target_mismatch");
      if (input.action === "inspect") return { status: "not_registered" };
      const owner =
        (manifest.scope as Record<string, unknown> | undefined)?.scope_mode === "owner_observation";
      return {
        status: "preview",
        summary: summarySchema.parse(value.summary),
        token: (manifest.kind === migratedObservation
          ? migratedSeal
          : owner
            ? ownerSeal
            : seal
        ).seal(
          identity,
          input.observationId,
          input.requestId,
          value.manifest as Record<string, unknown>,
        ),
        ...(manifest.kind === migratedObservation
          ? { confirmationVersion: 2 as const }
          : (owner || manifest.kind === closedObservation) && { confirmationVersion: 1 as const }),
      };
    }
    let confirmed;
    const migratedConsent = input.token.startsWith("m1.");
    try {
      confirmed = (
        migratedConsent ? migratedSeal : input.token.startsWith("v2.") ? ownerSeal : seal
      ).open(input.token, identity);
    } catch {
      return { status: "review_again" };
    }
    const { observationId, requestId } = confirmed;
    if (
      migratedConsent &&
      (!("confirmed" in input) ||
        input.observationId !== observationId ||
        input.requestId !== requestId ||
        input.confirmationVersion !== 2)
    )
      return { status: "review_again" };
    if (
      confirmed.owner &&
      (!("confirmed" in input) ||
        input.observationId !== observationId ||
        input.requestId !== requestId ||
        input.confirmationVersion !== confirmed.owner.confirmationVersion)
    )
      return { status: "review_again" };
    const prior = await db.bundleUi(identity, "inspect", observationId, requestId, protocol);
    if (typeof prior.status === "string") return deleteOutput.parse(prior);
    if (typeof prior.job_id === "string") return finish(prior, observationId, requestId);
    if (prior.state !== "not_found") return { status: "needs_check" };
    let manifest: Record<string, unknown>;
    try {
      const value = await db.bundleUi(identity, "preview", observationId, requestId, admission);
      manifest = value.manifest as Record<string, unknown>;
      if (
        (manifest.kind === migratedObservation) !== migratedConsent ||
        manifestDigest(manifest) !== confirmed.digest ||
        manifest.scope_id !== confirmed.scopeId
      )
        return { status: "review_again" };
      const scope = manifest.scope as Record<string, unknown> | undefined;
      if (
        confirmed.owner &&
        (manifest.survey_id !== confirmed.owner.surveyId ||
          scope?.account_revision !== confirmed.owner.revision ||
          scope?.confirmation_version !== confirmed.owner.confirmationVersion)
      )
        return { status: "review_again" };
    } catch (error) {
      const raced = await db.bundleUi(identity, "inspect", observationId, requestId, protocol);
      if (typeof raced.job_id === "string") return finish(raced, observationId, requestId);
      return { status: error instanceof TestDeleteRejected ? "review_again" : "needs_check" };
    }
    if (
      manifest.kind === closedObservation &&
      (!allowExtended ||
        !("confirmed" in input) ||
        input.observationId !== observationId ||
        input.requestId !== requestId ||
        input.confirmationVersion !== 1)
    )
      return { status: "review_again" };
    try {
      const job = await db.bundleUi(
        identity,
        "request",
        observationId,
        requestId,
        migratedConsent
          ? {
              ...admission,
              manifest,
              confirmed: true,
              confirmationVersion: 2,
              expiresMs: confirmed.expires,
            }
          : confirmed.owner || manifest.kind === closedObservation
            ? {
                allowOwner,
                ...(manifest.kind === closedObservation && { ...protocol, allowExtended }),
                manifest,
                confirmed: true,
                confirmationVersion: 1,
                expiresMs: confirmed.expires,
              }
            : manifest,
      );
      if (typeof job.job_id !== "string") return { status: "needs_check" };
      return finish(job, observationId, requestId);
    } catch (error) {
      // Even an acknowledged admission followed by a lost result uses only the
      // same durable ID. Never create another bundle or replay admission here.
      const raced = await db.bundleUi(identity, "inspect", observationId, requestId, protocol);
      if (typeof raced.job_id === "string") return finish(raced, observationId, requestId);
      return { status: error instanceof TestDeleteRejected ? "review_again" : "needs_check" };
    }
  };
}
