"use client";
import { z } from "zod";
import { bindingKey } from "../installation/runtime";
import type { ActiveNamespace } from "../queue/db";
import { withNativeMediaContext } from "../media/native-v2/browser";
import { photoDeleteResult, type PhotoDeleteInput } from "./photo-contract";
import { cleanupStatusVersionHeader } from "./contract";
import { syncedDerivativeCache } from "../media/synced-derivative-cache";

const receipt = z.strictObject({ observationId: z.uuid(), mediaId: z.uuid(), requestId: z.uuid() });
export type PhotoReceipt = z.infer<typeof receipt>;
const key = (ns: ActiveNamespace) => `satoyama.photo-delete.requests.v1:${bindingKey(ns)}`;
export function photoReceipts(ns: ActiveNamespace) {
  return z
    .array(receipt)
    .max(500)
    .parse(JSON.parse(localStorage.getItem(key(ns)) ?? "[]"));
}
export function photoDeleteCall(ns: ActiveNamespace, signal: AbortSignal, input: PhotoDeleteInput) {
  return withNativeMediaContext(ns, signal, async (context) => {
    const response = await fetch("/api/test-delete", {
      method: "POST",
      headers: {
        ...(await context.headers()),
        "Content-Type": "application/json",
        [cleanupStatusVersionHeader]: "1",
      },
      body: JSON.stringify(input),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(55_000)]),
    });
    context.assertCurrent();
    if (!response.ok) throw new Error("photo_delete_unknown");
    const result = photoDeleteResult.parse(await response.json());
    context.assertCurrent();
    if ("requestId" in input && "requestId" in result && result.requestId !== input.requestId)
      throw new Error("request_target_mismatch");
    if ("mediaId" in input) {
      if (["done", "processing", "needs_check"].includes(result.status))
        await syncedDerivativeCache.invalidate(ns, input.mediaId, true);
      else if (["preview", "not_registered", "review_again"].includes(result.status))
        await syncedDerivativeCache.allow(ns, input.mediaId);
      else await syncedDerivativeCache.deny(ns, input.mediaId);
    }
    context.assertCurrent();
    return result;
  });
}
export async function confirmPhotoDelete(
  ns: ActiveNamespace,
  signal: AbortSignal,
  value: PhotoReceipt & { token: string },
) {
  return navigator.locks.request(`photo-delete:${bindingKey(ns)}:${value.mediaId}`, async () => {
    const existing = photoReceipts(ns).find((r) => r.mediaId === value.mediaId);
    if (existing) {
      const state = await photoDeleteCall(ns, signal, { action: "photo_inspect", ...existing });
      if (
        state.status !== "not_registered" ||
        existing.requestId !== value.requestId ||
        existing.observationId !== value.observationId
      )
        return state;
    }
    if (!existing)
      await navigator.locks.request(`photo-delete-receipts:${bindingKey(ns)}`, () => {
        const all = photoReceipts(ns);
        if (all.length >= 500) throw new Error("receipt_full");
        const saved = {
          observationId: value.observationId,
          mediaId: value.mediaId,
          requestId: value.requestId,
        };
        localStorage.setItem(key(ns), JSON.stringify([...all, receipt.parse(saved)]));
        if (!photoReceipts(ns).some((r) => r.requestId === value.requestId))
          throw new Error("receipt_not_saved");
      });
    // Revoke this target's URLs and fence earlier responses before dispatch.
    // A positive not_registered/preview result can release this local fence.
    await syncedDerivativeCache.invalidate(ns, value.mediaId, true);
    const result = await photoDeleteCall(ns, signal, {
      action: "photo_confirm",
      token: value.token,
      mediaId: value.mediaId,
    });
    return result;
  });
}
