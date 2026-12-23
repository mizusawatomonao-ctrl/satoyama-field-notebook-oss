"use client";
import { z } from "zod";
import { bindingKey } from "../installation/runtime";
import type { ActiveNamespace } from "../queue/db";
import {
  MediaUnavailable,
  withNativeMediaContext,
  type NativeMediaContext,
} from "../media/native-v2/browser";
import { syncedDerivativeCache } from "../media/synced-derivative-cache";
import {
  cleanupStatusVersionHeader,
  deleteOutput,
  type ObservationDeleteInput,
  type DeleteOutput,
  type DeleteJob,
  type DeleteCursor,
  type ConfirmationVersion,
} from "./contract";

const receipt = z
  .object({ observationId: z.uuid(), requestId: z.uuid(), mediaId: z.uuid().optional() })
  .strict();
export type DeleteReceipt = z.infer<typeof receipt>;
const sameTarget = (left: DeleteReceipt, right: DeleteReceipt) =>
  left.observationId === right.observationId && left.mediaId === right.mediaId;
export function receiptKey(namespace: ActiveNamespace, bundle = false) {
  return `satoyama.test-delete.${bundle ? "observations" : "requests"}.v1:${bindingKey(namespace)}`;
}
export function readReceipts(namespace: ActiveNamespace, bundle = false): DeleteReceipt[] {
  const stored = localStorage.getItem(receiptKey(namespace, bundle));
  return stored === null ? [] : z.array(receipt).max(500).parse(JSON.parse(stored));
}
function remember(namespace: ActiveNamespace, value: DeleteReceipt, bundle = false) {
  const previous = readReceipts(namespace, bundle);
  if (previous.some((r) => r.requestId === value.requestId && !sameTarget(r, value)))
    throw new Error("request_target_mismatch");
  const existing = previous.find((r) => sameTarget(r, value));
  if (existing && existing.requestId !== value.requestId) throw new Error("existing_request");
  if (!existing) {
    if (previous.length >= 500) throw new Error("request_storage_full");
    localStorage.setItem(receiptKey(namespace, bundle), JSON.stringify([...previous, value]));
    if (!readReceipts(namespace, bundle).some((r) => r.requestId === value.requestId))
      throw new Error("request_not_saved");
  }
}
async function call(
  context: NativeMediaContext,
  input: ObservationDeleteInput,
  bundle = false,
): Promise<DeleteOutput> {
  const headers = await context.headers();
  const response = await fetch("/api/test-delete", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    headers: {
      ...headers,
      "Content-Type": "application/json",
      ...(bundle && { [cleanupStatusVersionHeader]: "2" }),
    },
    body: JSON.stringify(bundle ? { ...input, action: `observation_${input.action}` } : input),
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(45_000)]),
  });
  context.assertCurrent();
  if (response.status === 401 || response.status === 403) throw new MediaUnavailable();
  if (!response.ok) throw new Error("test_delete_unavailable");
  const value = deleteOutput.parse(await response.json());
  context.assertCurrent();
  return value;
}
export function ownerDeleteCall(
  namespace: ActiveNamespace,
  signal: AbortSignal,
  input: ObservationDeleteInput,
  bundle = false,
) {
  return withNativeMediaContext(namespace, signal, async (context) => {
    const result = await call(context, input, bundle);
    if (
      bundle &&
      input.action === "inspect" &&
      !("statusOnly" in input) &&
      result.status === "not_registered"
    ) {
      if ("mediaId" in input && input.mediaId)
        await syncedDerivativeCache.allow(namespace, input.mediaId);
      else await syncedDerivativeCache.fenceObservation(namespace, input.observationId, false);
    }
    return result;
  });
}
/** Shared installation lock surrounds the per-target cross-tab lock. Persist
 * BEFORE sending. Later receipt use inspects/reconciles only its admitted job;
 * positive non-admission allows explicit confirmation with the same bundle ID. */
export async function confirmOwnerDelete(
  namespace: ActiveNamespace,
  signal: AbortSignal,
  target: DeleteReceipt & { token: string; confirmationVersion?: ConfirmationVersion },
  bundle = false,
): Promise<DeleteOutput> {
  return withNativeMediaContext(namespace, signal, (context) =>
    navigator.locks.request(
      `satoyama-test-delete:${bindingKey(namespace)}:${target.observationId}`,
      async () => {
        context.assertCurrent();
        const previous = readReceipts(namespace, bundle).find((r) => sameTarget(r, target));
        if (previous) {
          const known = await call(context, { action: "inspect", ...previous }, bundle);
          if (
            !bundle ||
            known.status !== "not_registered" ||
            previous.requestId !== target.requestId
          )
            return known;
        }
        const registryLock = `satoyama-test-delete-receipts:${bindingKey(namespace)}`;
        // Different target locks may run concurrently in separate renderers.
        // Serialize the shared receipt array's read/modify/write as well.
        await navigator.locks.request(registryLock, () => {
          context.assertCurrent();
          remember(
            namespace,
            {
              observationId: target.observationId,
              requestId: target.requestId,
              ...(target.mediaId && { mediaId: target.mediaId }),
            },
            bundle,
          );
        });
        let result: DeleteOutput;
        try {
          if (bundle) {
            if (target.mediaId)
              await syncedDerivativeCache.invalidate(namespace, target.mediaId, true);
            else
              await syncedDerivativeCache.fenceObservation(namespace, target.observationId, true);
          }
          result = await call(
            context,
            target.confirmationVersion
              ? {
                  action: "confirm",
                  token: target.token,
                  observationId: target.observationId,
                  requestId: target.requestId,
                  ...(target.mediaId && { mediaId: target.mediaId }),
                  confirmationVersion: target.confirmationVersion,
                  confirmed: true,
                }
              : { action: "confirm", token: target.token },
            bundle,
          );
        } catch {
          return { status: bundle ? "unavailable" : "needs_check" };
        }
        if (bundle && (result.status === "review_again" || result.status === "not_registered")) {
          if (target.mediaId) await syncedDerivativeCache.allow(namespace, target.mediaId);
          else await syncedDerivativeCache.fenceObservation(namespace, target.observationId, false);
        }
        if (result.status === "review_again" && !bundle) {
          await navigator.locks.request(registryLock, () => {
            context.assertCurrent();
            const remaining = readReceipts(namespace).filter(
              (r) => r.requestId !== target.requestId || r.observationId !== target.observationId,
            );
            localStorage.setItem(receiptKey(namespace), JSON.stringify(remaining));
          });
        }
        return result;
      },
    ),
  );
}
export async function inspectReceipts(
  namespace: ActiveNamespace,
  signal: AbortSignal,
  serverJobs: DeleteJob[],
  includeLocal = true,
  bundle = false,
  onJob?: (job: DeleteJob) => void,
  cursor?: DeleteCursor,
) {
  // Never render a durable receipt as success. Current Auth/binding/Session must
  // obtain the status from the limited server reader on every load.
  const receipts = new Map<string, DeleteReceipt>();
  const listedObservations = new Set<string>();
  for (const job of serverJobs)
    receipts.set(job.requestId, {
      observationId: job.observationId,
      requestId: job.requestId,
      ...(job.mediaId && { mediaId: job.mediaId }),
    });
  for (const job of serverJobs) listedObservations.add(job.mediaId ?? job.observationId);
  if (includeLocal) {
    try {
      for (const r of readReceipts(namespace, bundle)) {
        if (!listedObservations.has(r.mediaId ?? r.observationId) && !receipts.has(r.requestId))
          receipts.set(r.requestId, r);
      }
    } catch {
      // Local reconciliation hints are optional. Confirmation still refuses an
      // unreadable registry, since it cannot rule out a prior submission.
    }
  }
  const listed = new Map(serverJobs.map((job) => [job.requestId, job]));
  const jobs = new Map<string, DeleteJob>();
  for (const value of receipts.values()) {
    const indexEntry = listed.get(value.requestId);
    let result = await ownerDeleteCall(
      namespace,
      signal,
      { action: "inspect", ...value },
      bundle,
    ).catch((error: unknown) => {
      if (!bundle || signal.aborted || error instanceof MediaUnavailable) throw error;
      return null;
    });
    if ((!result || result.status === "unavailable") && bundle && indexEntry) {
      signal.throwIfAborted();
      // This retry only reads the same request. It cannot resume its work.
      result = await ownerDeleteCall(
        namespace,
        signal,
        { action: "inspect", ...value, statusOnly: true },
        true,
      ).catch((error: unknown) => {
        if (error instanceof MediaUnavailable) throw error;
        return null;
      });
    }
    if (!result || result.status === "unavailable") {
      if (!bundle) throw new Error("test_delete_unavailable");
      signal.throwIfAborted();
      // Recheck the current identity independently of the failed job. A local
      // hint is never enough to disclose a target, even when this check succeeds.
      const currentList = await ownerDeleteCall(
        namespace,
        signal,
        { action: "list", stream: "jobs", ...(cursor && { cursor }) },
        true,
      );
      if (currentList.status !== "listed") throw new Error("test_delete_unavailable");
      if (indexEntry) {
        const currentEntry = currentList.jobs.find(
          (job) => job.requestId === value.requestId && sameTarget(job, value),
        );
        if (!currentEntry) continue;
        const job: DeleteJob = {
          ...value,
          status: "needs_check",
          ...(currentEntry.lastConfirmedAt && { lastConfirmedAt: currentEntry.lastConfirmedAt }),
        };
        jobs.set(job.requestId, job);
        onJob?.(job);
      }
      continue;
    }
    const persisted = "requestId" in result ? result.requestId : undefined;
    if (indexEntry && persisted && persisted !== value.requestId)
      throw new Error("request_target_mismatch");
    if (
      result.status === "not_registered" ||
      (bundle && !indexEntry && !persisted) ||
      (!bundle && !indexEntry && !["done", "processing"].includes(result.status))
    )
      continue;
    const lastConfirmedAt =
      ("lastConfirmedAt" in result && result.lastConfirmedAt) || indexEntry?.lastConfirmedAt;
    const job: DeleteJob = {
      ...value,
      ...(persisted && { requestId: persisted }),
      status:
        result.status === "done" ||
        result.status === "processing" ||
        result.status === "attachments_done"
          ? result.status
          : "needs_check",
      ...("checkedAt" in result && result.checkedAt ? { checkedAt: result.checkedAt } : {}),
      ...("previewOnly" in result && result.previewOnly ? { previewOnly: true as const } : {}),
      ...(lastConfirmedAt && { lastConfirmedAt }),
    };
    const previous = jobs.get(job.requestId);
    if (previous && previous.observationId !== job.observationId)
      throw new Error("request_target_mismatch");
    jobs.set(job.requestId, job);
    onJob?.(job);
  }
  return [...jobs.values()];
}

export const observationDeleteCall = (
  namespace: ActiveNamespace,
  signal: AbortSignal,
  input: ObservationDeleteInput,
) => ownerDeleteCall(namespace, signal, input, true);
export const confirmObservationDelete = (
  namespace: ActiveNamespace,
  signal: AbortSignal,
  target: DeleteReceipt & { token: string; confirmationVersion?: ConfirmationVersion },
) => confirmOwnerDelete(namespace, signal, target, true);
export const readObservationReceipts = (namespace: ActiveNamespace) =>
  readReceipts(namespace, true);
export const inspectObservationReceipts = (
  namespace: ActiveNamespace,
  signal: AbortSignal,
  jobs: DeleteJob[],
  includeLocal = true,
  onJob?: (job: DeleteJob) => void,
  cursor?: DeleteCursor,
) => inspectReceipts(namespace, signal, jobs, includeLocal, true, onJob, cursor);
