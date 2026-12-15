import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import {
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type QueueItem,
} from "@/lib/queue/db";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import {
  discardNamespaceUnresolved,
  exportAndIsolateNamespace,
  prepareClaimRekeyJournal,
  unresolvedNamespaceState,
} from "./switch-state";

const TARGET: ActiveNamespace = Object.freeze({
  ...TEST_NAMESPACE,
  auth_context_id: "00000000-0000-4000-8000-000000000202",
  participant_id: "00000000-0000-4000-8000-000000000203",
  binding_id: "00000000-0000-4000-8000-000000000204",
  binding_epoch: 2,
});
const UNRELATED: ActiveNamespace = Object.freeze({
  ...TEST_NAMESPACE,
  auth_context_id: "00000000-0000-4000-8000-000000000302",
  participant_id: "00000000-0000-4000-8000-000000000303",
  binding_id: "00000000-0000-4000-8000-000000000304",
});

function item(namespace: ActiveNamespace, id: string, patch: Partial<QueueItem> = {}): QueueItem {
  return {
    recorded_authz_version: 2,
    ...namespaceColumns(namespace),
    id: namespacedRecordId(namespace, id),
    local_id: id,
    kind: "media",
    parent_local_id: null,
    survey_id: "survey",
    server_id: null,
    observation_server_id: "observation",
    state: "failed",
    disposition: "active",
    attempts: 1,
    next_attempt_at: 0,
    last_error_category: "NETWORK",
    last_error_message: "通信に失敗しました",
    label: id,
    payload: { mime_type: "image/jpeg", size_bytes: 4 } as QueueItem["payload"],
    created_at: 1,
    updated_at: 1,
    ...patch,
  };
}

async function addWithBlob(namespace: ActiveNamespace, id: string, patch?: Partial<QueueItem>) {
  const db = getQueueDb(namespace);
  await db.queue_items.add(item(namespace, id, patch));
  await db.media_blobs.add({
    ...namespaceColumns(namespace),
    id: namespacedRecordId(namespace, id),
    local_id: id,
    blob: new Blob([namespace.participant_id]),
    mime: "image/jpeg",
    size: namespace.participant_id.length,
  });
}

afterEach(async () => {
  const db = getQueueDb(TEST_NAMESPACE);
  await Promise.all([
    db.queue_items.clear(),
    db.media_blobs.clear(),
    db.tus_resume.clear(),
    db.switch_journals.clear(),
  ]);
});

describe("identity switch resolution", () => {
  it("distinguishes an empty namespace from unresolved pending/failed/in-flight work", async () => {
    expect(await unresolvedNamespaceState(TEST_NAMESPACE)).toEqual({
      pending: 0,
      failed: 0,
      syncing: 0,
      total: 0,
    });
    const db = getQueueDb(TEST_NAMESPACE);
    await db.queue_items.bulkAdd([
      item(TEST_NAMESPACE, "pending", { state: "pending" }),
      item(TEST_NAMESPACE, "failed"),
      item(TEST_NAMESPACE, "syncing", { state: "syncing" }),
      item(UNRELATED, "other", { state: "pending" }),
    ]);
    expect(await unresolvedNamespaceState(TEST_NAMESPACE)).toEqual({
      pending: 1,
      failed: 1,
      syncing: 1,
      total: 3,
    });
  });

  it("exports bytes, removes secret TUS state and makes records permanently non-dispatchable", async () => {
    await addWithBlob(TEST_NAMESPACE, "export-me");
    await addWithBlob(UNRELATED, "leave-me");
    const db = getQueueDb(TEST_NAMESPACE);
    await db.tus_resume.add({
      ...namespaceColumns(TEST_NAMESPACE),
      id: namespacedRecordId(TEST_NAMESPACE, "tus-secret"),
      fingerprint: "fingerprint",
      local_id: "export-me",
      upload: {
        size: 4,
        metadata: {},
        creationTime: new Date(0).toISOString(),
        uploadUrl: "https://secret.invalid/resume-token",
        parallelUploadUrls: null,
      },
      created_at: 1,
      updated_at: 1,
    });

    const { artifact } = await exportAndIsolateNamespace(TEST_NAMESPACE);
    const text = await artifact.text();
    const parsed = JSON.parse(text) as { schema_version: number; media: unknown[] };
    expect(parsed.schema_version).toBe(1);
    expect(parsed.media).toHaveLength(1);
    expect(text).not.toContain("resume-token");
    expect(
      (await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "export-me")))?.disposition,
    ).toBe("exported");
    expect((await db.queue_items.get(namespacedRecordId(UNRELATED, "leave-me")))?.disposition).toBe(
      "active",
    );
    expect(await db.tus_resume.count()).toBe(0);
    expect((await unresolvedNamespaceState(TEST_NAMESPACE)).total).toBe(0);
  });

  it("confirmed discard deletes only the active namespace and journals atomically", async () => {
    await addWithBlob(TEST_NAMESPACE, "discard-me");
    await addWithBlob(UNRELATED, "keep-me");
    expect(await discardNamespaceUnresolved(TEST_NAMESPACE)).toBe(1);
    const db = getQueueDb(TEST_NAMESPACE);
    expect(
      await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "discard-me")),
    ).toBeUndefined();
    expect(
      await db.media_blobs.get(namespacedRecordId(TEST_NAMESPACE, "discard-me")),
    ).toBeUndefined();
    expect(await db.queue_items.get(namespacedRecordId(UNRELATED, "keep-me"))).toBeDefined();
    expect(await db.switch_journals.where("operation_kind").equals("discard").count()).toBe(1);
  });

  it("blocks export/discard while a server operation is ambiguous", async () => {
    const db = getQueueDb(TEST_NAMESPACE);
    await db.queue_items.add(item(TEST_NAMESPACE, "ambiguous", { state: "syncing" }));
    await expect(exportAndIsolateNamespace(TEST_NAMESPACE)).rejects.toThrow(
      "ambiguous_in_flight_operation",
    );
    await expect(discardNamespaceUnresolved(TEST_NAMESPACE)).rejects.toThrow(
      "ambiguous_in_flight_operation",
    );
    expect(await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "ambiguous"))).toBeDefined();
  });
});

describe("claim re-key journal foundation", () => {
  it("records the future claim inputs without moving identity-bound data", async () => {
    await addWithBlob(TEST_NAMESPACE, "source");
    const db = getQueueDb(TEST_NAMESPACE);
    const tusId = namespacedRecordId(TEST_NAMESPACE, "tus-source");
    await db.tus_resume.add({
      ...namespaceColumns(TEST_NAMESPACE),
      id: tusId,
      fingerprint: "source-fingerprint",
      local_id: "source",
      upload: {
        size: 4,
        metadata: {},
        creationTime: new Date(0).toISOString(),
        uploadUrl: "https://secret.invalid/source-resume-token",
        parallelUploadUrls: null,
      },
      created_at: 1,
      updated_at: 1,
    });
    const migration = await prepareClaimRekeyJournal(TEST_NAMESPACE, TARGET, "receipt-1");
    expect(await db.switch_journals.get(migration)).toMatchObject({
      source_namespace: TEST_NAMESPACE,
      target_namespace: TARGET,
      operation_kind: "claim_rekey",
      expected_queue_ids: ["source"],
      phase: "prepared",
      server_claim_receipt: "receipt-1",
    });
    expect(await db.queue_items.get(namespacedRecordId(TEST_NAMESPACE, "source"))).toBeDefined();
    expect(await db.queue_items.get(namespacedRecordId(TARGET, "source"))).toBeUndefined();
    expect(await db.media_blobs.get(namespacedRecordId(TEST_NAMESPACE, "source"))).toBeDefined();
    expect(await db.media_blobs.get(namespacedRecordId(TARGET, "source"))).toBeUndefined();
    expect(await db.tus_resume.toArray()).toEqual([
      expect.objectContaining({
        ...namespaceColumns(TEST_NAMESPACE),
        id: tusId,
        local_id: "source",
      }),
    ]);
  });
});
