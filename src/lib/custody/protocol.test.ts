import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InstallationRuntime, installationRuntime } from "@/lib/installation/runtime";
import { CoordinationHub, deferred } from "@/lib/installation/test-coordination";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import {
  closeQueueDatabasesForTests,
  getQueueDb,
  namespacedRecordId,
  type ActiveNamespace,
  type ObservationPayload,
  type QueueItem,
} from "@/lib/queue/db";
import { receiveCameraFile, saveCameraFile } from "@/lib/original-vault/camera-intake";
import {
  getLocalOriginal,
  saveLocalOriginal,
  verifyLocalOriginal,
} from "@/lib/original-vault/vault";
import {
  createDraft,
  attachOriginal,
  createDraftId,
  createLinkOperationId,
  setPhotoIntent,
  updateDraft,
  detachOriginal,
} from "@/lib/local-drafts/store";
import { prepareDraftCommit, commitDraftToQueue } from "@/lib/local-drafts/commit";
import { enqueueObservation, retryItem, pruneSynced, runSync } from "@/lib/queue/sync";
import { isDue, markSynced } from "@/lib/queue/state";
import {
  exportAndIsolateNamespace,
  discardNamespaceUnresolved,
} from "@/lib/installation/switch-state";
import { syncObservation } from "@/lib/field/sync-actions";
import {
  inventoryCustody,
  prepareCustodyExport,
  readCustodyExportFile,
  recordCustodyExportHandoff,
  confirmCustodyExport,
  prepareCustodyDiscard,
  confirmCustodyDiscardIntent,
  purgeCustodyDiscard,
  recoverCustodyOperations,
  cancelCustodyOperation,
  completeCustodySwitch,
  assertLegacyCustodySafe,
  EXPORT_PRIVACY_WARNING,
  DISCARD_LOSS_WARNING,
} from "./protocol";
import type { ExportFile } from "./types";
import { assertBindingWritable } from "./protection";

vi.mock("@/lib/field/sync-actions", () => ({
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
}));
vi.mock("@/lib/media/upload", () => ({ uploadOriginal: vi.fn(), uploadDerivative: vi.fn() }));

let owner: ActiveNamespace;
const token = () => installationRuntime.capture(owner);
const verify = async () => owner;
const db = () => getQueueDb(owner);
const key = (id: string) => namespacedRecordId(owner, id);
const inventory = () => inventoryCustody(owner, token(), verify);
const recovery = () => recoverCustodyOperations(owner, token(), verify);
const exportSet = (id: string) => prepareCustodyExport(owner, token(), verify, id);
const readFile = (id: string, file: string) =>
  readCustodyExportFile(owner, token(), verify, id, file);
const confirm = (id: string, files: string[]) =>
  confirmCustodyExport(owner, token(), verify, id, {
    action: "I_CHECKED_DESTINATION_FILES",
    received_file_ids: files,
  });
const intent = (id: string) =>
  confirmCustodyDiscardIntent(
    owner,
    token(),
    verify,
    id,
    "THESE_ORIGINALS_ARE_UNWANTED_AND_MAY_BE_THE_ONLY_COPY",
  );
const purge = (id: string) =>
  purgeCustodyDiscard(owner, token(), verify, id, "PERMANENTLY_DELETE_THESE_APP_COPIES");
const bytes = new Uint8Array([255, 216, 255, 225, 69, 120, 105, 102, 0, 71, 80, 83, 0, 255, 217]);
async function photo() {
  const handle = receiveCameraFile(
    owner,
    new File([bytes], "sensitive-original.jpg", { type: "image/jpeg", lastModified: 100 }),
  );
  await saveCameraFile(handle);
  return handle.receipt.local_id;
}
function payload(surveyId = crypto.randomUUID()): ObservationPayload {
  return {
    survey_id: surveyId,
    location_id: null,
    observed_at: "2026-10-14T10:00",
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
async function draft(phase: "editing" | "prepared" | "committed" = "editing") {
  const draftId = createDraftId(),
    originalId = await photo(),
    linkId = createLinkOperationId(),
    surveyId = crypto.randomUUID();
  await createDraft(owner, draftId, {
    survey_id: surveyId,
    session_id: null,
    form_values: { notes: "incomplete", observed_at: "" },
  });
  await attachOriginal(owner, {
    draft_id: draftId,
    local_original_id: originalId,
    link_operation_id: linkId,
    display_order: 0,
    expected_revision: 0,
    provenance: "user_selection",
  });
  const input = {
    draft_id: draftId,
    expected_revision: 1,
    link_operation_ids: [linkId],
    payload: payload(surveyId),
  };
  if (phase !== "editing") await prepareDraftCommit(owner, token(), input);
  if (phase === "committed") await commitDraftToQueue(owner, token(), input);
  return { draftId, originalId, linkId, input };
}
async function handoff(id: string, file: ExportFile) {
  const artifact = await readFile(id, file.file_id);
  await recordCustodyExportHandoff(
    owner,
    token(),
    verify,
    id,
    file.file_id,
    artifact.attempt_id,
    "requested",
  );
  return artifact;
}
async function handoffAll(id: string, files: ExportFile[]) {
  for (const file of files) await handoff(id, file);
}
beforeEach(() => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  installationRuntime.unfreeze(owner);
  await db().delete();
  closeQueueDatabasesForTests();
});

it("inventories editing/prepared/committed drafts, held operations, unlinked/photo-only originals and association history", async () => {
  const editing = await draft(),
    prepared = await draft("prepared"),
    committed = await draft("committed"),
    unlinked = await photo();
  await setPhotoIntent(owner, unlinked, "photo_only", 0);
  const state = await inventory();
  expect(state.unresolved_draft_ids).toEqual(
    expect.arrayContaining([key(editing.draftId), key(prepared.draftId), key(committed.draftId)]),
  );
  expect(state.unresolved_original_ids).toHaveLength(4);
  expect(state.unresolved_queue_ids).toHaveLength(2);
  expect(state.retention_only_original_ids).toEqual([]);
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  const manifest = JSON.parse(await (await readFile(id, "manifest")).blob.text());
  expect(manifest.drafts.map((d: { state: string }) => d.state).sort()).toEqual([
    "committing",
    "editing",
    "queued",
  ]);
  expect(manifest.photo_intents[0].intent).toBe("photo_only");
  expect(
    manifest.drafts.find((d: { draft_id: string }) => d.draft_id === committed.draftId).operation
      .media,
  ).toHaveLength(1);
  expect(files.filter((f) => f.kind === "original")).toHaveLength(4);
});

it("retention-only conclusively synced originals do not block switching and are protected from purge/prune", async () => {
  const c = await draft("committed");
  const record = (await db().draft_commits.toArray())[0],
    serverId = crypto.randomUUID();
  // Independently seed conclusive operation receipts, not a D dispatch/release API.
  for (const [i, row] of (await db().queue_items.bulkGet(record.operation_keys)).entries())
    await db().queue_items.put({
      ...row!,
      disposition: "active",
      state: "synced",
      server_id: i ? crypto.randomUUID() : serverId,
      observation_server_id: i ? serverId : null,
    });
  const state = await inventory();
  expect(state.total).toBe(0);
  expect(state.retention_only_original_ids).toEqual([key(c.originalId)]);
  await expect(
    prepareCustodyDiscard(owner, token(), verify, crypto.randomUUID(), [c.originalId]),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await pruneSynced(owner, 0);
  expect(await db().queue_items.count()).toBe(2);
  const retained = (await durableSnapshot()).filter(
    (table) => table.name !== "custody_switch_seals",
  );
  const finish = vi.fn(async () => undefined);
  await completeCustodySwitch(owner, token(), verify, finish);
  expect(finish).toHaveBeenCalledOnce();
  expect(await db().original_blobs.count()).toBe(1);
  expect(
    (await durableSnapshot()).filter((table) => table.name !== "custody_switch_seals"),
  ).toEqual(retained);
});

it.each([
  { binding_id: crypto.randomUUID() },
  { binding_epoch: 2 },
  { auth_kind: "anonymous" as const },
])("rejects changed full binding %j without returning old counts or journals", async (change) => {
  await photo();
  const id = crypto.randomUUID();
  await exportSet(id);
  const old = owner,
    stale = token();
  owner = { ...owner, ...change };
  installationRuntime.activate(owner);
  await expect(inventoryCustody(old, stale, async () => owner)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  await expect(inventory()).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(recovery()).rejects.toMatchObject({ code: "INTEGRITY" });
  const before = await durableSnapshot(),
    finish = vi.fn(async () => undefined);
  await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toMatchObject({
    code: "INTEGRITY",
  });
  expect(finish).not.toHaveBeenCalled();
  expect(await durableSnapshot()).toEqual(before);
  expect(await db().original_blobs.count()).toBe(1);
});

it("a different account sees no old original names, counts, draft or operation details", async () => {
  await draft("prepared");
  await exportSet(crypto.randomUUID());
  const old = owner;
  owner = {
    ...owner,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  };
  installationRuntime.activate(owner);
  expect(await inventory()).toMatchObject({
    total: 0,
    unresolved_original_ids: [],
    pending_operation_ids: [],
  });
  expect(await recovery()).toEqual([]);
  const id = crypto.randomUUID();
  const files = await exportSet(id);
  const text = await (await readFile(id, "manifest")).blob.text();
  expect(files).toHaveLength(1);
  expect(text).not.toContain(old.participant_id);
  expect(text).not.toContain("sensitive-original");
});

it("stale tokens, uncertain verification and wrong canonical binding fail before data or completion", async () => {
  await photo();
  const stale = token();
  installationRuntime.invalidate(owner);
  activateTestNamespace(owner);
  await expect(inventoryCustody(owner, stale, verify)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  await expect(
    inventoryCustody(owner, token(), async () => {
      throw new Error("private network text");
    }),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  activateTestNamespace(owner);
  await expect(
    inventoryCustody(owner, token(), async () => ({ ...owner, binding_epoch: 9 })),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(await db().custody_journals.count()).toBe(0);
});

it.each([
  "unknown-state",
  "unknown-disposition",
  "missing-queue",
  "missing-blob",
  "orphan-tus",
  "orphan-link",
  "bad-binding",
])("fails closed on incomplete inventory %s", async (fault) => {
  const c = await draft("committed");
  const queue = (await db().queue_items.toArray())[0];
  if (fault === "unknown-state")
    await db().queue_items.update(queue.id, { state: "unknown" as QueueItem["state"] });
  if (fault === "unknown-disposition")
    await db().queue_items.update(queue.id, { disposition: "unknown" as QueueItem["disposition"] });
  if (fault === "missing-queue") await db().queue_items.delete(queue.id);
  if (fault === "missing-blob") await db().original_blobs.delete(key(c.originalId));
  if (fault === "bad-binding")
    await db().observation_drafts.update(key(c.draftId), { binding_epoch: 7 });
  if (fault === "orphan-link") await db().observation_drafts.delete(key(c.draftId));
  if (fault === "orphan-tus")
    await db().tus_resume.add({
      ...owner,
      id: key("tus"),
      local_id: "missing",
      fingerprint: "private",
      upload: {
        size: null,
        metadata: {},
        creationTime: "",
        uploadUrl: "private-bearer",
        parallelUploadUrls: null,
      },
      created_at: 1,
      updated_at: 1,
    });
  await expect(inventory()).rejects.toMatchObject({ code: "INTEGRITY" });
  const finish = vi.fn(async () => undefined);
  await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toMatchObject({
    code: "INTEGRITY",
  });
  expect(finish).not.toHaveBeenCalled();
});

it("held work cannot dispatch or be marked synced, and legacy export/discard cannot ignore it", async () => {
  await draft("committed");
  const rows = await db().queue_items.toArray();
  await retryItem(owner, rows[0].local_id);
  await runSync(owner);
  expect(syncObservation).not.toHaveBeenCalled();
  expect(isDue(rows[0], Date.now())).toBe(false);
  expect(() => markSynced(rows[0], crypto.randomUUID(), Date.now())).toThrow(
    "queue_not_dispatchable",
  );
  await expect(exportAndIsolateNamespace(owner)).rejects.toThrow(
    "vault_custody_resolution_required",
  );
  await expect(discardNamespaceUnresolved(owner)).rejects.toThrow(
    "vault_custody_resolution_required",
  );
  const callback = async (
    context: Parameters<Parameters<typeof installationRuntime.withIdentitySwitchLock>[1]>[0],
  ) => assertLegacyCustodySafe(owner, context);
  await expect(
    installationRuntime.withIdentitySwitchLock(owner, callback, verify),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db().queue_items.toArray()).toEqual(rows);
});

it.each(["no-files", "manifest-only", "no-manifest", "unknown-handoff", "failed-handoff"])(
  "partial multi-file export %s never confirms or signs out",
  async (scenario) => {
    await photo();
    await photo();
    const id = crypto.randomUUID(),
      files = await exportSet(id);
    if (scenario === "manifest-only") await handoff(id, files[0]);
    if (scenario === "no-manifest") await handoffAll(id, files.slice(1));
    if (scenario === "unknown-handoff" || scenario === "failed-handoff") {
      for (const file of files) {
        const artifact = await readFile(id, file.file_id);
        if (scenario === "failed-handoff")
          await recordCustodyExportHandoff(
            owner,
            token(),
            verify,
            id,
            file.file_id,
            artifact.attempt_id,
            "failed",
          );
      }
    }
    await expect(
      confirm(
        id,
        files.map((f) => f.file_id),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const finish = vi.fn(async () => undefined);
    await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(finish).not.toHaveBeenCalled();
    expect((await recovery())[0].confirmation).toBeNull();
    expect(await db().original_blobs.count()).toBe(2);
  },
);

it("even all successful download/share callbacks remain unconfirmed; only explicit complete receipt isolates", async () => {
  const c = await draft("committed"),
    original = (await getLocalOriginal(owner, c.originalId))!;
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  await handoffAll(id, files);
  expect((await recovery())[0]).toMatchObject({ phase: "prepared", confirmation: null });
  await expect(
    confirm(
      id,
      files.slice(1).map((f) => f.file_id),
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    confirmCustodyExport(owner, token(), verify, id, {
      action: "SHARE_CALLBACK" as "I_CHECKED_DESTINATION_FILES",
      received_file_ids: files.map((f) => f.file_id),
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await confirm(
    id,
    files.map((f) => f.file_id),
  );
  const state = await inventory();
  expect(state.total).toBe(0);
  expect((await recovery())[0]).toMatchObject({
    phase: "isolated",
    confirmation: "USER-CONFIRMED",
  });
  const rows = await db().queue_items.toArray();
  expect(rows.every((q) => q.disposition === "exported" && q.state === "pending")).toBe(true);
  const retained = (await getLocalOriginal(owner, c.originalId))!;
  expect(retained.original).toEqual(original.original);
  expect(await retained.blob.arrayBuffer()).toEqual(bytes.buffer);
  await runSync(owner);
  expect(syncObservation).not.toHaveBeenCalled();
});

it("each original is byte-exact, the manifest readable/versioned, and TUS credentials are excluded", async () => {
  await photo();
  const legacy = await enqueueObservation(
    owner,
    payload(),
    [
      {
        blob: new Blob(["legacy"], { type: "image/jpeg" }),
        mime: "image/jpeg",
        size: 6,
        name: "legacy.jpg",
        lastModified: null,
      },
    ],
    100,
    2,
  );
  await db().tus_resume.add({
    ...owner,
    id: key("resume"),
    local_id: legacy.mediaLocalIds[0],
    fingerprint: "secret-fingerprint",
    upload: {
      size: 6,
      metadata: { authorization: "Bearer secret-token" },
      creationTime: "",
      uploadUrl: "https://private.invalid/bearer-url",
      parallelUploadUrls: ["private-parallel"],
    },
    created_at: 1,
    updated_at: 1,
  });
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  const originalFile = files.find((f) => f.kind === "original")!;
  expect(await (await readFile(id, originalFile.file_id)).blob.arrayBuffer()).toEqual(bytes.buffer);
  const text = await (await readFile(id, "manifest")).blob.text(),
    parsed = JSON.parse(text);
  expect(parsed.schema_version).toBe(1);
  expect(parsed.operation_id).toBe(id);
  expect(parsed.custody_status).toBe("DESTINATION-UNCONFIRMED");
  expect(text).toContain(EXPORT_PRIVACY_WARNING);
  expect(text).not.toMatch(/secret-token|bearer-url|private-parallel|secret-fingerprint|base64/);
  await handoffAll(id, files);
  await confirm(
    id,
    files.map((f) => f.file_id),
  );
  expect(await db().tus_resume.count()).toBe(0);
  expect(await db().media_blobs.count()).toBe(1);
  expect(await db().original_blobs.count()).toBe(1);
});

it.each(["missing-file-entry", "missing-original", "changed-bytes", "changed-inventory"])(
  "confirmation rechecks the complete frozen export for %s",
  async (fault) => {
    const originalId = await photo(),
      id = crypto.randomUUID(),
      files = await exportSet(id);
    await handoffAll(id, files);
    if (fault === "missing-file-entry") {
      const row = (await db().custody_journals.toArray())[0];
      await db().custody_journals.put({ ...row, files: row.files.slice(0, 1) });
    }
    if (fault === "missing-original") await db().original_blobs.delete(key(originalId));
    if (fault === "changed-bytes")
      await db().original_blobs.update(key(originalId), {
        blob: new Blob([new Uint8Array(bytes.length)], { type: "image/jpeg" }),
      });
    if (fault === "changed-inventory")
      await db().local_photo_state.add({
        ...owner,
        id: key(originalId),
        local_original_id: originalId,
        intent: "photo_only",
        revision: 1,
        updated_at: 1,
      });
    await expect(
      confirm(
        id,
        files.map((f) => f.file_id),
      ),
    ).rejects.toMatchObject({ code: "INTEGRITY" });
    expect((await db().custody_journals.get(key(id)))?.confirmation).toBeNull();
  },
);

it("failed isolation journal commit atomically rolls back Queue isolation and prevents switch completion", async () => {
  await draft("committed");
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  await handoffAll(id, files);
  const native = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof native>
  ) {
    if (this.name === "custody_journals" && args[0].phase === "isolated")
      throw new DOMException("synthetic", "UnknownError");
    return native.apply(this, args);
  });
  await expect(
    confirm(
      id,
      files.map((f) => f.file_id),
    ),
  ).rejects.toBeDefined();
  vi.restoreAllMocks();
  closeQueueDatabasesForTests();
  expect((await recovery())[0].phase).toBe("prepared");
  expect((await db().queue_items.toArray()).every((q) => q.disposition === "draft_held")).toBe(
    true,
  );
  const finish = vi.fn(async () => undefined);
  await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(finish).not.toHaveBeenCalled();
});

it("interrupted export recovers unknown attempts; retries retain operation/set and reject old callbacks", async () => {
  await photo();
  const id = crypto.randomUUID(),
    files = await exportSet(id),
    first = await readFile(id, "manifest");
  closeQueueDatabasesForTests();
  installationRuntime.invalidate(owner);
  activateTestNamespace(owner);
  const restarted = await recovery();
  expect(restarted[0]).toMatchObject({
    operation_id: id,
    phase: "prepared",
    confirmation: null,
    next_action: "CHECK_DESTINATION_OR_EXPLICITLY_RETRY",
  });
  expect(restarted[0].files[0].handoff).toBe("unknown");
  expect((await exportSet(id)).map((f) => f.file_id)).toEqual(files.map((f) => f.file_id));
  const second = await readFile(id, "manifest");
  await expect(
    recordCustodyExportHandoff(
      owner,
      token(),
      verify,
      id,
      "manifest",
      first.attempt_id,
      "requested",
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await recordCustodyExportHandoff(
    owner,
    token(),
    verify,
    id,
    "manifest",
    second.attempt_id,
    "requested",
  );
  await handoffAll(id, files);
  await confirm(
    id,
    files.map((f) => f.file_id),
  );
});

it("uncertain post-commit isolation is recovered as its durable receipt without reporting prior success", async () => {
  await draft("committed");
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  await handoffAll(id, files);
  const native = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    ...args: Parameters<typeof native>
  ) {
    const tx = native.apply(this, args);
    if (tx.mode === "readwrite" && tx.objectStoreNames.contains("custody_journals"))
      tx.addEventListener("complete", () => installationRuntime.invalidate(owner));
    return tx;
  });
  await expect(
    confirm(
      id,
      files.map((f) => f.file_id),
    ),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  vi.restoreAllMocks();
  activateTestNamespace(owner);
  expect((await recovery())[0]).toMatchObject({
    phase: "isolated",
    confirmation: "USER-CONFIRMED",
  });
  expect(
    await confirm(
      id,
      files.map((f) => f.file_id),
    ),
  ).toEqual({ phase: "isolated", confirmation: "USER-CONFIRMED" });
  expect(await db().custody_journals.count()).toBe(1);
  expect(await db().original_blobs.count()).toBe(1);
});

it.each(["editing", "prepared", "committed", "detached", "export-pending", "export-confirmed"])(
  "refuses physical purge for protected/referenced originals: %s",
  async (phase) => {
    const c = await draft(
      phase === "prepared" ? "prepared" : phase === "committed" ? "committed" : "editing",
    );
    if (phase === "detached") await detachOriginal(owner, c.linkId, createLinkOperationId(), 1);
    if (phase.startsWith("export")) {
      const id = crypto.randomUUID(),
        files = await exportSet(id);
      if (phase === "export-confirmed") {
        await handoffAll(id, files);
        await confirm(
          id,
          files.map((f) => f.file_id),
        );
      }
    }
    await expect(
      prepareCustodyDiscard(owner, token(), verify, crypto.randomUUID(), [c.originalId]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db().original_blobs.count()).toBe(1);
  },
);

it("discard uses two explicit actions, reversible trash, exact targets and a minimized durable tombstone", async () => {
  const unwanted = await photo(),
    keep = await photo(),
    id = crypto.randomUUID();
  expect(DISCARD_LOSS_WARNING).toContain("唯一のコピー");
  await prepareCustodyDiscard(owner, token(), verify, id, [unwanted]);
  await expect(purge(id)).rejects.toMatchObject({ code: "CONFLICT" });
  await intent(id);
  expect((await recovery())[0].phase).toBe("trash_marked");
  expect((await recovery())[0].targets).toEqual([
    {
      local_original_id: unwanted,
      filename: "sensitive-original.jpg",
      size_bytes: bytes.byteLength,
      mime_type: "image/jpeg",
    },
  ]);
  expect(await db().original_blobs.count()).toBe(2);
  await expect(
    purgeCustodyDiscard(
      owner,
      token(),
      verify,
      id,
      "FIRST_CLICK" as "PERMANENTLY_DELETE_THESE_APP_COPIES",
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await purge(id);
  expect(await db().original_blobs.count()).toBe(1);
  expect(await db().original_blobs.get(key(keep))).toBeDefined();
  const row = await db().custody_journals.get(key(id));
  expect(row).toMatchObject({
    phase: "purged",
    frozen_inventory: "",
    confirmation: "USER-CONFIRMED",
    original_ids: [key(unwanted)],
  });
  expect(JSON.stringify(row)).not.toContain("sensitive-original");
  expect((await inventory()).unresolved_original_ids).toEqual([key(keep)]);
});

it("restoring trash leaves original bytes unchanged, and restarting never auto-purges", async () => {
  const originalId = await photo(),
    id = crypto.randomUUID();
  await prepareCustodyDiscard(owner, token(), verify, id, [originalId]);
  await intent(id);
  closeQueueDatabasesForTests();
  installationRuntime.invalidate(owner);
  activateTestNamespace(owner);
  expect((await recovery())[0].next_action).toBe("RESTORE_OR_SEPARATELY_CONFIRM_PURGE");
  expect(await db().original_blobs.count()).toBe(1);
  await cancelCustodyOperation(owner, token(), verify, id);
  expect((await recovery())[0].phase).toBe("cancelled");
  expect(await (await getLocalOriginal(owner, originalId))!.blob.arrayBuffer()).toEqual(
    bytes.buffer,
  );
  await setPhotoIntent(owner, originalId, "photo_only", 0);
});

it("failed byte deletion rolls back every store and retains trash for explicit recovery", async () => {
  const originalId = await photo(),
    id = crypto.randomUUID();
  await prepareCustodyDiscard(owner, token(), verify, id, [originalId]);
  await intent(id);
  const native = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof native>
  ) {
    if (this.name === "local_originals") throw new DOMException("synthetic", "UnknownError");
    return native.apply(this, args);
  });
  await expect(purge(id)).rejects.toBeDefined();
  vi.restoreAllMocks();
  expect((await recovery())[0].phase).toBe("trash_marked");
  expect(await db().original_blobs.count()).toBe(1);
  expect(await db().local_originals.count()).toBe(1);
});

it("unknown delete outcome recovers its atomic tombstone and never deletes twice or revives a purged ID", async () => {
  const originalId = await photo(),
    original = (await getLocalOriginal(owner, originalId))!,
    id = crypto.randomUUID();
  await prepareCustodyDiscard(owner, token(), verify, id, [originalId]);
  await intent(id);
  const native = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    ...args: Parameters<typeof native>
  ) {
    const tx = native.apply(this, args);
    if (tx.mode === "readwrite" && tx.objectStoreNames.contains("custody_journals"))
      tx.addEventListener("complete", () => installationRuntime.invalidate(owner));
    return tx;
  });
  await expect(purge(id)).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  vi.restoreAllMocks();
  activateTestNamespace(owner);
  expect((await recovery())[0].phase).toBe("purged");
  const remove = vi.spyOn(IDBObjectStore.prototype, "delete");
  await purge(id);
  expect(remove).not.toHaveBeenCalled();
  await expect(saveLocalOriginal(owner, original.original, original.blob)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await inventory()).total).toBe(0);
});

it("reference and binding revalidation immediately before purge reject changed targets or authority", async () => {
  const originalId = await photo(),
    id = crypto.randomUUID();
  await prepareCustodyDiscard(owner, token(), verify, id, [originalId]);
  await intent(id);
  let calls = 0;
  await expect(
    purgeCustodyDiscard(
      owner,
      token(),
      async () => (++calls === 1 ? owner : { ...owner, binding_epoch: 2 }),
      id,
      "PERMANENTLY_DELETE_THESE_APP_COPIES",
    ),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  activateTestNamespace(owner);
  await db().original_blobs.delete(key(originalId));
  await expect(purge(id)).rejects.toMatchObject({ code: "INTEGRITY" });
  expect((await db().custody_journals.get(key(id)))?.phase).toBe("trash_marked");
});

it("all target writes are frozen while an export decision is pending; cancellation restores draft editing", async () => {
  const c = await draft(),
    id = crypto.randomUUID();
  await exportSet(id);
  await expect(
    updateDraft(owner, c.draftId, 1, {
      survey_id: c.input.payload.survey_id,
      session_id: null,
      form_values: { notes: "changed" },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(photo()).rejects.toMatchObject({ code: "CONFLICT" });
  await cancelCustodyOperation(owner, token(), verify, id);
  await updateDraft(owner, c.draftId, 1, {
    survey_id: c.input.payload.survey_id,
    session_id: null,
    form_values: { notes: "changed" },
  });
});

it("a second tab cannot write Queue after inventory and before switch completion even with delayed messages", async () => {
  const hub = new CoordinationHub();
  hub.delayed = true;
  installationRuntime.setPrimitivesForTests(hub.primitives());
  installationRuntime.invalidate(owner);
  installationRuntime.activate(owner);
  const remote = new InstallationRuntime(hub.primitives());
  remote.activate(owner);
  const checked = deferred(),
    release = deferred();
  let authority: ActiveNamespace | null = owner;
  const switching = completeCustodySwitch(
    owner,
    token(),
    async () => authority,
    async () => {
      checked.resolve();
      await release.promise;
      authority = null;
    },
  );
  await checked.promise;
  const write = vi.fn(async () => undefined);
  const waitingWrite = remote.withDispatchLock(owner, async () => {
    await assertBindingWritable(db(), owner, remote.runtimeSessionId);
    return write();
  });
  const rejected = expect(waitingWrite).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(write).not.toHaveBeenCalled();
  release.resolve();
  await switching;
  // The shared lock is granted only after sign-out. Its canonical revalidation
  // must precede accepting any write; the notification then invalidates its token.
  while (hub.messages.length) hub.deliver();
  await rejected;
  expect(write).not.toHaveBeenCalled();
});

it("legacy enqueue participates in the exclusive lock and stale pending callbacks cannot add rows", async () => {
  const hub = new CoordinationHub();
  installationRuntime.setPrimitivesForTests(hub.primitives());
  const entered = deferred(),
    release = deferred();
  const blocker = hub
    .primitives()
    .requestLock(`satoyama-installation-switch-${owner.installation_id}`, "exclusive", async () => {
      entered.resolve();
      await release.promise;
    });
  await entered.promise;
  const enqueue = enqueueObservation(owner, payload(), [], 100, 2);
  const rejection = expect(enqueue).rejects.toThrow("queue_context_changed");
  expect(await db().queue_items.count()).toBe(0);
  installationRuntime.invalidate(owner);
  release.resolve();
  await blocker;
  await rejection;
  expect(await db().queue_items.count()).toBe(0);
});

it("final switch revalidation failure prevents completion after an initially safe empty inventory", async () => {
  const finish = vi.fn(async () => undefined);
  let calls = 0;
  await expect(
    completeCustodySwitch(
      owner,
      token(),
      async () => {
        if (++calls === 1) return owner;
        throw new Error("uncertain");
      },
      finish,
    ),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(finish).not.toHaveBeenCalled();
  expect(calls).toBe(2);
});

it("cannot reuse a discard operation ID for different targets or skip a failed preparation", async () => {
  const a = await photo(),
    b = await photo(),
    id = crypto.randomUUID();
  await prepareCustodyDiscard(owner, token(), verify, id, [a]);
  await expect(prepareCustodyDiscard(owner, token(), verify, id, [b])).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(exportSet(id)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db().original_blobs.count()).toBe(2);
});

it("save-before-link originals alone block legacy handoff without exposing an unfinished production screen", async () => {
  await photo();
  await expect(exportAndIsolateNamespace(owner)).rejects.toThrow(
    "vault_custody_resolution_required",
  );
  await expect(discardNamespaceUnresolved(owner)).rejects.toThrow(
    "vault_custody_resolution_required",
  );
  expect(await db().original_blobs.count()).toBe(1);
});

it("corrupt export pointers cannot read or hand off foreign original bytes", async () => {
  await photo();
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  const row = (await db().custody_journals.get(key(id)))!,
    foreignKey = `${crypto.randomUUID()}:foreign:bytes`;
  const extra = { ...files[1], file_id: "original:foreign", record_id: foreignKey };
  const manifest = JSON.parse(row.manifest_json!);
  manifest.files.push({
    file_id: extra.file_id,
    kind: extra.kind,
    record_id: extra.record_id,
    filename: extra.filename,
    mime_type: extra.mime_type,
    size_bytes: extra.size_bytes,
    checksum_sha256: extra.checksum_sha256,
  });
  await db().custody_journals.put({
    ...row,
    files: [...row.files, extra],
    manifest_json: JSON.stringify(manifest),
  });
  const get = vi.spyOn(IDBObjectStore.prototype, "get");
  await expect(readFile(id, extra.file_id)).rejects.toMatchObject({ code: "INTEGRITY" });
  expect(get.mock.calls.some(([target]) => target === foreignKey)).toBe(false);
});

it("an uncertain switch completion is durable and prevents all legacy writes until explicit verified recovery", async () => {
  const finish = vi.fn(async () => {
    throw new Error("synthetic lost result");
  });
  await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toBeDefined();
  expect((await inventory()).switch_completion_unknown).toBe(true);
  await expect(enqueueObservation(owner, payload(), [], 100, 2)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  expect(await db().queue_items.count()).toBe(0);
  const retry = vi.fn(async () => undefined);
  await completeCustodySwitch(owner, token(), verify, retry);
  expect(retry).toHaveBeenCalledOnce();
  expect((await db().custody_switch_seals.toArray())[0].state).toBe("completed");
});

it("a known canonical checksum must match the bytes before an export set is frozen", async () => {
  const originalId = await photo();
  await verifyLocalOriginal(owner, originalId);
  await db().original_blobs.update(key(originalId), {
    blob: new Blob([new Uint8Array(bytes.length)], { type: "image/jpeg" }),
  });
  await expect(exportSet(crypto.randomUUID())).rejects.toMatchObject({ code: "INTEGRITY" });
  expect(await db().custody_journals.count()).toBe(0);
  expect(await db().original_blobs.count()).toBe(1);
});

// Exact records and original bytes, including receipt/stable IDs, association
// history, Queue, TUS and both journals. A refused logout must not mutate them.
async function durableSnapshot() {
  return Promise.all(
    db().tables.map(async (table) => ({
      name: table.name,
      rows: await Promise.all(
        (await table.toArray()).map(async (row) =>
          row.blob instanceof Blob
            ? { ...row, blob: [...new Uint8Array(await row.blob.arrayBuffer())] }
            : row,
        ),
      ),
    })),
  );
}

it.each(["draft", "held", "active", "tus", "syncing"] as const)(
  "%s custody refuses final logout without mutating original, receipt, draft, Queue, TUS or journals",
  async (state) => {
    if (state === "draft" || state === "held")
      await draft(state === "draft" ? "editing" : "committed");
    else {
      const queued = await enqueueObservation(
        owner,
        payload(),
        [
          {
            blob: new Blob(["legacy"], { type: "image/jpeg" }),
            mime: "image/jpeg",
            size: 6,
            name: "synthetic.jpg",
            lastModified: null,
          },
        ],
        100,
        2,
      );
      if (state === "syncing")
        await db().queue_items.update(key(queued.mediaLocalIds[0]), { state: "syncing" });
      if (state === "tus")
        await db().tus_resume.add({
          ...owner,
          id: key("resume"),
          local_id: queued.mediaLocalIds[0],
          fingerprint: "synthetic",
          upload: {
            size: 6,
            metadata: {},
            creationTime: "",
            uploadUrl: "https://synthetic.invalid/resume",
            parallelUploadUrls: null,
          },
          created_at: 1,
          updated_at: 1,
        });
    }
    const before = await durableSnapshot(),
      finish = vi.fn(async () => undefined);
    await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(finish).not.toHaveBeenCalled();
    expect(await durableSnapshot()).toEqual(before);
  },
);

it.each(["not_requested", "unknown", "failed"] as const)(
  "prepared D export with %s files cannot sign out or change any durable data",
  async (handoffState) => {
    await draft("committed");
    const id = crypto.randomUUID(),
      files = await exportSet(id);
    if (handoffState !== "not_requested") {
      const artifact = await readFile(id, files[0].file_id);
      if (handoffState === "failed")
        await recordCustodyExportHandoff(
          owner,
          token(),
          verify,
          id,
          files[0].file_id,
          artifact.attempt_id,
          "failed",
        );
    }
    const before = await durableSnapshot(),
      finish = vi.fn(async () => undefined);
    await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(finish).not.toHaveBeenCalled();
    expect(await durableSnapshot()).toEqual(before);
  },
);

it("seal commit failure never invokes sign-out and preserves isolated original/draft/Queue history", async () => {
  await draft("committed");
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  await handoffAll(id, files);
  await confirm(
    id,
    files.map((file) => file.file_id),
  );
  const before = await durableSnapshot(),
    finish = vi.fn(async () => undefined);
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.name === "custody_switch_seals")
      throw new DOMException("synthetic quota", "QuotaExceededError");
    return put.apply(this, args);
  });
  await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toBeDefined();
  expect(finish).not.toHaveBeenCalled();
  expect(await durableSnapshot()).toEqual(before);
});

it("sign-out runs only after durable isolation and seal; lost callback result preserves both for explicit retry", async () => {
  await draft("committed");
  const id = crypto.randomUUID(),
    files = await exportSet(id);
  await handoffAll(id, files);
  await confirm(
    id,
    files.map((file) => file.file_id),
  );
  const before = (await durableSnapshot()).filter((table) => table.name !== "custody_switch_seals");
  const finish = vi.fn(async () => {
    expect((await db().custody_journals.toArray())[0].phase).toBe("isolated");
    expect((await db().custody_switch_seals.toArray())[0].state).toBe("completion_unknown");
    await expect(assertBindingWritable(db(), owner)).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
    throw new Error("synthetic lost sign-out result");
  });
  await expect(completeCustodySwitch(owner, token(), verify, finish)).rejects.toBeDefined();
  expect(finish).toHaveBeenCalledOnce();
  expect(
    (await durableSnapshot()).filter((table) => table.name !== "custody_switch_seals"),
  ).toEqual(before);
  expect((await db().custody_switch_seals.toArray())[0].state).toBe("completion_unknown");
  const old = token(),
    retry = vi.fn(async () => undefined);
  installationRuntime.invalidate(owner);
  installationRuntime.activate(owner);
  await expect(completeCustodySwitch(owner, old, verify, retry)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  expect(retry).not.toHaveBeenCalled();
  await completeCustodySwitch(owner, token(), verify, retry);
  expect(retry).toHaveBeenCalledOnce();
  expect((await db().custody_switch_seals.toArray())[0].state).toBe("completed");
  expect(
    (await durableSnapshot()).filter((table) => table.name !== "custody_switch_seals"),
  ).toEqual(before);
});

it("failed original verification cannot be accepted as complete custody or irreversible discard", async () => {
  const originalId = await photo();
  await verifyLocalOriginal(owner, originalId);
  await db().original_blobs.update(key(originalId), {
    blob: new Blob([new Uint8Array(bytes.length)], { type: "image/jpeg" }),
  });
  expect((await verifyLocalOriginal(owner, originalId))?.verification_error).toBe(
    "CHECKSUM_MISMATCH",
  );
  await expect(inventory()).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(
    prepareCustodyDiscard(owner, token(), verify, crypto.randomUUID(), [originalId]),
  ).rejects.toMatchObject({ code: "INTEGRITY" });
  expect(await db().original_blobs.count()).toBe(1);
});
