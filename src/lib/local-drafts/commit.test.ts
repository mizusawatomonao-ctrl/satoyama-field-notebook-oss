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
  type ObservationPayload,
} from "@/lib/queue/db";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { syncObservation, prepareMediaUpload } from "@/lib/field/sync-actions";
import {
  enqueueObservation,
  enqueueObservationMedia,
  pruneSynced,
  recoverInterrupted,
  retryItem,
  retryAllFailed,
  runSync,
} from "@/lib/queue/sync";
import { isDue } from "@/lib/queue/state";
import {
  attachOriginal,
  createDraft,
  createDraftId,
  createLinkOperationId,
  detachOriginal,
  getDraft,
  setPhotoIntent,
  updateDraft,
} from "./store";
import { commitDraftToQueue, prepareDraftCommit, recoverLocalDrafts } from "./commit";
import type { DraftCommitInput } from "./types";

vi.mock("@/lib/field/sync-actions", () => ({
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
}));
vi.mock("@/lib/media/upload", () => ({ uploadOriginal: vi.fn(), uploadDerivative: vi.fn() }));
let namespace: ActiveNamespace;
const token = () => installationRuntime.capture(namespace);
const db = () => getQueueDb(namespace);
const photo = async () => {
  const handle = receiveCameraFile(
    namespace,
    new File(["synthetic bytes"], "synthetic.jpg", { type: "image/jpeg", lastModified: 1 }),
  );
  await saveCameraFile(handle);
  return handle.receipt.local_id;
};
function payload(surveyId: string): ObservationPayload {
  return {
    survey_id: surveyId,
    location_id: null,
    observed_at: "2026-10-13T10:00",
    observed_at_source: "device_clock",
    current_vernacular_name: null,
    current_scientific_name: null,
    taxonomic_group: null,
    presence: "uncertain",
    count_value: null,
    count_basis: "not_counted",
    abundance_text: null,
    identification_status: "unidentified",
    location_visibility: "hidden",
    notes: "synthetic",
  };
}
async function confirmation(photos = 1) {
  const draftId = createDraftId(),
    surveyId = crypto.randomUUID();
  await createDraft(namespace, draftId, {
    survey_id: surveyId,
    session_id: null,
    form_values: { notes: "synthetic raw", current_scientific_name: "", observed_at: "" },
  });
  const originals = [],
    links = [];
  for (let i = 0; i < photos; i++) {
    const originalId = await photo(),
      linkId = createLinkOperationId();
    await attachOriginal(namespace, {
      draft_id: draftId,
      link_operation_id: linkId,
      local_original_id: originalId,
      display_order: i,
      expected_revision: i,
      provenance: "user_selection",
    });
    originals.push(originalId);
    links.push(linkId);
  }
  const input: DraftCommitInput = {
    draft_id: draftId,
    expected_revision: photos,
    link_operation_ids: links,
    payload: payload(surveyId),
  };
  return { input, originals, links };
}
beforeEach(() => {
  namespace = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(namespace);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await db().delete();
  closeQueueDatabasesForTests();
});

it("recovers incomplete edits, photo-only intent, detached history and save-before-link originals after reopening", async () => {
  const c = await confirmation();
  await updateDraft(namespace, c.input.draft_id, 1, {
    survey_id: c.input.payload.survey_id,
    session_id: null,
    form_values: { notes: "incomplete", observed_at: "", current_scientific_name: null },
  });
  await detachOriginal(namespace, c.links[0], createLinkOperationId(), 2);
  await setPhotoIntent(namespace, c.originals[0], "photo_only", 0);
  const unlinked = await photo(); // Simulates stopping after Vault commit before any link.
  const before = await recoverLocalDrafts(namespace);
  closeQueueDatabasesForTests();
  installationRuntime.invalidate(namespace);
  activateTestNamespace(namespace);
  expect(await recoverLocalDrafts(namespace)).toEqual(before);
  expect(before.drafts[0].draft).toMatchObject({
    state: "editing",
    revision: 3,
    form_values: { notes: "incomplete", observed_at: "", current_scientific_name: null },
  });
  expect(before.drafts[0].links[0].detached_at).not.toBeNull();
  expect(before.unlinked.map((p) => [p.original.local_id, p.intent])).toEqual(
    expect.arrayContaining([
      [c.originals[0], "photo_only"],
      [unlinked, "unreviewed"],
    ]),
  );
  expect(await db().queue_items.count()).toBe(0);
});

it("persists distinct stable IDs before Queue insertion; commits once and returns the same receipt after lost response/restart", async () => {
  const c = await confirmation(2);
  const originalBefore = await Promise.all(
    c.originals.map((id) => getLocalOriginal(namespace, id)),
  );
  const prepared = await prepareDraftCommit(namespace, token(), c.input);
  const ids = [
    c.input.draft_id,
    ...c.originals,
    prepared.observation_client_sync_id,
    ...prepared.media.map((m) => m.media_client_sync_id),
  ];
  expect(new Set(ids).size).toBe(ids.length);
  expect(await db().queue_items.count()).toBe(0);
  expect((await getDraft(namespace, c.input.draft_id))!.state).toBe("committing");
  closeQueueDatabasesForTests();
  expect(await prepareDraftCommit(namespace, token(), c.input)).toEqual(prepared);
  const committed = await commitDraftToQueue(namespace, token(), c.input);
  closeQueueDatabasesForTests(); // Response lost: only durable records survive.
  expect(await commitDraftToQueue(namespace, token(), c.input)).toEqual(committed);
  const recovered = await recoverLocalDrafts(namespace);
  expect(recovered.drafts[0].commit).toMatchObject({
    phase: "committed",
    observation_client_sync_id: prepared.observation_client_sync_id,
  });
  expect(recovered.drafts[0].draft).toMatchObject({ state: "queued", revision: 2 });
  expect(await db().queue_items.count()).toBe(3);
  expect(await db().media_blobs.count()).toBe(0);
  expect(await db().original_blobs.count()).toBe(2);
  for (const [i, id] of c.originals.entries()) {
    const original = (await getLocalOriginal(namespace, id))!;
    expect(original.original).toEqual(originalBefore[i]!.original);
    expect(await original.blob.arrayBuffer()).toEqual(await originalBefore[i]!.blob.arrayBuffer());
  }
  expect(committed).toMatchObject({ state: "queued", dispatch: "held" });
});

it("serializes double confirmation through separate connections without issuing new operation IDs", async () => {
  const c = await confirmation();
  const prepared = await Promise.all([
    prepareDraftCommit(namespace, token(), c.input),
    prepareDraftCommit(namespace, token(), c.input),
  ]);
  expect(prepared[0]).toEqual(prepared[1]);
  const committed = await Promise.all([
    commitDraftToQueue(namespace, token(), c.input),
    commitDraftToQueue(namespace, token(), c.input),
  ]);
  expect(committed[0]).toEqual(committed[1]);
  expect(await db().draft_commits.count()).toBe(1);
  expect(await db().queue_items.count()).toBe(2);
});

it.each(["prepared", "committed"])(
  "rejects changed payload/revision/association retries explicitly after %s",
  async (phase) => {
    const c = await confirmation(2);
    await prepareDraftCommit(namespace, token(), c.input);
    if (phase === "committed") await commitDraftToQueue(namespace, token(), c.input);
    const before = await recoverLocalDrafts(namespace);
    for (const changed of [
      { ...c.input, payload: { ...c.input.payload, notes: "changed" } },
      { ...c.input, expected_revision: 3 },
      { ...c.input, link_operation_ids: [...c.links].reverse() },
      { ...c.input, link_operation_ids: [] },
    ]) {
      await expect(prepareDraftCommit(namespace, token(), changed)).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "OPERATION_REUSE",
      });
      await expect(commitDraftToQueue(namespace, token(), changed)).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "OPERATION_REUSE",
      });
    }
    expect(await recoverLocalDrafts(namespace)).toEqual(before);
  },
);

it("freezes edits and associations at preparation, while harmless historical retries preserve the selected original", async () => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  await expect(
    updateDraft(namespace, c.input.draft_id, 1, {
      survey_id: c.input.payload.survey_id,
      session_id: null,
      form_values: {},
    }),
  ).rejects.toMatchObject({ reason: "STATE" });
  await expect(
    detachOriginal(namespace, c.links[0], createLinkOperationId(), 1),
  ).rejects.toMatchObject({ reason: "STATE" });
  const other = await photo();
  await expect(
    attachOriginal(namespace, {
      draft_id: c.input.draft_id,
      local_original_id: other,
      link_operation_id: createLinkOperationId(),
      display_order: 1,
      provenance: "user_selection",
      expected_revision: 1,
    }),
  ).rejects.toMatchObject({ reason: "STATE" });
  expect((await recoverLocalDrafts(namespace)).unlinked[0].original.local_id).toBe(other);
  await commitDraftToQueue(namespace, token(), c.input);
});

it.each(["queue-first", "queue-second", "journal", "draft", "quota"])(
  "rolls back every partial Queue write on %s failure, retaining durable IDs and Vault bytes",
  async (stage) => {
    const c = await confirmation();
    const prepared = await prepareDraftCommit(namespace, token(), c.input);
    const original = (await getLocalOriginal(namespace, c.originals[0]))!;
    const add = IDBObjectStore.prototype.add,
      put = IDBObjectStore.prototype.put;
    let inserted = 0;
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<typeof add>
    ) {
      if (this.name === "queue_items") {
        inserted++;
        if (
          stage === "queue-first" ||
          stage === "quota" ||
          (stage === "queue-second" && inserted === 2)
        )
          throw new DOMException(
            "synthetic",
            stage === "quota" ? "QuotaExceededError" : "UnknownError",
          );
      }
      return add.apply(this, args);
    });
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<typeof put>
    ) {
      if (
        (stage === "journal" && this.name === "draft_commits") ||
        (stage === "draft" && this.name === "observation_drafts")
      )
        throw new DOMException("synthetic", "UnknownError");
      return put.apply(this, args);
    });
    await expect(commitDraftToQueue(namespace, token(), c.input)).rejects.toMatchObject({
      code: stage === "quota" ? "CAPACITY" : "SAVE_FAILED",
    });
    vi.restoreAllMocks();
    closeQueueDatabasesForTests();
    expect(await db().queue_items.count()).toBe(0);
    expect((await recoverLocalDrafts(namespace)).drafts[0].commit).toEqual(prepared);
    const after = (await getLocalOriginal(namespace, c.originals[0]))!;
    expect(after.original).toEqual(original.original);
    expect(await after.blob.text()).toBe("synthetic bytes");
    expect((await commitDraftToQueue(namespace, token(), c.input)).observation_client_sync_id).toBe(
      prepared.observation_client_sync_id,
    );
  },
);

it("preparation failure rolls back the ID journal and draft freeze together", async () => {
  const c = await confirmation();
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    if (this.name === "observation_drafts") throw new DOMException("synthetic", "UnknownError");
    return put.apply(this, args);
  });
  await expect(prepareDraftCommit(namespace, token(), c.input)).rejects.toMatchObject({
    code: "SAVE_FAILED",
  });
  vi.restoreAllMocks();
  expect(await db().draft_commits.count()).toBe(0);
  expect((await getDraft(namespace, c.input.draft_id))!.state).toBe("editing");
  expect(await db().original_blobs.count()).toBe(1);
});

it.each([
  { binding_id: "00000000-0000-4000-8000-000000000104" },
  { binding_epoch: 2 },
  { auth_kind: "anonymous" as const },
])("fails closed on full-binding change %j, with no adoption or old metadata", async (patch) => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  const stale = token(),
    next = { ...namespace, ...patch };
  installationRuntime.activate(next);
  await expect(commitDraftToQueue(namespace, stale, c.input)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  await expect(recoverLocalDrafts(namespace)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  await expect(recoverLocalDrafts(next)).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(
    commitDraftToQueue(next, installationRuntime.capture(next), c.input),
  ).rejects.toMatchObject({ code: "INTEGRITY" });
  expect(await db().queue_items.count()).toBe(0);
  expect(await db().original_blobs.count()).toBe(1);
});

it("exposes no draft/photo counts or names to a different account in the same installation", async () => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  await commitDraftToQueue(namespace, token(), c.input);
  const next = {
    ...namespace,
    participant_id: crypto.randomUUID(),
    auth_context_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
    binding_epoch: 2,
  };
  installationRuntime.activate(next);
  expect(await recoverLocalDrafts(next)).toEqual({ drafts: [], unlinked: [] });
  await expect(
    commitDraftToQueue(next, installationRuntime.capture(next), c.input),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(await db().queue_items.count()).toBe(2);
});

it("rejects a stale generation even when the same full binding is activated again", async () => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  const stale = token();
  installationRuntime.invalidate(namespace);
  activateTestNamespace(namespace);
  await expect(commitDraftToQueue(namespace, stale, c.input)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  await commitDraftToQueue(namespace, token(), c.input);
});

it("aborts a pending local commit on invalidation, leaving no Queue rows", async () => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof add>
  ) {
    if (this.name === "queue_items") installationRuntime.invalidate(namespace);
    return add.apply(this, args);
  });
  await expect(commitDraftToQueue(namespace, token(), c.input)).rejects.toMatchObject({
    code: "SAVE_FAILED",
  });
  vi.restoreAllMocks();
  activateTestNamespace(namespace);
  expect(await db().queue_items.count()).toBe(0);
  expect((await recoverLocalDrafts(namespace)).drafts[0].commit!.phase).toBe("prepared");
});

it("rejects uncertain/frozen runtime and a generation changed while awaiting the shared lock", async () => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  const before = token();
  const ticket = installationRuntime.beginRevalidation();
  await expect(commitDraftToQueue(namespace, before, c.input)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  await installationRuntime.revalidate(ticket, namespace.installation_id, async () => namespace);
  // Normal unchanged-binding refresh preserves the original confirmation token.
  await prepareDraftCommit(namespace, before, c.input);
  await installationRuntime.withIdentitySwitchLock(
    namespace,
    async () => {
      await expect(commitDraftToQueue(namespace, token(), c.input)).rejects.toMatchObject({
        code: "NAMESPACE_UNAVAILABLE",
      });
    },
    async () => namespace,
  );
  installationRuntime.unfreeze(namespace);
  activateTestNamespace(namespace);
  let enter!: () => void, release!: () => void;
  const waiting = new Promise<void>((r) => {
      enter = r;
    }),
    gate = new Promise<void>((r) => {
      release = r;
    });
  installationRuntime.setPrimitivesForTests({
    createChannel: () => ({ postMessage: () => {}, close: () => {}, onmessage: null }),
    requestLock: async (_, mode, cb) => {
      expect(mode).toBe("shared");
      enter();
      await gate;
      return cb();
    },
  });
  const result = commitDraftToQueue(namespace, token(), c.input);
  await waiting;
  installationRuntime.invalidate(namespace);
  release();
  await expect(result).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(await db().queue_items.count()).toBe(0);
});

it.each(["original", "blob", "link", "draft", "journal", "queue", "binding", "payload"])(
  "fails closed on missing/inconsistent %s without recreating a partial commit",
  async (broken) => {
    const c = await confirmation();
    await prepareDraftCommit(namespace, token(), c.input);
    await commitDraftToQueue(namespace, token(), c.input);
    const originalKey = namespacedRecordId(namespace, c.originals[0]),
      draftKey = namespacedRecordId(namespace, c.input.draft_id);
    if (broken === "original") await db().local_originals.delete(originalKey);
    if (broken === "blob") await db().original_blobs.delete(originalKey);
    if (broken === "link")
      await db().draft_original_links.delete(namespacedRecordId(namespace, c.links[0]));
    if (broken === "draft") await db().observation_drafts.delete(draftKey);
    if (broken === "journal") await db().draft_commits.delete(draftKey);
    if (broken === "queue")
      await db().queue_items.delete((await db().draft_commits.get(draftKey))!.operation_keys[0]);
    if (broken === "binding")
      await db().draft_original_links.update(namespacedRecordId(namespace, c.links[0]), {
        auth_kind: "anonymous",
      });
    if (broken === "payload")
      await db().queue_items.update((await db().draft_commits.get(draftKey))!.operation_keys[0], {
        payload: { ...c.input.payload, notes: "tampered" },
      });
    const queueBefore = await db().queue_items.toArray();
    await expect(recoverLocalDrafts(namespace)).rejects.toMatchObject({ code: "INTEGRITY" });
    await expect(commitDraftToQueue(namespace, token(), c.input)).rejects.toMatchObject({
      code: broken === "draft" ? "INVALID_INPUT" : "INTEGRITY",
    });
    expect(await db().queue_items.toArray()).toEqual(queueBefore);
  },
);

it("commits note-only drafts locally without creating photo operations or auto-sync", async () => {
  const c = await confirmation(0);
  await prepareDraftCommit(namespace, token(), c.input);
  expect((await commitDraftToQueue(namespace, token(), c.input)).media_client_sync_ids).toEqual([]);
  await runSync(namespace);
  expect(syncObservation).not.toHaveBeenCalled();
  expect(await db().media_blobs.count()).toBe(0);
  expect(await db().original_blobs.count()).toBe(0);
});

it("keeps C rows non-dispatchable across retries/recovery/prune while existing Queue, append Media and Blob data remain compatible", async () => {
  const c = await confirmation();
  await prepareDraftCommit(namespace, token(), c.input);
  const committed = await commitDraftToQueue(namespace, token(), c.input);
  const held = await db().queue_items.toArray();
  for (const row of held) {
    expect(isDue(row, Date.now() + 100000)).toBe(false);
    await retryItem(namespace, row.local_id);
  }
  await recoverInterrupted(namespace);
  await retryAllFailed(namespace);
  await pruneSynced(namespace, 0);
  await runSync(namespace);
  expect(syncObservation).not.toHaveBeenCalled();
  expect(prepareMediaUpload).not.toHaveBeenCalled();
  expect(await commitDraftToQueue(namespace, token(), c.input)).toEqual(committed);
  const blob = new Blob(["synthetic legacy"], { type: "image/jpeg" });
  const legacy = await enqueueObservation(
    namespace,
    c.input.payload,
    [{ blob, mime: blob.type, size: blob.size, name: "synthetic legacy.jpg", lastModified: null }],
    1000,
    2,
  );
  const append = await enqueueObservationMedia(
    namespace,
    { observationId: crypto.randomUUID(), surveyId: c.input.payload.survey_id, maxDisplayOrder: 0 },
    [{ blob, mime: blob.type, size: blob.size, name: null, lastModified: null }],
    1000,
    2,
  );
  expect(await db().queue_items.count()).toBe(5);
  expect(await db().media_blobs.count()).toBe(2);
  expect(await db().original_blobs.count()).toBe(1);
  expect(
    await (await db().media_blobs.get(
      namespacedRecordId(namespace, legacy.mediaLocalIds[0]),
    ))!.blob.text(),
  ).toBe("synthetic legacy");
  expect((await db().queue_items.get(namespacedRecordId(namespace, append[0])))!.disposition).toBe(
    "active",
  );
  expect(held.every((row) => row.disposition === "draft_held")).toBe(true);
});

it("reconciles a durable commit whose caller lost authority immediately after the IDB complete event", async () => {
  const c = await confirmation();
  const prepared = await prepareDraftCommit(namespace, token(), c.input);
  const native = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    ...args: Parameters<typeof native>
  ) {
    const tx = native.apply(this, args);
    if (
      tx.mode === "readwrite" &&
      tx.objectStoreNames.contains("draft_commits") &&
      tx.objectStoreNames.contains("queue_items")
    )
      tx.addEventListener("complete", () => installationRuntime.invalidate(namespace));
    return tx;
  });
  await expect(commitDraftToQueue(namespace, token(), c.input)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  vi.restoreAllMocks();
  activateTestNamespace(namespace);
  const recovered = await recoverLocalDrafts(namespace);
  expect(recovered.drafts[0].draft.state).toBe("queued");
  expect(recovered.drafts[0].commit!.phase).toBe("committed");
  expect((await commitDraftToQueue(namespace, token(), c.input)).observation_client_sync_id).toBe(
    prepared.observation_client_sync_id,
  );
  expect(await db().queue_items.count()).toBe(2);
});

it.each(["missing-index", "orphan-blob", "orphan-photo", "form-mutation"])(
  "rejects inconsistent recovery metadata %s without writes",
  async (broken) => {
    const c = await confirmation();
    await prepareDraftCommit(namespace, token(), c.input);
    const key = namespacedRecordId(namespace, c.input.draft_id);
    if (broken === "missing-index")
      await db().observation_drafts.update(key, { created_at: undefined });
    if (broken === "form-mutation")
      await db().observation_drafts.update(key, { form_values: { notes: "silent change" } });
    if (broken === "orphan-blob") {
      const unlinked = await photo();
      await db().local_originals.delete(namespacedRecordId(namespace, unlinked));
    }
    if (broken === "orphan-photo")
      await db().local_photo_state.add({
        ...namespace,
        id: namespacedRecordId(namespace, crypto.randomUUID()),
        local_original_id: c.originals[0],
        intent: "photo_only",
        revision: 0,
        updated_at: 1,
      });
    await expect(recoverLocalDrafts(namespace)).rejects.toMatchObject({ code: "INTEGRITY" });
    expect(await db().queue_items.count()).toBe(0);
  },
);

it("rejects unprepared commits, invalid payloads, stale revision, Survey mismatch and ambiguous selections without side effects", async () => {
  const c = await confirmation();
  await expect(commitDraftToQueue(namespace, token(), c.input)).rejects.toMatchObject({
    reason: "STATE",
  });
  await expect(
    prepareDraftCommit(namespace, token(), { ...c.input, expected_revision: 0 }),
  ).rejects.toMatchObject({ reason: "REVISION" });
  await expect(
    prepareDraftCommit(namespace, token(), { ...c.input, link_operation_ids: [] }),
  ).rejects.toMatchObject({ reason: "OPERATION_REUSE" });
  await expect(
    prepareDraftCommit(namespace, token(), {
      ...c.input,
      payload: { ...c.input.payload, survey_id: crypto.randomUUID() },
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  for (const p of [
    { ...c.input.payload, count_basis: "exact_count", count_value: null },
    { ...c.input.payload, presence: "absent", count_value: 1, count_basis: "exact_count" },
    { ...c.input.payload, server_synced: true },
  ]) {
    await expect(
      prepareDraftCommit(namespace, token(), { ...c.input, payload: p as ObservationPayload }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  expect(await db().draft_commits.count()).toBe(0);
  expect(await db().queue_items.count()).toBe(0);
});

it("canonicalizes caller property order for exact retries and never rewrites raw incomplete form values", async () => {
  const c = await confirmation();
  const draft = await getDraft(namespace, c.input.draft_id);
  const prepared = await prepareDraftCommit(namespace, token(), c.input);
  const reordered = {
    ...c.input,
    payload: Object.fromEntries(
      Object.entries(c.input.payload).reverse(),
    ) as unknown as ObservationPayload,
  };
  expect(await prepareDraftCommit(namespace, token(), reordered)).toEqual(prepared);
  expect(await commitDraftToQueue(namespace, token(), reordered)).toEqual(
    await commitDraftToQueue(namespace, token(), c.input),
  );
  expect((await getDraft(namespace, c.input.draft_id))!.form_values).toEqual(draft!.form_values);
  expect((await getDraft(namespace, c.input.draft_id))!.creation_input).toEqual(
    draft!.creation_input,
  );
});

it("rejects operation-ID collisions with the draft/original or another durable draft reservation", async () => {
  const c = await confirmation();
  vi.spyOn(crypto, "randomUUID").mockReturnValue(
    c.input.draft_id as ReturnType<typeof crypto.randomUUID>,
  );
  await expect(prepareDraftCommit(namespace, token(), c.input)).rejects.toMatchObject({
    code: "INTEGRITY",
  });
  vi.restoreAllMocks();
  const prepared = await prepareDraftCommit(namespace, token(), c.input);
  const other = await confirmation(0);
  vi.spyOn(crypto, "randomUUID").mockReturnValue(
    prepared.observation_client_sync_id as ReturnType<typeof crypto.randomUUID>,
  );
  await expect(prepareDraftCommit(namespace, token(), other.input)).rejects.toMatchObject({
    code: "SAVE_FAILED",
  });
  vi.restoreAllMocks();
  expect(await db().draft_commits.count()).toBe(1);
  expect((await getDraft(namespace, other.input.draft_id))!.state).toBe("editing");
  expect(await db().queue_items.count()).toBe(0);
});

it.each(["non-blob", "invalid-receipt", "missing-pair", "invalid-original-id"])(
  "rejects corrupt original evidence %s instead of reporting recoverable/queued",
  async (broken) => {
    const c = await confirmation();
    const key = namespacedRecordId(namespace, c.originals[0]);
    if (broken === "non-blob")
      await db().original_blobs.update(key, { blob: { size: 15, type: "image/jpeg" } as Blob });
    if (broken === "invalid-receipt")
      await db().local_originals.update(key, { received_at: undefined });
    if (broken === "missing-pair") {
      await db().local_originals.delete(key);
      await db().original_blobs.delete(key);
    }
    if (broken === "invalid-original-id") {
      const unlinked = await photo(),
        originalKey = namespacedRecordId(namespace, unlinked);
      const row = (await db().local_originals.get(originalKey))!,
        binary = (await db().original_blobs.get(originalKey))!;
      await db().local_originals.delete(originalKey);
      await db().original_blobs.delete(originalKey);
      const invalid = "not-a-uuid" as typeof unlinked,
        invalidKey = namespacedRecordId(namespace, invalid);
      await db().local_originals.add({ ...row, id: invalidKey, local_id: invalid });
      await db().original_blobs.add({ ...binary, id: invalidKey, local_id: invalid });
    }
    await expect(recoverLocalDrafts(namespace)).rejects.toMatchObject({ code: "INTEGRITY" });
    if (broken !== "invalid-original-id")
      await expect(prepareDraftCommit(namespace, token(), c.input)).rejects.toMatchObject({
        code: "INTEGRITY",
      });
    expect(await db().queue_items.count()).toBe(0);
  },
);
