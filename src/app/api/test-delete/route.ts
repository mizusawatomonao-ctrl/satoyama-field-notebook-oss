import { NextResponse } from "next/server";
import { observationSearchInput } from "@/lib/field/owner-observation-search-contract";
import { searchOwnObservations } from "@/lib/field/owner-observation-search";
import { DeliveryError } from "@/lib/media/delivery/protocol";
import { deleteInput, observationDeleteInput } from "@/lib/test-delete/contract";
import { testDeleteUiEnabled, observationDeleteEnabled } from "@/lib/test-delete/features";
import { createOwnerObservationDeleteServer } from "@/lib/test-delete/observation-server";
import { createOwnerDeleteServer } from "@/lib/test-delete/owner-server";
import { photoDeleteInput } from "@/lib/test-delete/photo-contract";
import { createOwnerPhotoDeleteServer, photoDeleteEnabled } from "@/lib/test-delete/photo-server";
import { upperInput } from "@/lib/test-delete/upper-contract";
import { createUpperCleanupServer } from "@/lib/test-delete/upper-server";
import { TestDeleteListError } from "@/lib/test-delete/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
async function boundedBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 8192) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}
export async function POST(request: Request) {
  const reply = (value: unknown, status = 200) =>
    NextResponse.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
  if (!testDeleteUiEnabled()) return reply({ status: "unavailable" });
  // Bearer-only; reject cross-origin fetches before Auth/DB resolution. Refusals
  // never include SQL messages, scope reasons or whether a requested ID exists.
  let sameOrigin = false;
  try {
    const origin = new URL(request.headers.get("origin") ?? "");
    sameOrigin =
      origin.host === request.headers.get("host") &&
      (origin.protocol === "https:" ||
        (origin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(origin.hostname)));
  } catch {
    /* Refuse missing/malformed origins. */
  }
  if (!sameOrigin || !request.headers.get("content-type")?.startsWith("application/json"))
    return reply({ status: "unavailable" });
  const started = Date.now();
  const refusalFloor = () =>
    new Promise((resolve) => setTimeout(resolve, Math.max(0, 750 - (Date.now() - started))));
  let observationList = false;
  try {
    const text = await boundedBody(request);
    const raw = JSON.parse(text);
    if (raw?.action === "observation_search") {
      const search = observationSearchInput.safeParse(raw);
      if (!search.success)
        return new NextResponse(null, {
          status: 400,
          headers: { "Cache-Control": "private, no-store" },
        });
      try {
        return reply(await searchOwnObservations(request, search.data));
      } catch (error) {
        return new NextResponse(null, {
          status: error instanceof DeliveryError ? error.status : 503,
          headers: { "Cache-Control": "private, no-store" },
        });
      }
    }
    if (raw?.scope === "upper") {
      const result = await createUpperCleanupServer()(request, upperInput.parse(raw));
      if (result.status === "unavailable" || result.status === "needs_check") await refusalFloor();
      return reply(result);
    }
    const photo = photoDeleteInput.safeParse(raw);
    const bundle = typeof raw?.action === "string" && raw.action.startsWith("observation_");
    const bundleInput =
      bundle && observationDeleteEnabled()
        ? observationDeleteInput.parse({ ...raw, action: raw.action.slice(12) })
        : null;
    observationList = bundleInput?.action === "list";
    const result = bundle
      ? bundleInput
        ? await createOwnerObservationDeleteServer()(request, bundleInput)
        : { status: "unavailable" }
      : photo.success
        ? photoDeleteEnabled()
          ? await createOwnerPhotoDeleteServer()(request, photo.data)
          : { status: "unavailable" }
        : await createOwnerDeleteServer()(request, deleteInput.parse(raw));
    if (["needs_check", "unavailable", "review_again"].includes(result.status))
      await refusalFloor();
    return reply(result);
  } catch (error) {
    if (observationList) {
      // Restricted server logs carry only allowlisted stages/reasons, never the raw error.
      const failure = error instanceof TestDeleteListError ? error : null;
      console.warn("test_delete_observation_list_unavailable", {
        stage: failure?.stage ?? "setup",
        reason: failure?.reason ?? "unknown",
      });
    }
    // One public refusal envelope for absent, other-actor and unavailable data.
    // This floor reduces fast ID-probing distinctions; it is not deletion or
    // Storage convergence evidence.
    await refusalFloor();
    return reply(
      { status: "unavailable" },
      observationList && request.headers.get("x-sfn-cleanup-status-version") === "2"
        ? error instanceof DeliveryError
          ? error.status
          : 503
        : 200,
    );
  }
}
