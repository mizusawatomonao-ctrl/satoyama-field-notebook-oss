import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FieldQueueDb,
  closeQueueDatabasesForTests,
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type QueueItem,
} from "@/lib/queue/db";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { createLocalOriginalId, getLocalOriginal, saveLocalOriginal } from "./vault";
import { receiveCameraFile, saveCameraFile } from "./camera-intake";
import {
  attachOriginal,
  createDraft,
  createDraftId,
  createLinkOperationId,
  getPhotoState,
  listUnlinkedOriginals,
} from "@/lib/local-drafts/store";

// Frozen pre-vault schema, not derived from the new implementation.
const V1 = {
  queue_items:
    "&id, local_id, [installation_id+auth_context_id+participant_id+local_id], [installation_id+auth_context_id+participant_id+state], [installation_id+auth_context_id+participant_id+survey_id], [installation_id+auth_context_id+participant_id+parent_local_id], [installation_id+auth_context_id+participant_id+created_at]",
  media_blobs: "&id, local_id, [installation_id+auth_context_id+participant_id+local_id]",
  tus_resume:
    "&id, fingerprint, [installation_id+auth_context_id+participant_id+fingerprint], [installation_id+auth_context_id+participant_id+local_id]",
  switch_journals:
    "&migration_id, [installation_id+auth_context_id+participant_id+phase], operation_kind",
};
// Frozen v2 schema and record shape, independent of FieldQueueDb v5.
const V2 = {
  local_originals: "&id, [installation_id+auth_context_id+participant_id+received_at]",
  original_blobs: "&id",
};
let namespace: ActiveNamespace;
let old: Dexie;
const blob = new Blob(["synthetic legacy original"], { type: "image/jpeg" });
const receipt = () => ({
  local_id: createLocalOriginalId(),
  received_via: "capture_input" as const,
  received_at: 10,
  mime_type: blob.type,
  original_filename: "synthetic.jpg",
  file_last_modified: null,
});
const connections: Dexie[] = [];

async function legacy(version = 1) {
  old = new Dexie(getQueueDb(namespace).name);
  connections.push(old);
  old.version(1).stores(V1);
  if (version === 2) old.version(2).stores(V2);
  await old.open();
  const columns = namespaceColumns(namespace),
    id = namespacedRecordId(namespace, "synthetic-legacy");
  const item: QueueItem = {
    recorded_authz_version: 2,
    ...columns,
    id,
    local_id: "synthetic-legacy",
    kind: "media",
    parent_local_id: null,
    survey_id: "synthetic-survey",
    server_id: null,
    observation_server_id: "synthetic-observation",
    state: "failed",
    disposition: "active",
    attempts: 2,
    next_attempt_at: 0,
    last_error_category: "NETWORK",
    last_error_message: "synthetic",
    label: "synthetic",
    payload: {} as QueueItem["payload"],
    created_at: 1,
    updated_at: 1,
  };
  await old.table("queue_items").add(item);
  await old
    .table("media_blobs")
    .add({ ...columns, id, local_id: item.local_id, blob, mime: blob.type, size: blob.size });
  await old.table("tus_resume").add({
    ...columns,
    id,
    local_id: item.local_id,
    fingerprint: "synthetic-fingerprint",
    upload: {
      size: blob.size,
      metadata: {},
      creationTime: "synthetic",
      uploadUrl: null,
      parallelUploadUrls: null,
    },
    created_at: 1,
    updated_at: 1,
  });
  await old.table("switch_journals").add({
    ...columns,
    migration_id: "synthetic-journal",
    source_namespace: namespace,
    target_namespace: null,
    operation_kind: "export",
    schema_version: 1,
    expected_queue_ids: [item.local_id],
    phase: "committed",
    server_claim_receipt: null,
    created_at: 1,
    updated_at: 1,
  });
  if (version === 2) {
    const input = receipt();
    const originalId = namespacedRecordId(namespace, input.local_id);
    await old.table("local_originals").add({
      ...columns,
      ...input,
      id: originalId,
      binding_id: namespace.binding_id,
      binding_epoch: namespace.binding_epoch,
      size_bytes: blob.size,
      storage_state: "saved",
      checksum_sha256: null,
      verification_state: "pending",
      verification_error: null,
      verified_at: null,
      verification_attempted_at: null,
    });
    await old
      .table("original_blobs")
      .add({ ...columns, id: originalId, local_id: input.local_id, blob });
  }
  return item;
}
beforeEach(() => {
  namespace = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(namespace);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  for (const db of connections.splice(0)) db.close();
  await getQueueDb(namespace).delete();
  closeQueueDatabasesForTests();
  vi.restoreAllMocks();
});

it.each([1, 2])(
  "additively upgrades frozen v%i to v7 without changing old indexes/rows or copying bytes",
  async (version) => {
    const item = await legacy(version);
    const stores = version === 1 ? V1 : { ...V1, ...V2 };
    const snapshot = await Promise.all(
      Object.keys(stores).map((name) => old.table(name).toArray()),
    );
    const indexes = Object.fromEntries(
      Object.keys(stores).map((name) => [
        name,
        {
          primary: old.table(name).schema.primKey.src,
          indexes: old.table(name).schema.indexes.map((index) => index.src),
        },
      ]),
    );
    old.close();
    const db = getQueueDb(namespace);
    await db.open();
    expect(db.verno).toBe(7);
    for (const [index, name] of Object.keys(stores).entries()) {
      expect(db.table(name).schema.primKey.src).toEqual(indexes[name].primary);
      expect(db.table(name).schema.indexes.map((i) => i.src)).toEqual(indexes[name].indexes);
      expect(await db.table(name).toArray()).toEqual(snapshot[index]);
    }
    expect(await (await db.media_blobs.get(item.id))!.blob.arrayBuffer()).toEqual(
      await blob.arrayBuffer(),
    );
    expect(await db.local_originals.count()).toBe(version === 1 ? 0 : 1);
    expect(await db.original_blobs.count()).toBe(version === 1 ? 0 : 1);
    if (version === 2) {
      const original = (await db.local_originals.toArray())[0];
      expect(original).not.toHaveProperty("auth_kind");
      expect(await (await db.original_blobs.toArray())[0].blob.arrayBuffer()).toEqual(
        await blob.arrayBuffer(),
      );
      expect(await getLocalOriginal(namespace, original.local_id)).not.toBeNull();
      expect(await getPhotoState(namespace, original.local_id)).toEqual({
        export_attempts: [],
        intent: "unreviewed",
        revision: 0,
        selection: "unlinked",
      });
      expect(await listUnlinkedOriginals(namespace)).toEqual([original]);
    }
    expect(await db.observation_drafts.count()).toBe(0);
    expect(await db.draft_original_links.count()).toBe(0);
    expect(await db.local_photo_state.count()).toBe(0);
    if (version === 2) {
      const original = (await db.local_originals.toArray())[0],
        draftId = createDraftId();
      await createDraft(namespace, draftId, { survey_id: null, session_id: null, form_values: {} });
      const attached = await attachOriginal(namespace, {
        link_operation_id: createLinkOperationId(),
        draft_id: draftId,
        local_original_id: original.local_id,
        display_order: 0,
        provenance: "user_selection",
        expected_revision: 0,
      });
      expect(attached.link.auth_kind).toBe(namespace.auth_kind);
      expect(await db.local_originals.get(original.id)).toEqual(original);
    }
  },
);

it("default old-tab versionchange closes its connection without reload or data deletion", async () => {
  const item = await legacy();
  const db = getQueueDb(namespace);
  await db.open();
  expect(old.isOpen()).toBe(false);
  expect(await db.queue_items.get(item.id)).toEqual(item);
  expect(await db.media_blobs.count()).toBe(1);
});

it.each([1, 2])(
  "blocked v%i upgrade rejects, preserves the old tab/Queue and retries after blocker closes",
  async (version) => {
    const item = await legacy(version);
    old.on("versionchange", () => false);
    const handle = receiveCameraFile(
      namespace,
      new File([blob], "synthetic.jpg", { type: blob.type, lastModified: 1 }),
    );
    await expect(saveCameraFile(handle)).rejects.toMatchObject({
      code: "UPGRADE_BLOCKED",
    });
    expect(old.isOpen()).toBe(true);
    expect(old.verno).toBe(version);
    expect(await old.table("queue_items").get(item.id)).toEqual(item);
    old.close();
    expect((await saveCameraFile(handle)).created).toBe(true);
    expect(await getQueueDb(namespace).queue_items.get(item.id)).toEqual(item);
    expect(await getQueueDb(namespace).media_blobs.count()).toBe(1);
  },
);

it.each([1, 2])(
  "an aborted v%i to v4 upgrade preserves old rows and can recover",
  async (version) => {
    const item = await legacy(version);
    old.close();
    const failed = new FieldQueueDb(old.name);
    connections.push(failed);
    failed.version(4).upgrade(() => {
      throw new Error("synthetic upgrade failure");
    });
    await expect(failed.open()).rejects.toThrow("synthetic upgrade failure");
    failed.close();
    await old.open();
    expect(old.verno).toBe(version);
    expect(await old.table("queue_items").get(item.id)).toEqual(item);
    old.close();
    await getQueueDb(namespace).open();
    expect(await getQueueDb(namespace).queue_items.get(item.id)).toEqual(item);
  },
);

it("old v1 code can reopen/write existing Queue stores after upgrade without removing vault rows", async () => {
  const item = await legacy();
  old.close();
  const input = receipt();
  await saveLocalOriginal(namespace, input, blob);
  await old.open();
  await old.table("queue_items").update(item.id, { attempts: 3 });
  expect((await old.table("queue_items").get(item.id)).attempts).toBe(3);
  old.close();
  expect(await getLocalOriginal(namespace, input.local_id)).not.toBeNull();
  expect(await getQueueDb(namespace).media_blobs.count()).toBe(1);
});

// Independently frozen B schema. C must not infer/backfill any existing receipt.
const V3 = {
  observation_drafts: "&id, [installation_id+auth_context_id+participant_id+created_at]",
  draft_original_links:
    "&id, draft_key, original_key, &active_original_key, &active_order_key, &detach_key",
  local_photo_state: "&id",
};

it("upgrades frozen v3 preserving draft creation receipts, revisions, selection history, photo-only state, all indexes and bytes", async () => {
  await legacy(2);
  const original = (await old.table("local_originals").toArray())[0];
  old.close();
  const b = new Dexie(old.name);
  connections.push(b);
  b.version(1).stores(V1);
  b.version(2).stores(V2);
  b.version(3).stores(V3);
  await b.open();
  const draftId = crypto.randomUUID(),
    id = namespacedRecordId(namespace, draftId),
    linkId = crypto.randomUUID();
  await b.table("observation_drafts").add({
    ...namespace,
    id,
    draft_id: draftId,
    creation_input: { survey_id: null, session_id: null, form_values: {} },
    survey_id: null,
    session_id: null,
    form_values: {
      notes: "synthetic incomplete",
      observed_at: "",
      current_scientific_name: null,
    },
    state: "editing",
    revision: 3,
    created_at: 1,
    updated_at: 3,
  });
  const detachId = crypto.randomUUID();
  await b.table("draft_original_links").add({
    ...namespace,
    id: namespacedRecordId(namespace, linkId),
    link_operation_id: linkId,
    draft_id: draftId,
    local_original_id: original.local_id,
    draft_key: id,
    original_key: original.id,
    display_order: 0,
    provenance: "user_selection",
    selected_at: 1,
    detached_at: 3,
    detach_operation_id: detachId,
    detach_key: namespacedRecordId(namespace, detachId),
  });
  await b.table("local_photo_state").add({
    ...namespace,
    id: original.id,
    local_original_id: original.local_id,
    intent: "photo_only",
    revision: 2,
    updated_at: 3,
  });
  const stores = Object.keys({ ...V1, ...V2, ...V3 });
  const records = await Promise.all(stores.map((name) => b.table(name).toArray()));
  const indexes = stores.map((name) => [
    b.table(name).schema.primKey.src,
    ...b.table(name).schema.indexes.map((index) => index.src),
  ]);
  b.close();
  const db = getQueueDb(namespace);
  await db.open();
  expect(db.verno).toBe(7);
  for (const [i, name] of stores.entries()) {
    expect(await db.table(name).toArray()).toEqual(records[i]);
    expect([
      db.table(name).schema.primKey.src,
      ...db.table(name).schema.indexes.map((index) => index.src),
    ]).toEqual(indexes[i]);
  }
  expect(await db.draft_commits.count()).toBe(0);
  const { recoverLocalDrafts } = await import("@/lib/local-drafts/commit");
  const recovered = await recoverLocalDrafts(namespace);
  expect(recovered.drafts[0].draft.revision).toBe(3);
  expect(recovered.drafts[0].links[0].detach_operation_id).toBe(detachId);
  expect(recovered.unlinked[0].intent).toBe("photo_only");
  // An old B tab can still write known stores without removing C's additive store.
  await b.open();
  await b.table("local_photo_state").update(original.id, { updated_at: 4 });
  b.close();
  expect((await db.local_photo_state.get(original.id))!.updated_at).toBe(4);
  expect(await (await db.original_blobs.get(original.id))!.blob.arrayBuffer()).toEqual(
    await blob.arrayBuffer(),
  );
  expect(await db.media_blobs.count()).toBe(1);
});
