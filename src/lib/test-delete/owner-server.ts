import "server-only";
import { createTestDeleteDb, testDeleteDbConfig, TestDeleteRejected } from "./server";
import { createUploadIdentityVerifier } from "../media/native-v2/identity";
import { createPreviewSeal, manifestDigest } from "./preview-seal";
import { deleteOutput, summarySchema, type DeleteInput, type DeleteOutput } from "./contract";
import { testDeleteUiEnabled } from "./features";

export function createOwnerDeleteServer(env: Record<string, string | undefined> = process.env) {
  const db = createTestDeleteDb(testDeleteDbConfig(env));
  const verify = createUploadIdentityVerifier(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
  );
  const seal = createPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "");
  return async (request: Request, input: DeleteInput): Promise<DeleteOutput> => {
    if (!testDeleteUiEnabled(env)) return { status: "unavailable" };
    const identity = await verify(request, AbortSignal.timeout(5000));
    if (identity.anonymous || !identity.authSessionId) return { status: "unavailable" };
    if (input.action === "list") {
      const value = await db.ui(identity, "list", null, null, {
        stream: input.stream ?? "both",
        cursor: input.cursor ?? null,
      });
      return deleteOutput.parse({ status: "listed", ...value });
    }
    if (input.action === "inspect")
      return deleteOutput.parse(
        await db.ui(identity, "inspect", input.observationId, input.requestId),
      );
    if (input.action === "preview") {
      const value = await db.ui(identity, "preview", input.observationId);
      const summary = summarySchema.parse(value.summary);
      const token = seal.seal(
        identity,
        input.observationId,
        input.requestId,
        value.manifest as Record<string, unknown>,
      );
      return { status: "preview", summary, token };
    }
    let confirmed;
    try {
      confirmed = seal.open(input.token, identity);
    } catch {
      return { status: "review_again" };
    }
    // A repeated confirmation can only read the original job, not re-admit it.
    const prior = await db.ui(identity, "inspect", confirmed.observationId, confirmed.requestId);
    if (prior.status === "done" || prior.status === "processing") return deleteOutput.parse(prior);
    let manifest: Record<string, unknown>;
    try {
      const value = await db.ui(identity, "preview", confirmed.observationId);
      manifest = value.manifest as Record<string, unknown>;
      if (manifestDigest(manifest) !== confirmed.digest || manifest.scope_id !== confirmed.scopeId)
        return { status: "review_again" };
    } catch {
      return { status: "review_again" };
    }
    // From this point, transport/COMMIT failure is UNKNOWN. Never retry either
    // mutation. Only an acknowledged admission authorizes this fixed job finish.
    let admitted = false;
    try {
      const job = await db.ui(
        identity,
        "request",
        confirmed.observationId,
        confirmed.requestId,
        manifest,
      );
      admitted = true;
      if (typeof job.job_id !== "string") return { status: "needs_check" };
      await db.reconcileInternal(job.job_id, true);
      const latest = await verify(request, AbortSignal.timeout(5000));
      return deleteOutput.parse(
        await db.ui(latest, "inspect", confirmed.observationId, confirmed.requestId),
      );
    } catch (error) {
      return {
        status: !admitted && error instanceof TestDeleteRejected ? "review_again" : "needs_check",
      };
    }
  };
}
