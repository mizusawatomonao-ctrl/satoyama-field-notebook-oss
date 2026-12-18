import "server-only";
import { createUploadIdentityVerifier } from "../media/native-v2/identity";
import { readDisposalAuthority } from "./disposal-authority";
import { upperCleanupEnabled } from "./features";
import { createUpperPreviewSeal } from "./preview-seal";
import { createTestDeleteDb, testDeleteDbConfig, TestDeleteRejected } from "./server";
import { upperOutput, type UpperInput, type UpperOutput } from "./upper-contract";

export function createUpperCleanupServer(env: Record<string, string | undefined> = process.env) {
  const db = createTestDeleteDb(testDeleteDbConfig(env));
  const verify = createUploadIdentityVerifier(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
  );
  const config = readDisposalAuthority(env.TEST_DELETE_DISPOSAL_AUTHORITY);
  return async (request: Request, input: UpperInput): Promise<UpperOutput> => {
    // Phase-out may close admission while an existing request still needs inspection.
    if (input.action !== "inspect" && (!upperCleanupEnabled(env) || !config))
      return { status: "unavailable" };
    const identity = await verify(request, AbortSignal.timeout(5000));
    if (identity.anonymous || !identity.authSessionId) return { status: "unavailable" };
    const seal =
      input.action === "preview" || input.action === "confirm"
        ? createUpperPreviewSeal(env.TEST_DELETE_DATABASE_URL ?? "", identity)
        : null;
    let digest: string | null = null;
    if (input.action === "confirm" && seal) {
      try {
        digest = seal.open(input);
      } catch {
        return { status: "review_again" };
      }
    }
    try {
      const value = await db.upperUi(identity, input, config, digest);
      if (input.action === "preview" && seal && value.status === "preview") {
        return upperOutput.parse({
          status: "preview",
          proof: seal.seal(input, value.digest),
          label: value.label,
        });
      }
      return upperOutput.parse(value);
    } catch (error) {
      if (input.action === "confirm" && !(error instanceof TestDeleteRejected))
        return { status: "needs_check" };
      return { status: "unavailable" };
    }
  };
}
