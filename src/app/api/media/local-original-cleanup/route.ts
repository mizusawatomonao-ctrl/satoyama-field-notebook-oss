import { createHash } from "node:crypto";
import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import { privateHeaders, refusal } from "@/lib/media/delivery/protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (
    process.env.LOCAL_ORIGINAL_CLEANUP_ENABLED !== "true" ||
    ![null, "same-origin"].includes(request.headers.get("sec-fetch-site")) ||
    new URL(request.url).search
  )
    return refusal();
  try {
    const identity = await createUploadIdentityVerifier(
      process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
    )(request, AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
    if (identity.anonymous || !identity.authSessionId) return refusal();
    // Reuse the deployed owner/device admission anchors. Auth and the
    // installation RPC verify all six binding fields before comparison.
    const binding = JSON.parse(identity.binding) as [
      string,
      string,
      string,
      string,
      number,
      string,
    ];
    const anchor = createHash("sha256")
      .update(JSON.stringify(["owner-discard-test-scope-v1", binding.join(":")]), "utf8")
      .digest("hex");
    if (
      !(process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_BINDINGS ?? "")
        .split(",")
        .includes(anchor)
    )
      return refusal();
    return new Response(null, { status: 204, headers: privateHeaders() });
  } catch {
    return refusal();
  }
}
