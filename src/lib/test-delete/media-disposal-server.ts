import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createRetirementStorage,
  disposalStorageLocator,
  disposalStorageObject,
} from "../media/original-custody/retirement-storage";
import type { UploadIdentity } from "../media/native-v2/protocol";
import {
  deleteOutput,
  summarySchema,
  type DeleteOutput,
  type ObservationDeleteInput,
} from "./contract";
import { readDisposalAuthority } from "./disposal-authority";
import { createPreviewSeal, manifestDigest } from "./preview-seal";
import { TestDeleteRejected, type createTestDeleteDb } from "./server";

const jobSchema = z.object({
  jobId: z.uuid(),
  requestId: z.uuid(),
  kind: z.string().optional(),
  state: z.enum(["active", "done", "unexplained_missing"]),
  started: z.boolean(),
  stopped: z.boolean(),
  lastConfirmedAt: z.string().nullable(),
  priorKeys: z.array(disposalStorageLocator),
  children: z.array(
    z.object({
      jobId: z.uuid(),
      mediaId: z.uuid(),
      keys: z.array(disposalStorageObject).min(1),
      retired: disposalStorageLocator.nullable(),
    }),
  ),
});

export function createMediaDisposalServer(
  env: Record<string, string | undefined>,
  db: ReturnType<typeof createTestDeleteDb>,
) {
  const seal = createPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "", false, false, true);
  const admission = {
    allowOwner: env.TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED === "true",
    disposalConfig: readDisposalAuthority(env.TEST_DELETE_DISPOSAL_AUTHORITY),
  };
  const enabled = admission.disposalConfig?.types.some(
    (kind) => kind !== "migrated_empty_observation",
  );
  const verifiedStorage = () =>
    createRetirementStorage(
      env.NEXT_PUBLIC_SUPABASE_URL ?? "",
      env.NATIVE_MEDIA_UPLOAD_STORAGE_KEY ?? "",
    );

  async function reconcile(
    identity: UploadIdentity,
    value: Record<string, unknown>,
    signal: AbortSignal,
    verify: () => Promise<UploadIdentity>,
    showDisposalKind: boolean,
    statusOnly = false,
  ): Promise<DeleteOutput> {
    const job = jobSchema.parse(value);
    const previewOnly =
      showDisposalKind && job.kind === "owner_preview_only" ? { previewOnly: true } : {};
    const unavailable: DeleteOutput = {
      status: "needs_check",
      requestId: job.requestId,
      ...(job.lastConfirmedAt && { lastConfirmedAt: job.lastConfirmedAt }),
    };
    if (
      statusOnly ||
      (job.state === "active" && job.stopped) ||
      job.state === "unexplained_missing"
    )
      return unavailable;
    const run = async (lease: AbortSignal) => {
      const bounded = AbortSignal.any([signal, lease]);
      const storage = verifiedStorage();
      for (const key of job.priorKeys)
        if (!(await storage.isAbsent(key, bounded))) return unavailable;
      const allKeys = job.children.flatMap((child) => child.keys.map((key) => ({ child, key })));
      for (const child of job.children) {
        if (child.retired && !(await storage.isAbsent(child.retired, bounded))) return unavailable;
      }
      if (job.state === "done") {
        for (const { key } of allKeys)
          if (!(await storage.isAbsent(key, bounded))) return unavailable;
        return deleteOutput.parse({
          status: "done",
          requestId: job.requestId,
          checkedAt: new Date().toISOString(),
          lastConfirmedAt: job.lastConfirmedAt,
          ...previewOnly,
        });
      }
      // Before the first start, read back the entire closure. Recovery always
      // uses the same fixed keys. A present object must match even on retry.
      if (!job.started)
        for (const { key } of allKeys)
          if ((await storage.inspectExact(key, bounded)) !== "match") return unavailable;
      bounded.throwIfAborted();
      const begun = await db.mediaDisposalStep(identity, job.jobId, "begin", null, admission);
      if (begun.state !== "started") return unavailable;
      for (const { child, key } of allKeys) {
        let proof = await storage.inspectExact(key, bounded);
        if (proof === "different") return unavailable;
        bounded.throwIfAborted();
        if (proof === "match") {
          const claim = randomUUID();
          const issued = await db.mediaDisposalStep(identity, job.jobId, "claim", child.jobId, {
            bucket: key.bucket,
            path: key.path,
            sha256: key.sha256,
            claim,
          });
          if (issued.state !== "claimed") return unavailable;
          bounded.throwIfAborted();
          await storage.removeDisposal(key, claim, bounded);
          proof = await storage.inspectExact(key, bounded);
          if (proof !== "absent") return unavailable;
        }
        await db.mediaDisposalStep(identity, job.jobId, "absent", child.jobId, {
          bucket: key.bucket,
          path: key.path,
          proof: "authorized_storage_get",
        });
      }
      bounded.throwIfAborted();
      const completed = await db.mediaDisposalStep(identity, job.jobId, "finalize");
      return deleteOutput.parse({
        status: "done",
        requestId: job.requestId,
        checkedAt: completed.checkedAt,
        ...previewOnly,
      });
    };
    const result = await (job.state === "done" ? run(signal) : db.photoLease(job.jobId, run)).catch(
      () => unavailable,
    );
    const known = await db.mediaDisposalStep(await verify(), job.jobId, "read");
    if (known.requestId !== job.requestId || known.jobId !== job.jobId)
      throw new Error("disposal_unavailable");
    if (result?.status === "done" && known.state !== "done") return unavailable;
    return result ?? { status: "processing", requestId: job.requestId };
  }

  return async (
    input: Extract<ObservationDeleteInput, { action: "preview" | "inspect" | "confirm" }>,
    identity: UploadIdentity,
    signal: AbortSignal,
    verify: () => Promise<UploadIdentity>,
    showDisposalKind: boolean,
  ): Promise<DeleteOutput | null> => {
    const mediaId = "mediaId" in input ? (input.mediaId ?? null) : null;
    if (input.action !== "confirm") {
      const existing = await db
        .mediaDisposalUi(identity, "inspect", input.observationId, mediaId, input.requestId)
        .catch((error: unknown) => {
          if (!mediaId && error instanceof TestDeleteRejected) return null;
          throw error;
        });
      if (existing && existing.state !== "not_found")
        return reconcile(
          identity,
          existing,
          signal,
          verify,
          showDisposalKind,
          input.action === "preview" || "statusOnly" in input,
        );
      if ((input.action === "inspect" && (!mediaId || "statusOnly" in input)) || !enabled)
        return mediaId ? { status: "needs_check" } : null;
      const preview = await db
        .mediaDisposalUi(
          identity,
          "preview",
          input.observationId,
          mediaId,
          input.requestId,
          admission,
        )
        .catch((error: unknown) => {
          if (error instanceof TestDeleteRejected) return null;
          throw error;
        });
      if (!preview) return mediaId ? { status: "needs_check" } : null;
      if (input.action === "inspect") return { status: "not_registered" };
      return {
        status: "preview",
        summary: summarySchema.parse(preview.summary),
        token: seal.seal(
          identity,
          input.observationId,
          input.requestId,
          preview.manifest as Record<string, unknown>,
        ),
        confirmationVersion: 3,
      };
    }
    if (!input.token.startsWith("d4.")) return mediaId ? { status: "review_again" } : null;
    let consent;
    try {
      consent = seal.open(input.token, identity);
    } catch {
      return { status: "review_again" };
    }
    if (
      !("confirmed" in input) ||
      input.confirmationVersion !== 3 ||
      input.observationId !== consent.observationId ||
      input.requestId !== consent.requestId ||
      mediaId !== (consent.mediaId ?? null)
    )
      return { status: "review_again" };
    const { observationId, requestId } = consent;
    const existing = await db.mediaDisposalUi(
      identity,
      "inspect",
      observationId,
      mediaId,
      requestId,
    );
    if (existing.state !== "not_found")
      return reconcile(identity, existing, signal, verify, showDisposalKind);
    try {
      const preview = await db.mediaDisposalUi(
        identity,
        "preview",
        observationId,
        mediaId,
        requestId,
        admission,
      );
      if (manifestDigest(preview.manifest) !== consent.digest) return { status: "review_again" };
      const confirmed = await db.mediaDisposalUi(
        identity,
        "confirm",
        observationId,
        mediaId,
        requestId,
        {
          ...admission,
          manifest: preview.manifest,
          confirmed: true,
          confirmationVersion: 3,
          expiresMs: consent.expires,
        },
      );
      return reconcile(identity, confirmed, signal, verify, showDisposalKind);
    } catch (error) {
      // A lost acceptance response leaves only a read of the same request.
      if (error instanceof TestDeleteRejected) return { status: "review_again" };
      const known = await db.mediaDisposalUi(
        await verify(),
        "inspect",
        observationId,
        mediaId,
        requestId,
      );
      return known.state === "not_found"
        ? { status: "needs_check" }
        : {
            status: "needs_check",
            requestId: jobSchema.parse(known).requestId,
          };
    }
  };
}
