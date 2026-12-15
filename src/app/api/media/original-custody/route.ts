import { z } from "zod";
import { createDeliveryDb, deliveryDbConfig } from "@/lib/media/delivery/db";
import { registerDelivery } from "@/lib/media/delivery/control";
import { DeliveryError, privateHeaders, refusal } from "@/lib/media/delivery/protocol";
import { ownerOriginalCustodyEnabled } from "@/lib/media/native-v2/features";
import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import { custodyPage } from "@/lib/media/original-custody/contract";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export async function GET(request: Request) {
  if (!ownerOriginalCustodyEnabled()) return refusal();
  const params = new URL(request.url).searchParams;
  const survey = z.uuid().safeParse(params.get("survey"));
  const after = z.uuid().nullable().safeParse(params.get("after"));
  if (
    !survey.success ||
    !after.success ||
    params.getAll("survey").length !== 1 ||
    params.getAll("after").length > 1 ||
    [...params.keys()].some((key) => key !== "survey" && key !== "after") ||
    ![null, "same-origin"].includes(request.headers.get("sec-fetch-site"))
  )
    return refusal(400);

  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(10_000)]);
  let unregister: (() => void) | undefined;
  try {
    const identity = await createUploadIdentityVerifier(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      async (input, init) => {
        const response = await fetch(input, init);
        if (response.status === 429 || response.status >= 500) {
          await response.body?.cancel();
          throw new DeliveryError(503);
        }
        return response;
      },
    )(request, signal);
    if (identity.anonymous || !identity.authSessionId) return refusal(403);
    unregister = registerDelivery(identity.subject, () => stop.abort());
    const db = createDeliveryDb(deliveryDbConfig());
    const value = await db.originalCustodyInventory(
      { ...identity, authSessionId: identity.authSessionId },
      survey.data,
      after.data,
      signal,
    );
    signal.throwIfAborted();
    if (value === null) return refusal();
    const result = custodyPage.parse(value);
    if (result.rows.some((row) => row.survey !== survey.data)) return refusal(503);
    return Response.json(result, { headers: privateHeaders() });
  } catch (error) {
    return refusal(error instanceof DeliveryError ? error.status : 503);
  } finally {
    unregister?.();
  }
}
