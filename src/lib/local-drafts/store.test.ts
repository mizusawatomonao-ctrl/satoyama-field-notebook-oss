import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { receiveCameraFile, saveCameraFile } from "@/lib/original-vault/camera-intake";
import { getLocalOriginal } from "@/lib/original-vault/vault";
import {
  closeQueueDatabasesForTests,
  getQueueDb,
  namespacedRecordId,
  type ActiveNamespace,
} from "@/lib/queue/db";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import {
  attachOriginal,
  createDraft,
  createDraftId,
  createLinkOperationId,
  detachOriginal,
  getDraft,
  getPhotoState,
  listDraftOriginals,
  listDrafts,
  listUnlinkedOriginals,
  setPhotoIntent,
  updateDraft,
  type AttachOriginalInput,
} from "./store";
import type { DraftContent } from "./types";

let namespace: ActiveNamespace;
const empty: DraftContent = { survey_id: null, session_id: null, form_values: {} };
const file = () =>
  new File(["synthetic photo bytes"], "synthetic.jpg", { type: "image/jpeg", lastModified: 1 });
async function original() {
  const handle = receiveCameraFile(namespace, file());
  await saveCameraFile(handle);
  return handle.receipt.local_id;
}
function selection(
  draftId: string,
  localId: Awaited<ReturnType<typeof original>>,
  expected = 0,
  order = 0,
): AttachOriginalInput {
  return {
    link_operation_id: createLinkOperationId(),
    draft_id: draftId,
    local_original_id: localId,
    display_order: order,
    provenance: "user_selection",
    expected_revision: expected,
  };
}
beforeEach(() => {
  namespace = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(namespace);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await getQueueDb(namespace).delete();
  closeQueueDatabasesForTests();
});

it("persists incomplete photo-free drafts, stable IDs, context and raw form values across reopen", async () => {
  const draftId = createDraftId();
  const value = {
    ...empty,
    survey_id: crypto.randomUUID(),
    session_id: crypto.randomUUID(),
    form_values: { notes: "synthetic note", observed_at: "", current_scientific_name: null },
  };
  const created = await createDraft(namespace, draftId, value);
  expect(created).toMatchObject({
    created: true,
    draft: { ...namespace, state: "editing", revision: 0, draft_id: draftId },
  });
  expect((await createDraft(namespace, draftId, value)).created).toBe(false);
  closeQueueDatabasesForTests();
  expect(await getDraft(namespace, draftId)).toEqual(created.draft);
  expect(await listDrafts(namespace)).toEqual([created.draft]);
  expect(await getQueueDb(namespace).queue_items.count()).toBe(0);
});

it("uses revision conflicts for concurrent edits and allows a reread/retry without losing either saved draft", async () => {
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  const outcomes = await Promise.allSettled([
    updateDraft(namespace, id, 0, { ...empty, form_values: { notes: "first" } }),
    updateDraft(namespace, id, 0, { ...empty, form_values: { notes: "second" } }),
  ]);
  expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.find((r) => r.status === "rejected")).toMatchObject({
    reason: { code: "CONFLICT", reason: "REVISION" },
  });
  const saved = (await getDraft(namespace, id))!;
  const next = await updateDraft(namespace, id, saved.revision, {
    ...empty,
    form_values: { notes: "explicit retry" },
  });
  expect(next.revision).toBe(2);
  expect(next.form_values.notes).toBe("explicit retry");
});

it("retries creation against immutable initial input after editing and reopening, preserving current values and revision", async () => {
  const id = createDraftId();
  const initial: DraftContent = { ...empty, form_values: { notes: "initial", observed_at: "" } };
  const edited: DraftContent = {
    ...empty,
    form_values: { notes: "edited", observed_at: "undecided" },
  };
  await createDraft(namespace, id, initial);
  const current = await updateDraft(namespace, id, 0, edited);
  expect(current.creation_input).toEqual(initial);
  closeQueueDatabasesForTests();
  const retry = await createDraft(namespace, id, initial);
  expect(retry).toEqual({ draft: current, created: false });
  expect(await getDraft(namespace, id)).toEqual(current);
  // Even input equal to the latest edit is different from the creation receipt.
  await expect(createDraft(namespace, id, edited)).rejects.toMatchObject({
    code: "CONFLICT",
    reason: "OPERATION_REUSE",
  });
  await expect(
    createDraft(namespace, id, { ...initial, survey_id: crypto.randomUUID() }),
  ).rejects.toMatchObject({ code: "CONFLICT", reason: "OPERATION_REUSE" });
  expect(await getDraft(namespace, id)).toEqual(current);
});

it("preserves edited draft, selection/detach history, photo intent and original bytes on delayed creation retry", async () => {
  const id = createDraftId(),
    localId = await original();
  const initial: DraftContent = { ...empty, form_values: { notes: "initial" } };
  await createDraft(namespace, id, initial);
  await updateDraft(namespace, id, 0, { ...empty, form_values: { notes: "edited" } });
  await setPhotoIntent(namespace, localId, "photo_only", 0);
  const first = selection(id, localId, 1);
  await attachOriginal(namespace, first);
  await detachOriginal(namespace, first.link_operation_id, createLinkOperationId(), 2);
  await attachOriginal(namespace, selection(id, localId, 3));
  const db = getQueueDb(namespace);
  const current = await getDraft(namespace, id);
  const history = await listDraftOriginals(namespace, id, true);
  const photoState = await db.local_photo_state.toArray();
  const originalBefore = (await getLocalOriginal(namespace, localId))!;
  const bytes = await originalBefore.blob.arrayBuffer();
  expect(history).toHaveLength(2);
  expect(await createDraft(namespace, id, initial)).toEqual({ draft: current, created: false });
  expect(await getDraft(namespace, id)).toEqual(current);
  expect(await listDraftOriginals(namespace, id, true)).toEqual(history);
  expect(await db.local_photo_state.toArray()).toEqual(photoState);
  const originalAfter = (await getLocalOriginal(namespace, localId))!;
  expect(originalAfter.original).toEqual(originalBefore.original);
  expect(await originalAfter.blob.arrayBuffer()).toEqual(bytes);
  expect(await db.original_blobs.count()).toBe(1);
});

it("fails closed on a pre-fix draft without a creation receipt, without backfilling current values", async () => {
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  await updateDraft(namespace, id, 0, { ...empty, form_values: { notes: "edited" } });
  await getQueueDb(namespace).observation_drafts.update(namespacedRecordId(namespace, id), {
    creation_input: undefined,
  });
  const current = await getDraft(namespace, id);
  await expect(createDraft(namespace, id, empty)).rejects.toMatchObject({ code: "INTEGRITY" });
  expect(await getDraft(namespace, id)).toEqual(current);
});

it("rejects same draft ID with changed content, malformed inputs and injected server/ownership fields", async () => {
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  await expect(
    createDraft(namespace, id, { ...empty, form_values: { notes: "changed" } }),
  ).rejects.toMatchObject({ reason: "OPERATION_REUSE" });
  for (const value of [
    { ...empty, participant_id: crypto.randomUUID() },
    { ...empty, form_values: { server_synced: true } },
    { ...empty, survey_id: "invalid" },
  ]) {
    await expect(
      createDraft(namespace, createDraftId(), value as DraftContent),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  await expect(updateDraft(namespace, id, -1, empty)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  expect(await getDraft(namespace, createDraftId())).toBeNull();
  const suppliedNamespace = { ...namespace, unrelated_secret: "synthetic" };
  const clean = await createDraft(suppliedNamespace, createDraftId(), empty);
  expect(clean.draft).not.toHaveProperty("unrelated_secret");
});

it("recovers committed originals after failed linking or metadata quota errors", async () => {
  const localId = await original();
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  await expect(attachOriginal(namespace, selection(id, localId, 99))).rejects.toMatchObject({
    reason: "REVISION",
  });
  const table = IDBObjectStore.prototype;
  const put = table.put;
  vi.spyOn(table, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    if (this.name === "local_photo_state")
      throw new DOMException("synthetic", "QuotaExceededError");
    return put.apply(this, args);
  });
  await expect(setPhotoIntent(namespace, localId, "photo_only", 0)).rejects.toMatchObject({
    code: "CAPACITY",
  });
  vi.restoreAllMocks();
  closeQueueDatabasesForTests();
  expect((await listUnlinkedOriginals(namespace)).map((row) => row.local_id)).toEqual([localId]);
  expect(await getPhotoState(namespace, localId)).toEqual({
    export_attempts: [],
    intent: "unreviewed",
    revision: 0,
    selection: "unlinked",
  });
  expect(await getQueueDb(namespace).local_photo_state.count()).toBe(0);
  expect(await (await getLocalOriginal(namespace, localId))!.blob.text()).toBe(
    "synthetic photo bytes",
  );
});

it("serializes two connections selecting one original for different drafts; the loser changes no rows", async () => {
  const localId = await original();
  const a = createDraftId(),
    b = createDraftId();
  await createDraft(namespace, a, empty);
  await createDraft(namespace, b, empty);
  const outcomes = await Promise.allSettled([
    attachOriginal(namespace, selection(a, localId)),
    attachOriginal(namespace, selection(b, localId)),
  ]);
  expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.find((r) => r.status === "rejected")).toMatchObject({
    reason: { code: "CONFLICT", reason: "ORIGINAL_LINKED" },
  });
  expect(await getQueueDb(namespace).draft_original_links.count()).toBe(1);
  expect((await listDrafts(namespace)).map((row) => row.revision).sort()).toEqual([0, 1]);
  expect(await listUnlinkedOriginals(namespace)).toEqual([]);
});

it("retries identical selection IDs once and rejects operation reuse and duplicate order", async () => {
  const localId = await original(),
    other = await original();
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  const input = selection(id, localId);
  const outcomes = await Promise.all([
    attachOriginal(namespace, input),
    attachOriginal(namespace, input),
  ]);
  expect(outcomes.filter((r) => r.created)).toHaveLength(1);
  await expect(attachOriginal(namespace, { ...input, display_order: 1 })).rejects.toMatchObject({
    reason: "OPERATION_REUSE",
  });
  await expect(attachOriginal(namespace, selection(id, other, 1))).rejects.toMatchObject({
    reason: "ORDER",
  });
  const second = await attachOriginal(namespace, selection(id, other, 1, 2));
  expect((await listDraftOriginals(namespace, id)).map((row) => row.display_order)).toEqual([0, 2]);
  expect(second.created).toBe(true);
});

it("rolls back link plus revision if the draft write fails, retaining the unlinked original", async () => {
  const localId = await original(),
    id = createDraftId();
  await createDraft(namespace, id, empty);
  const table = IDBObjectStore.prototype,
    put = table.put;
  vi.spyOn(table, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    if (this.name === "observation_drafts")
      throw new DOMException("synthetic", "QuotaExceededError");
    return put.apply(this, args);
  });
  const input = selection(id, localId);
  await expect(attachOriginal(namespace, input)).rejects.toMatchObject({ code: "CAPACITY" });
  vi.restoreAllMocks();
  expect(await listDraftOriginals(namespace, id)).toEqual([]);
  expect((await getDraft(namespace, id))!.revision).toBe(0);
  expect(await listUnlinkedOriginals(namespace)).toHaveLength(1);
  expect((await attachOriginal(namespace, input)).created).toBe(true);
});

it("preserves detach/reselection history, retries safely and never resurrects an old attach", async () => {
  const localId = await original(),
    a = createDraftId(),
    b = createDraftId();
  await createDraft(namespace, a, empty);
  await createDraft(namespace, b, empty);
  const input = selection(a, localId),
    detachId = createLinkOperationId();
  await attachOriginal(namespace, input);
  await expect(
    detachOriginal(namespace, input.link_operation_id, detachId, 0),
  ).rejects.toMatchObject({ reason: "REVISION" });
  expect((await detachOriginal(namespace, input.link_operation_id, detachId, 1)).changed).toBe(
    true,
  );
  expect((await detachOriginal(namespace, input.link_operation_id, detachId, 1)).changed).toBe(
    false,
  );
  expect(await listDraftOriginals(namespace, a)).toEqual([]);
  expect(await listDraftOriginals(namespace, a, true)).toHaveLength(1);
  await attachOriginal(namespace, selection(b, localId));
  const late = await attachOriginal(namespace, input);
  expect(late.created).toBe(false);
  expect(late.link.detached_at).not.toBeNull();
  expect(await listDraftOriginals(namespace, a)).toEqual([]);
  expect(await listDraftOriginals(namespace, b)).toHaveLength(1);
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
  expect(await getQueueDb(namespace).draft_original_links.count()).toBe(2);
});

it("prevents reuse of one detach operation across two original selections", async () => {
  const localId = await original(),
    other = await original(),
    id = createDraftId();
  await createDraft(namespace, id, empty);
  const a = selection(id, localId),
    b = selection(id, other, 1, 1);
  await attachOriginal(namespace, a);
  await attachOriginal(namespace, b);
  const detachId = createLinkOperationId();
  await detachOriginal(namespace, a.link_operation_id, detachId, 2);
  await expect(detachOriginal(namespace, b.link_operation_id, detachId, 3)).rejects.toMatchObject({
    reason: "OPERATION_REUSE",
  });
  expect(await listDraftOriginals(namespace, id)).toHaveLength(1);
});

it("derives selection from links, preserving separate photo-only intent and rejecting changes while linked", async () => {
  const localId = await original(),
    id = createDraftId();
  await createDraft(namespace, id, empty);
  expect(await getPhotoState(namespace, localId)).toEqual({
    export_attempts: [],
    intent: "unreviewed",
    revision: 0,
    selection: "unlinked",
  });
  await setPhotoIntent(namespace, localId, "photo_only", 0);
  await expect(setPhotoIntent(namespace, localId, "unreviewed", 0)).rejects.toMatchObject({
    reason: "REVISION",
  });
  const input = selection(id, localId);
  await attachOriginal(namespace, input);
  expect(await getPhotoState(namespace, localId)).toEqual({
    export_attempts: [],
    intent: "photo_only",
    revision: 1,
    selection: "selected_for_draft",
  });
  await expect(setPhotoIntent(namespace, localId, "unreviewed", 1)).rejects.toMatchObject({
    reason: "PHOTO_LINKED",
  });
  await detachOriginal(namespace, input.link_operation_id, createLinkOperationId(), 1);
  expect(await getPhotoState(namespace, localId)).toEqual({
    export_attempts: [],
    intent: "photo_only",
    revision: 1,
    selection: "unlinked",
  });
});

it.each([
  { binding_id: "00000000-0000-4000-8000-000000000104" },
  { binding_epoch: 2 },
  { auth_kind: "anonymous" as const },
])("rejects all stale APIs and active same-tuple access to old data after %j", async (patch) => {
  const localId = await original(),
    id = createDraftId();
  await createDraft(namespace, id, empty);
  await setPhotoIntent(namespace, localId, "photo_only", 0);
  const input = selection(id, localId);
  await attachOriginal(namespace, input);
  const next = { ...namespace, ...patch };
  installationRuntime.activate(next);
  await Promise.all(
    [
      listDrafts(namespace),
      getDraft(namespace, id),
      listUnlinkedOriginals(namespace),
      getPhotoState(namespace, localId),
      listDraftOriginals(namespace, id),
      updateDraft(namespace, id, 1, empty),
      attachOriginal(namespace, input),
      detachOriginal(namespace, input.link_operation_id, createLinkOperationId(), 1),
      setPhotoIntent(namespace, localId, "unreviewed", 1),
    ].map((action) => expect(action).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" })),
  );
  await Promise.all(
    [
      listDrafts(next),
      getDraft(next, id),
      listUnlinkedOriginals(next),
      getPhotoState(next, localId),
      listDraftOriginals(next, id),
      attachOriginal(next, input),
    ].map((action) => expect(action).rejects.toMatchObject({ code: "INTEGRITY" })),
  );
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
});

it("returns no foreign counts/names/links after a namespace switch, and keeps originals untouched", async () => {
  const localId = await original(),
    id = createDraftId();
  await createDraft(namespace, id, empty);
  const other = {
    ...namespace,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  };
  installationRuntime.activate(other);
  expect(await listDrafts(other)).toEqual([]);
  expect(await getDraft(other, id)).toBeNull();
  expect(await listDraftOriginals(other, id)).toEqual([]);
  expect(await listUnlinkedOriginals(other)).toEqual([]);
  await expect(getPhotoState(other, localId)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await createDraft(other, id, empty);
  await expect(attachOriginal(other, selection(id, localId))).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
});

it("fails closed on photo/link full-binding mismatches and missing binary, preserving data", async () => {
  const localId = await original(),
    id = createDraftId();
  await createDraft(namespace, id, empty);
  await setPhotoIntent(namespace, localId, "photo_only", 0);
  const db = getQueueDb(namespace),
    key = namespacedRecordId(namespace, localId);
  await db.local_photo_state.update(key, { auth_kind: "anonymous" });
  await expect(getPhotoState(namespace, localId)).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(listUnlinkedOriginals(namespace)).rejects.toMatchObject({ code: "INTEGRITY" });
  await db.local_photo_state.update(key, { auth_kind: namespace.auth_kind });
  const input = selection(id, localId);
  await attachOriginal(namespace, input);
  await db.draft_original_links.update(namespacedRecordId(namespace, input.link_operation_id), {
    binding_epoch: 2,
  });
  await expect(listDraftOriginals(namespace, id)).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(listUnlinkedOriginals(namespace)).rejects.toMatchObject({ code: "INTEGRITY" });
  await db.original_blobs.delete(key);
  await expect(getPhotoState(namespace, localId)).rejects.toMatchObject({ code: "INTEGRITY" });
});

it("aborts pending transactions on generation invalidation and fails closed during revalidation", async () => {
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  const table = IDBObjectStore.prototype,
    put = table.put;
  vi.spyOn(table, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    if (this.name === "observation_drafts") installationRuntime.invalidate(namespace);
    return put.apply(this, args);
  });
  await expect(
    updateDraft(namespace, id, 0, { ...empty, form_values: { notes: "must roll back" } }),
  ).rejects.toMatchObject({ code: "SAVE_FAILED" });
  vi.restoreAllMocks();
  activateTestNamespace(namespace);
  expect((await getDraft(namespace, id))!.revision).toBe(0);
  const ticket = installationRuntime.beginRevalidation();
  await expect(listDrafts(namespace)).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  await installationRuntime.revalidate(ticket, namespace.installation_id, async () => namespace);
  expect(await listDrafts(namespace)).toHaveLength(1);
});

it("waits for the shared installation lock and rejects an operation whose generation changed while waiting", async () => {
  const id = createDraftId();
  await createDraft(namespace, id, empty);
  let enter!: () => void;
  const waiting = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  installationRuntime.setPrimitivesForTests({
    createChannel: () => ({ postMessage: () => {}, close: () => {}, onmessage: null }),
    requestLock: async (_name, mode, callback) => {
      expect(mode).toBe("shared");
      enter();
      await gate;
      return callback();
    },
  });
  const pending = listDrafts(namespace);
  await waiting;
  installationRuntime.invalidate(namespace);
  release();
  await expect(pending).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
});

it("rejects current-binding metadata reads and edits while an identity switch is frozen", async () => {
  const id = createDraftId(),
    localId = await original();
  await createDraft(namespace, id, empty);
  await installationRuntime.withIdentitySwitchLock(
    namespace,
    async () => {
      await Promise.all(
        [
          listDrafts(namespace),
          listUnlinkedOriginals(namespace),
          getPhotoState(namespace, localId),
          updateDraft(namespace, id, 0, { ...empty, form_values: { notes: "blocked" } }),
        ].map((action) => expect(action).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" })),
      );
    },
    async () => namespace,
  );
  installationRuntime.unfreeze(namespace);
  expect((await getDraft(namespace, id))!.revision).toBe(0);
});
