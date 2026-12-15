import "server-only";
import { createTestDeleteDb, testDeleteDbConfig, TestDeleteRejected } from "./server";
import { createUploadIdentityVerifier } from "../media/native-v2/identity";
import { createPreviewSeal, manifestDigest } from "./preview-seal";
import { createPhotoStorage, photoManifest, type ThumbnailProof } from "./photo-storage";
import { testDeleteUiEnabled } from "./features";
import { cleanupStatusVersionHeader } from "./contract";
import type { PhotoDeleteInput, PhotoDeleteResult } from "./photo-contract";

export function photoDeleteEnabled(env: Record<string, string | undefined> = process.env) {
  return testDeleteUiEnabled(env) && env.TEST_DELETE_PHOTO_ENABLED === "true";
}

/** Every attempt starts with a durable read. A lost write acknowledgement returns
 * needs_check; a subsequent owner request recovers only this admitted job. */
export async function reconcilePhoto(
  db: Pick<ReturnType<typeof createTestDeleteDb>, "photoInternal"> &
    Partial<Pick<ReturnType<typeof createTestDeleteDb>, "photoLease">>,
  storage: ReturnType<typeof createPhotoStorage>,
  jobId: string,
  signal: AbortSignal,
  bundle?: { readOnly: boolean },
): Promise<PhotoDeleteResult> {
  if (db.photoLease) {
    try {
      const result = (await db.photoLease(jobId, (lease) =>
        reconcilePhoto(
          { photoInternal: db.photoInternal },
          storage,
          jobId,
          AbortSignal.any([signal, lease]),
          bundle,
        ),
      )) ?? { status: "processing" as const };
      return result;
    } catch (error) {
      if (bundle) throw error;
      return { status: "needs_check" };
    }
  }
  let boundaryFailed = false;
  const internal = async (
    action: Parameters<typeof db.photoInternal>[1],
    evidence?: Parameters<typeof db.photoInternal>[2],
  ) => {
    try {
      signal.throwIfAborted();
      return await db.photoInternal(jobId, action, evidence);
    } catch (error) {
      boundaryFailed = true;
      throw error;
    }
  };
  try {
    const known = await internal("read");
    const parsed = photoManifest.safeParse(known.manifest);
    if (!parsed.success || !Array.isArray(known.evidence) || !Array.isArray(known.metadata)) {
      boundaryFailed = true;
      throw new Error("test_delete_fixed_attachment_unavailable");
    }
    const manifest = parsed.data;
    const events = known.evidence as Record<string, unknown>[];
    if (events.some((e) => e.orphan_suspected === true)) return { status: "needs_check" };
    let proof = events.findLast((e) => e.thumbnail)?.thumbnail as ThumbnailProof | undefined;
    // Persist checking before doing any Storage work, including rechecks of done.
    await internal("evidence", { result: "checking" });
    const before = await storage.inspect(manifest, proof, signal);
    proof = before.thumbnail;
    const metadata = known.metadata as { path: string }[];
    if (
      metadata.some((m) =>
        m.path === manifest.original.path ? !before.originalPresent : !before.thumbnailPresent,
      )
    ) {
      await internal("evidence", { result: "needs_check", orphan_suspected: true });
      return { status: "needs_check" };
    }
    await internal("evidence", {
      result: "matched",
      ...(proof ? { thumbnail: proof } : {}),
    });
    if (before.originalPresent || before.thumbnailPresent) {
      if (bundle?.readOnly) throw new Error("storage_still_present");
      // Revalidate scope and the fixed target under one DB lock boundary.
      // Unknown COMMIT acknowledgement must not reach the Storage DELETE.
      await internal("begin_delete");
      signal.throwIfAborted();
      await storage.remove(manifest, signal, async (event) => {
        await internal("read");
        await internal("evidence", event);
      });
    }
    const after = await storage.inspect(manifest, proof, signal);
    if (after.originalPresent || after.thumbnailPresent) throw new Error("storage_reappeared");
    await internal("evidence", {
      storage: "absent",
      api: "authorized_get_missing",
      ...(proof ? { thumbnail: proof } : {}),
    });
    if (bundle?.readOnly && known.state !== "done") return { status: "needs_check" };
    await internal("finalize");
    // DB completion and current Storage absence are separate facts. A late
    // thumbnail/PUT can already have reappeared before we render the result.
    await internal("read");
    const final = await storage.inspect(manifest, proof, signal);
    if (final.originalPresent || final.thumbnailPresent) throw new Error("storage_reappeared");
    await internal("evidence", { storage: "absent", api: "authorized_get_missing" });
    await internal("finalize");
    const latest = await internal("read");
    const evidence = latest.evidence as { result?: string; at: string }[];
    const last = evidence.at(-1);
    if (
      latest.state !== "done" ||
      last?.result !== "done" ||
      (latest.metadata as unknown[]).length !== 0
    )
      throw new Error("unknown");
    return { status: "done", checkedAt: last.at };
  } catch (error) {
    if (bundle && (boundaryFailed || signal.aborted)) throw error;
    // A failed evidence write also remains unknown. Never retry it here.
    try {
      await internal("read");
      await internal("evidence", { result: "needs_check" });
    } catch (error) {
      if (bundle) throw error;
    }
    return { status: "needs_check" };
  }
}

export function createOwnerPhotoDeleteServer(
  env: Record<string, string | undefined> = process.env,
) {
  const db = createTestDeleteDb(testDeleteDbConfig(env));
  const verify = createUploadIdentityVerifier(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
  );
  const seal = createPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "");
  const storage = createPhotoStorage(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NATIVE_MEDIA_UPLOAD_STORAGE_KEY ?? "",
  );
  return async (request: Request, input: PhotoDeleteInput): Promise<PhotoDeleteResult> => {
    if (!photoDeleteEnabled(env)) return { status: "unavailable" };
    const identity = await verify(request, AbortSignal.timeout(5000));
    if (identity.anonymous || !identity.authSessionId) return { status: "unavailable" };
    const finish = async (
      jobId: string,
      observationId: string,
      mediaId: string,
      requestId: string,
    ) => {
      const result = await reconcilePhoto(db, storage, jobId, AbortSignal.timeout(40_000));
      // Internal recovery can finish the fixed job after revocation, but an
      // owner-facing result still requires the latest live Auth/binding.
      const latest = await verify(request, AbortSignal.timeout(5000));
      const known = await db.photoUi(latest, "inspect", observationId, mediaId, requestId);
      if (known.job_id !== jobId) throw new Error("test_delete_current_job_unavailable");
      if (
        result.status !== "done" &&
        result.status !== "processing" &&
        result.status !== "needs_check"
      )
        throw new Error("test_delete_current_job_unavailable");
      return request.headers.get(cleanupStatusVersionHeader) === "1"
        ? { ...result, requestId }
        : result;
    };
    // Preview validates the current owner, exact target, T0 scope and dependencies
    // under the existing DB locks. A bare not_found is not absence evidence.
    const preview = async (observationId: string, mediaId: string, requestId: string) => {
      try {
        const value = await db.photoUi(identity, "preview", observationId, mediaId, requestId);
        const target = photoManifest.parse(value.manifest);
        if (target.media_id !== mediaId || target.observation_id !== observationId)
          throw new Error("photo_target_mismatch");
        return value;
      } catch (error) {
        // An earlier confirm can arrive between inspect and preview. Read that
        // same ID again; never replace it or retry a mutation automatically.
        const raced = await db.photoUi(identity, "inspect", observationId, mediaId, requestId);
        if (typeof raced.job_id === "string") return raced;
        throw error;
      }
    };
    if (input.action === "photo_history") {
      const value = await db.photoUi(identity, "history", input.observationId);
      return { status: "history", jobs: value.jobs as { mediaId: string; requestId: string }[] };
    }
    if (input.action === "photo_inspect") {
      const job = await db.photoUi(
        identity,
        "inspect",
        input.observationId,
        input.mediaId,
        input.requestId,
      );
      if (typeof job.job_id !== "string") {
        if (job.state !== "not_found") return { status: "needs_check" };
        const checked = await preview(input.observationId, input.mediaId, input.requestId);
        if (typeof checked.job_id === "string")
          return finish(checked.job_id, input.observationId, input.mediaId, input.requestId);
        return { status: "not_registered" };
      }
      return finish(job.job_id, input.observationId, input.mediaId, input.requestId);
    }
    if (input.action === "photo_preview") {
      const prior = await db.photoUi(
        identity,
        "inspect",
        input.observationId,
        input.mediaId,
        input.requestId,
      );
      if (typeof prior.job_id === "string")
        return finish(prior.job_id, input.observationId, input.mediaId, input.requestId);
      if (prior.state !== "not_found") return { status: "needs_check" };
      const value = await preview(input.observationId, input.mediaId, input.requestId);
      if (typeof value.job_id === "string")
        return finish(value.job_id, input.observationId, input.mediaId, input.requestId);
      return {
        status: "preview",
        name: String(value.name),
        mediaId: input.mediaId,
        token: seal.seal(
          identity,
          input.observationId,
          input.requestId,
          value.manifest as Record<string, unknown>,
        ),
      };
    }
    let confirmed;
    try {
      confirmed = seal.open(input.token, identity);
    } catch {
      return { status: "review_again" };
    }
    const prior = await db.photoUi(
      identity,
      "inspect",
      confirmed.observationId,
      input.mediaId,
      confirmed.requestId,
    );
    if (typeof prior.job_id === "string")
      return finish(prior.job_id, confirmed.observationId, input.mediaId, confirmed.requestId);
    if (prior.state !== "not_found") return { status: "needs_check" };
    let manifest: Record<string, unknown>;
    try {
      const value = await db.photoUi(
        identity,
        "preview",
        confirmed.observationId,
        input.mediaId,
        confirmed.requestId,
      );
      manifest = value.manifest as Record<string, unknown>;
      if (manifestDigest(manifest) !== confirmed.digest || manifest.scope_id !== confirmed.scopeId)
        return { status: "review_again" };
    } catch (error) {
      const raced = await db.photoUi(
        identity,
        "inspect",
        confirmed.observationId,
        input.mediaId,
        confirmed.requestId,
      );
      if (typeof raced.job_id === "string")
        return finish(raced.job_id, confirmed.observationId, input.mediaId, confirmed.requestId);
      return { status: error instanceof TestDeleteRejected ? "review_again" : "needs_check" };
    }
    let admitted = false;
    try {
      const job = await db.photoUi(
        identity,
        "request",
        confirmed.observationId,
        input.mediaId,
        confirmed.requestId,
        manifest,
      );
      admitted = true;
      if (typeof job.job_id !== "string") return { status: "needs_check" };
      return finish(job.job_id, confirmed.observationId, input.mediaId, confirmed.requestId);
    } catch (error) {
      const raced = await db.photoUi(
        identity,
        "inspect",
        confirmed.observationId,
        input.mediaId,
        confirmed.requestId,
      );
      if (typeof raced.job_id === "string")
        return finish(raced.job_id, confirmed.observationId, input.mediaId, confirmed.requestId);
      return {
        status: !admitted && error instanceof TestDeleteRejected ? "review_again" : "needs_check",
      };
    }
  };
}
