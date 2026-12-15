/** Synthetic server boundaries only; production never imports this module. */
import type { ObservationPayload, ActiveNamespace } from "../../src/lib/queue/db";
import { getQueueDb, namespacedRecordId, namespaceColumns } from "../../src/lib/queue/db";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { uploadResultSchema } from "../../src/lib/media/native-v2/contract";
import type { NativeMediaContext } from "../../src/lib/media/native-v2/browser";
import { creatorSafeMediaSchema } from "../../src/lib/media/creator-safe-media-contract";
export async function getObservationMediaCreatorSafe(
  _client: unknown,
  observationId: string,
  signal: AbortSignal,
) {
  const response = await fetch(`/synthetic-list?observation=${observationId}`, { signal });
  if (!response.ok) return null;
  const parsed = creatorSafeMediaSchema.safeParse(await response.json());
  return parsed.success && parsed.data.every((entry) => entry.observation_id === observationId)
    ? parsed.data
    : null;
}

export async function enqueueObservation(
  ns: ActiveNamespace,
  payload: ObservationPayload,
  files: unknown[],
  _limit: number,
  version: number,
  localId: string,
) {
  if (files.length || version !== 2) throw new Error("legacy media route used");
  await getQueueDb(ns).queue_items.add({
    ...namespaceColumns(ns),
    id: namespacedRecordId(ns, localId),
    local_id: localId,
    kind: "observation",
    parent_local_id: null,
    survey_id: payload.survey_id,
    server_id: null,
    observation_server_id: null,
    state: "pending",
    disposition: "active",
    attempts: 0,
    next_attempt_at: 0,
    last_error_category: null,
    last_error_message: null,
    label: "synthetic",
    payload,
    created_at: Date.now(),
    updated_at: Date.now(),
    recorded_authz_version: 2,
  });
  return { observationLocalId: localId, mediaLocalIds: [], rejected: [] };
}
export async function runSync(ns: ActiveNamespace) {
  const db = getQueueDb(ns);
  for (const item of await db.queue_items.toArray()) {
    if (item.state === "synced") continue;
    const response = await fetch("/synthetic-observation", {
      method: "POST",
      body: JSON.stringify(item),
    });
    if (response.ok)
      await db.queue_items.update(item.id, {
        state: "synced",
        server_id: (await response.json()).id,
      });
  }
}
export async function updateObservation() {
  return {};
}
export async function withNativeMediaContext<T>(
  ns: ActiveNamespace,
  signal: AbortSignal,
  work: (context: NativeMediaContext) => Promise<T>,
) {
  const assertCurrent = () => {
    if (signal.aborted || !installationRuntime.isActiveBinding(ns))
      throw new Error("stale binding");
  };
  assertCurrent();
  const headers = async () => {
    assertCurrent();
    return {
      Authorization: "Bearer synthetic-local-only",
      "x-installation-id": ns.installation_id,
      "x-auth-context-id": ns.auth_context_id,
    };
  };
  const context = {
    token: installationRuntime.capture(ns)!,
    client: {},
    signal,
    assertCurrent,
    headers,
    bearerHeaders: headers,
    call: async (input: unknown) => {
      const response = await fetch("/synthetic-media", {
        method: "POST",
        headers: await headers(),
        body: JSON.stringify(input),
        signal,
      });
      assertCurrent();
      if ([401, 403].includes(response.status)) {
        const error = new Error("refused");
        error.name = "MediaUnavailable";
        throw error;
      }
      return uploadResultSchema.parse(await response.json());
    },
    storage: {
      from: () => ({
        upload: async (_path: string, file: File) => {
          const response = await fetch("/synthetic-upload", { method: "POST", body: file, signal });
          return { error: response.ok ? null : new Error("upload") };
        },
      }),
    },
  } as unknown as NativeMediaContext;
  return work(context);
}
