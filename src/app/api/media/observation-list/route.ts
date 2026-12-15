import { createDeliveryDb, deliveryDbConfig } from "@/lib/media/delivery/db";
import { registerDelivery } from "@/lib/media/delivery/control";
import { DeliveryError, privateHeaders, refusal } from "@/lib/media/delivery/protocol";
import {
  nativeMediaFeatures,
  ownerObservationListResumeEnabled,
} from "@/lib/media/native-v2/features";
import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import {
  observationListRequest,
  parseObservationList,
  parseObservationMedia,
} from "@/lib/media/observation-list-contract";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

async function readInput(request: Request, signal: AbortSignal) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  const cancel = () => void reader.cancel().catch(() => {});
  let size = 0;
  let text = "";
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return observationListRequest.parse(JSON.parse(text + decoder.decode()));
      size += value.byteLength;
      if (size > 512 * 1024) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  const search = new URL(request.url).search;
  const detailRequest = search === "?detail=1";
  if (detailRequest ? !nativeMediaFeatures().delivery : !ownerObservationListResumeEnabled())
    return refusal();
  if (
    (search && !detailRequest) ||
    ![null, "same-origin"].includes(request.headers.get("sec-fetch-site"))
  )
    return refusal(400);
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(10_000)]);
  const input = await readInput(request, signal);
  if (!input || new Set(input.rows.map((row) => row.id)).size !== input.rows.length)
    return refusal(400);
  if (detailRequest !== (input.detail === true)) return refusal(400);
  if (detailRequest) {
    if (input.rows.length !== 1 || input.rows[0].media !== null) return refusal(400);
  }
  let unregister: (() => void) | undefined;
  try {
    const verify = createUploadIdentityVerifier(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    );
    const identity = await verify(request, signal);
    if (
      identity.anonymous ||
      !identity.authSessionId ||
      identity.binding !== JSON.stringify(input.binding)
    )
      return refusal(403);
    unregister = registerDelivery(identity.subject, () => stop.abort());
    const db = createDeliveryDb(deliveryDbConfig());
    const selection =
      input.detail && process.env.MEDIA_DERIVATIVE_CACHE_ENABLED !== "true"
        ? { ...input, candidates: {} }
        : input;
    const result = await db.confirmObservationList(
      { ...identity, authSessionId: identity.authSessionId },
      selection,
      signal,
    );
    signal.throwIfAborted();
    if (input.detail) {
      const detail = parseObservationMedia(result, selection);
      if (detail) return Response.json(detail, { headers: privateHeaders() });
      // A successful response with the old contract indicates the migration
      // has not landed. The client can use the existing creator-safe and M4 path.
      return refusal(result === null || parseObservationList(result, selection) ? 501 : 503);
    }
    const rows = parseObservationList(result, input);
    return rows ? Response.json(rows, { headers: privateHeaders() }) : refusal(503);
  } catch (error) {
    return refusal(error instanceof DeliveryError ? error.status : 503);
  } finally {
    unregister?.();
  }
}
