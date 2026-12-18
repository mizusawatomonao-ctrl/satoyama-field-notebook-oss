import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareMediaUpload } from "@/lib/field/sync-actions";
import { installationRuntime, bindingKey, InstallationRuntime } from "@/lib/installation/runtime";
import { CoordinationHub, deferred } from "@/lib/installation/test-coordination";
import type { CustodyJournal } from "@/lib/custody/types";
import type { DraftCommit } from "@/lib/local-drafts/types";
import { parseLocalOriginalId } from "@/lib/original-vault/vault";
import {
  closeQueueDatabasesForTests,
  getQueueDb,
  namespacedRecordId,
  type MediaPayload,
  type ObservationPayload,
  type QueueItem,
  type ActiveNamespace,
} from "./db";
import { activateTestNamespace, TEST_NAMESPACE as owner } from "./test-fixtures";
import {
  enqueueObservation,
  enqueueObservationMedia,
  pruneSynced,
  retryItem,
  runSync,
} from "./sync";

vi.mock("@/lib/field/sync-actions", () => ({
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
}));

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const db = () => getQueueDb(owner);
const key = (id: string) => namespacedRecordId(owner, id);
const bytes = new Blob([new Uint8Array([7, 8, 9])], { type: "image/jpeg" });

beforeEach(() => {
  activateTestNamespace(owner);
  installationRuntime.setPrimitivesForTests(new CoordinationHub().primitives());
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal("navigator", { onLine: true });
  vi.mocked(prepareMediaUpload).mockResolvedValue({
    ok: false,
    category: "UNKNOWN",
    message: "synthetic offline upload",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  // Reset the disposable IndexedDB fixture between tests. The v8 cleanup
  // fence deliberately prevents clearing the terminal store through Dexie.
  const name = db().name;
  closeQueueDatabasesForTests();
  await Dexie.delete(name);
});

async function family() {
  const source = crypto.randomUUID();
  const result = await enqueueObservation(
    owner,
    { survey_id: "synthetic-survey" } as ObservationPayload,
    [
      {
        local_id: source,
        blob: bytes,
        mime: bytes.type,
        size: bytes.size,
        name: "synthetic.jpg",
        lastModified: null,
      },
    ],
    100,
    2,
  );
  await db().queue_items.update(key(result.observationLocalId), {
    state: "synced",
    server_id: "server-observation",
    updated_at: NOW - 8 * DAY,
  });
  return { parentId: result.observationLocalId, childId: source };
}

async function row(id: string) {
  return (await db().queue_items.get(key(id)))!;
}

async function expectBytes(id: string) {
  expect(await (await db().media_blobs.get(key(id)))!.blob.arrayBuffer()).toEqual(
    await bytes.arrayBuffer(),
  );
}

it("P0: preserves an eight-day synced parent, pending child and exact Blob before retry", async () => {
  const { parentId, childId } = await family();
  const before = await row(childId);
  await pruneSynced(owner);
  expect(await row(childId)).toEqual(before);
  await expectBytes(childId);
  await runSync(owner);
  expect(prepareMediaUpload).toHaveBeenCalledWith(
    expect.objectContaining({
      client_sync_id: childId,
      observation_id: "server-observation",
    }),
  );
  expect(await row(parentId)).toBeDefined();
  await expectBytes(childId);
});

it("R-04: preserves a source Media server ID needed by pending supporting evidence", async () => {
  const { childId } = await family();
  const source = await row(childId);
  const evidenceId = crypto.randomUUID();
  // Independent server Observation references isolate Media -> Media from P0.
  await db().queue_items.put({
    ...source,
    parent_local_id: null,
    observation_server_id: "server-observation",
    state: "synced",
    server_id: "server-source",
    updated_at: NOW - 8 * DAY,
  });
  await db().queue_items.add({
    ...source,
    id: key(evidenceId),
    local_id: evidenceId,
    parent_local_id: null,
    observation_server_id: "server-observation",
    payload: {
      ...source.payload,
      media_role: "supporting_evidence",
      evidence_kind: "metadata_screenshot",
      source_local_id: childId,
    } as MediaPayload,
  });
  await db().media_blobs.add({
    ...(await db().media_blobs.get(key(childId)))!,
    id: key(evidenceId),
    local_id: evidenceId,
  });
  await pruneSynced(owner);
  expect(await row(childId)).toBeDefined();
  await expectBytes(evidenceId);
  await runSync(owner);
  expect(prepareMediaUpload).toHaveBeenCalledWith(
    expect.objectContaining({ client_sync_id: evidenceId, source_media_asset_id: "server-source" }),
  );
});

async function independentMedia() {
  const { childId } = await family();
  await db().queue_items.update(key(childId), {
    parent_local_id: null,
    observation_server_id: "server-observation",
    state: "synced",
    server_id: "server-media",
    updated_at: NOW - 8 * DAY,
  });
  return childId;
}

async function independentObservation() {
  const { parentId } = await family();
  const id = crypto.randomUUID();
  await db().queue_items.add({ ...(await row(parentId)), id: key(id), local_id: id });
  return id;
}

it.each(["pending", "failed", "syncing", "synced", "server_unknown"])(
  "retains both endpoints with a %s child, even with its own Observation server ID",
  async (state) => {
    const { parentId, childId } = await family();
    await db().queue_items.update(key(childId), {
      state: state as QueueItem["state"],
      observation_server_id: "server-observation",
      server_id: state === "synced" ? "server-media" : null,
      updated_at: NOW - 9 * DAY,
    });
    const unrelatedId = await independentObservation();
    const before = await db().queue_items.toArray();
    await pruneSynced(owner);
    expect(await row(parentId)).toEqual(before.find((r) => r.local_id === parentId));
    expect(await row(childId)).toEqual(before.find((r) => r.local_id === childId));
    await expectBytes(childId);
    expect(await row(unrelatedId)).toBeUndefined();
  },
);

it.each(["draft_held", "exported", "quarantined"] as const)(
  "a %s child protects the parent regardless of age or synced state",
  async (disposition) => {
    const { parentId, childId } = await family();
    await db().queue_items.update(key(childId), {
      disposition,
      state: "synced",
      server_id: "server-media",
      updated_at: 0,
    });
    await pruneSynced(owner);
    expect(await row(parentId)).toBeDefined();
    expect((await row(childId)).disposition).toBe(disposition);
    await expectBytes(childId);
  },
);

it("retains all-old parent/child candidates mixed with a recent synced sibling, across repeated prunes", async () => {
  const { parentId, childId } = await family();
  await db().queue_items.update(key(childId), {
    state: "synced",
    server_id: "server-media",
    updated_at: NOW - 10 * DAY,
  });
  const recent = crypto.randomUUID();
  await db().queue_items.add({
    ...(await row(childId)),
    id: key(recent),
    local_id: recent,
    updated_at: NOW,
  });
  const before = await db().queue_items.toArray();
  await pruneSynced(owner);
  await pruneSynced(owner);
  expect(await db().queue_items.toArray()).toEqual(before);
  expect(await row(parentId)).toBeDefined();
});

it.each(["missing-parent", "wrong-survey", "missing-date", "source-cycle"])(
  "fails closed for dependent rows with %s without blocking unrelated safe pruning",
  async (fault) => {
    const { parentId, childId } = await family();
    if (fault === "missing-parent") await db().queue_items.delete(key(parentId));
    if (fault === "wrong-survey")
      await db().queue_items.update(key(childId), { survey_id: "other-survey" });
    if (fault === "missing-date")
      await db().queue_items.update(key(childId), { created_at: undefined });
    if (fault === "source-cycle") {
      const child = await row(childId);
      await db().queue_items.update(key(childId), {
        payload: { ...child.payload, source_local_id: childId } as MediaPayload,
      });
    }
    const unrelated = await independentObservation();
    const child = await row(childId);
    await pruneSynced(owner);
    expect(await row(childId)).toEqual(child);
    if (fault !== "missing-parent") expect(await row(parentId)).toBeDefined();
    expect(await row(unrelated)).toBeUndefined();
    await expectBytes(childId);
  },
);

it("preserves a parent for a malformed reference instead of partially pruning the namespace", async () => {
  const { parentId, childId } = await family();
  await db().queue_items.update(key(childId), {
    payload: {
      ...(await row(childId).then((r) => r.payload)),
      source_local_id: 7,
    } as unknown as MediaPayload,
  });
  await expect(pruneSynced(owner)).rejects.toThrow("queue_prune_integrity");
  expect(await row(parentId)).toBeDefined();
  await expectBytes(childId);
});

it("keeps the exact seven-day boundary, prunes unrelated safe rows and leaves Vault bytes untouched", async () => {
  const id = await independentMedia();
  const old = await row(id);
  await db().original_blobs.add({
    ...owner,
    id: key(id),
    local_id: parseLocalOriginalId(id),
    blob: bytes,
  });
  const recent = crypto.randomUUID();
  await db().queue_items.add({
    ...old,
    id: key(recent),
    local_id: recent,
    updated_at: NOW - 7 * DAY,
  });
  const appended = await enqueueObservationMedia(
    owner,
    { observationId: "existing-observation", surveyId: "synthetic-survey", maxDisplayOrder: -1 },
    [{ blob: bytes, mime: bytes.type, size: bytes.size, name: null, lastModified: null }],
    100,
    2,
  );
  await pruneSynced(owner);
  expect(await row(id)).toBeUndefined();
  expect(await db().media_blobs.get(key(id))).toBeUndefined();
  expect(await row(recent)).toBeDefined();
  expect((await row(appended[0])).parent_local_id).toBeNull();
  await expectBytes(appended[0]);
  expect(await (await db().original_blobs.get(key(id)))!.blob.arrayBuffer()).toEqual(
    await bytes.arrayBuffer(),
  );
});

it.each([
  "TUS",
  "derivative",
  "unknown-derivative",
  "missing-server",
  "result-error",
  "Blob-mismatch",
])("retains an otherwise stale synced Media with %s uncertainty", async (fault) => {
  const id = await independentMedia();
  const item = await row(id);
  if (fault === "TUS")
    await db().tus_resume.add({
      ...owner,
      id: key("tus-test"),
      fingerprint: "synthetic",
      local_id: id,
      upload: {
        size: 3,
        metadata: {},
        creationTime: "synthetic",
        uploadUrl: "https://example.invalid/secret",
        parallelUploadUrls: null,
      },
      created_at: 0,
      updated_at: 0,
    });
  if (fault === "derivative" || fault === "unknown-derivative")
    await db().queue_items.update(key(id), {
      payload: {
        ...item.payload,
        derivative: { state: fault === "derivative" ? "pending" : "unknown", completed_kinds: [] },
      } as MediaPayload,
    });
  if (fault === "missing-server") await db().queue_items.update(key(id), { server_id: null });
  if (fault === "result-error")
    await db().queue_items.update(key(id), { last_error_category: "UNKNOWN" });
  if (fault === "Blob-mismatch")
    await db().media_blobs.update(key(id), { local_id: "not-this-operation" });
  await pruneSynced(owner);
  expect(await row(id)).toBeDefined();
  await expectBytes(id);
  if (fault === "TUS") expect(await db().tus_resume.count()).toBe(1);
});

it("preserves draft operation keys and frozen custody/switch references", async () => {
  const ids = await Promise.all([independentMedia(), independentMedia(), independentMedia()]);
  // Minimal metadata fixtures exercise prune's reference surface; complete
  // canonical C/D protocol fixtures remain covered by their existing suites.
  await db().draft_commits.add({
    ...owner,
    id: key("commit"),
    operation_keys: [key(ids[0])],
  } as DraftCommit);
  await db().custody_journals.add({
    ...owner,
    id: key("custody"),
    queue_ids: [key(ids[1])],
    phase: "prepared",
  } as CustodyJournal);
  await db().switch_journals.add({
    ...owner,
    migration_id: "switch",
    source_namespace: owner,
    target_namespace: null,
    operation_kind: "export",
    schema_version: 1,
    expected_queue_ids: [ids[2]],
    phase: "prepared",
    server_claim_receipt: null,
    created_at: 0,
    updated_at: 0,
  });
  await pruneSynced(owner);
  for (const id of ids) {
    expect(await row(id)).toBeDefined();
    await expectBytes(id);
  }
});

it.each([
  { binding_id: crypto.randomUUID() },
  { binding_epoch: 2 },
  { auth_kind: "anonymous" as const },
])(
  "rejects an old runtime on complete-binding change %j and does not adopt dependent legacy rows",
  async (patch) => {
    const { parentId, childId } = await family();
    const current = { ...owner, ...patch };
    installationRuntime.activate(current);
    await expect(pruneSynced(owner)).rejects.toThrow("queue_context_changed");
    await pruneSynced(current);
    expect(await row(parentId)).toBeDefined();
    await expectBytes(childId);
  },
);

it("rejects incompatible full-binding custody evidence and durable switch seals", async () => {
  const id = await independentMedia();
  await db().custody_journals.add({
    ...owner,
    binding_epoch: 2,
    id: key("custody"),
    queue_ids: [key(id)],
  } as CustodyJournal);
  await expect(pruneSynced(owner)).rejects.toThrow("queue_prune_integrity");
  await db().custody_journals.clear();
  await db().custody_switch_seals.add({
    ...owner,
    id: key(`switch:${bindingKey(owner)}`),
    operation_id: crypto.randomUUID(),
    state: "completion_unknown",
    created_at: NOW,
    admitted_runtime_ids: [],
  });
  await expect(pruneSynced(owner)).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(await row(id)).toBeDefined();
  await expectBytes(id);
});

it("isolates another Account with duplicate IDs and references", async () => {
  const id = await independentMedia();
  const other: ActiveNamespace = {
    ...owner,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  };
  const foreign = { ...(await row(id)), ...other, id: namespacedRecordId(other, id) };
  await db().queue_items.add(foreign);
  const binary = { ...(await db().media_blobs.get(key(id)))!, ...other, id: foreign.id };
  await db().media_blobs.add(binary);
  await pruneSynced(owner);
  expect(await row(id)).toBeUndefined();
  expect(await db().queue_items.get(foreign.id)).toEqual(foreign);
  expect(await (await db().media_blobs.get(foreign.id))!.blob.arrayBuffer()).toEqual(
    await bytes.arrayBuffer(),
  );
});

it.each(["abort", "quota", "write-failure", "generation"])(
  "rolls back Queue and Blob deletes together on %s after the first delete",
  async (fault) => {
    const id = await independentMedia();
    const before = await db().queue_items.toArray();
    vi.spyOn(db().media_blobs, "bulkDelete").mockImplementationOnce(() =>
      db()
        .queue_items.get(key(id))
        .then((item) => {
          expect(item).toBeUndefined();
          if (fault === "generation") installationRuntime.invalidate(owner);
          if (fault === "abort") Dexie.currentTransaction!.abort();
          throw new DOMException(
            "synthetic failure",
            fault === "quota" ? "QuotaExceededError" : "AbortError",
          );
        }),
    );
    await expect(pruneSynced(owner)).rejects.toBeDefined();
    expect(await db().queue_items.toArray()).toEqual(before);
    await expectBytes(id);
  },
);

it("serializes enqueue, manual retry and concurrent prunes using the existing shared lock plus IDB writes", async () => {
  const { parentId, childId } = await family();
  await db().queue_items.update(key(childId), { state: "failed", last_error_category: "NETWORK" });
  const safe = await independentMedia();
  const [created] = await Promise.all([
    family(),
    retryItem(owner, childId),
    pruneSynced(owner),
    pruneSynced(owner),
  ]);
  expect((await row(childId)).state).toBe("pending");
  expect(await row(parentId)).toBeDefined();
  expect(await row(created.parentId)).toBeDefined();
  await expectBytes(childId);
  await expectBytes(created.childId);
  expect(await row(safe)).toBeUndefined();
});

it("rechecks the committed state after another connection updates a would-be candidate", async () => {
  const id = await independentMedia();
  const connection = new Dexie(db().name);
  await connection.open();
  const entered = deferred(),
    release = deferred();
  try {
    const update = connection.transaction("rw", "queue_items", async () => {
      await connection.table("queue_items").update(key(id), { state: "failed", updated_at: NOW });
      entered.resolve();
      await Dexie.waitFor(release.promise);
    });
    await entered.promise;
    const pruning = pruneSynced(owner);
    release.resolve();
    await Promise.all([update, pruning]);
    expect((await row(id)).state).toBe("failed");
    await expectBytes(id);
  } finally {
    release.resolve();
    connection.close();
  }
});

it("does not delete candidates when a safety-store query fails", async () => {
  const id = await independentMedia();
  vi.spyOn(db().tus_resume, "toArray").mockRejectedValueOnce(new Error("synthetic read failure"));
  await expect(pruneSynced(owner)).rejects.toThrow("synthetic read failure");
  expect(await row(id)).toBeDefined();
  await expectBytes(id);
});

it("reads all safety stores in one native write transaction and rejects a token invalidated while waiting", async () => {
  const id = await independentMedia();
  // Dexie captures a bound native transaction function when it opens the DB.
  const core = db().core;
  const native = core.transaction.bind(core);
  const scopes: string[][] = [];
  vi.spyOn(core, "transaction").mockImplementation(function (...args: Parameters<typeof native>) {
    const tx = native(...args);
    if (args[1] === "readwrite") scopes.push(Array.from((tx as IDBTransaction).objectStoreNames));
    return tx;
  });
  await pruneSynced(owner);
  expect(scopes).toHaveLength(1);
  expect(scopes[0]).toEqual(
    expect.arrayContaining([
      "queue_items",
      "media_blobs",
      "draft_commits",
      "custody_switch_seals",
      "tus_resume",
      "custody_journals",
      "switch_journals",
    ]),
  );
  expect(await row(id)).toBeUndefined();
  const hub = new CoordinationHub();
  installationRuntime.setPrimitivesForTests(hub.primitives());
  let pending!: Promise<void>;
  await hub
    .primitives()
    .requestLock(`satoyama-installation-switch-${owner.installation_id}`, "exclusive", async () => {
      pending = pruneSynced(owner);
      installationRuntime.invalidate(owner);
    });
  await expect(pending).rejects.toThrow("queue_context_changed");
});

it("R-01 safety FAIL: a baseline v5 tab can still run the old prune after the new client retains a parent", async () => {
  const { parentId, childId } = await family();
  const hub = new CoordinationHub();
  installationRuntime.setPrimitivesForTests(hub.primitives());
  await pruneSynced(owner);
  expect(await row(parentId)).toBeDefined();
  const oldConnection = new Dexie(db().name);
  await oldConnection.open();
  const oldRuntime = new InstallationRuntime(hub.primitives());
  oldRuntime.activate(owner);
  try {
    await oldRuntime.withDispatchLock(owner, async () => {
      // Exact baseline selection/deletion semantics, on a second connection.
      await oldConnection.transaction(
        "rw",
        ["queue_items", "media_blobs", "draft_commits", "custody_switch_seals"],
        async () => {
          const protectedKeys = new Set(
            (await oldConnection.table("draft_commits").toArray()).flatMap((r) => r.operation_keys),
          );
          const ids = (await oldConnection.table<QueueItem>("queue_items").toArray())
            .filter(
              (r) =>
                r.installation_id === owner.installation_id &&
                r.auth_context_id === owner.auth_context_id &&
                r.participant_id === owner.participant_id &&
                r.state === "synced" &&
                r.disposition === "active" &&
                !protectedKeys.has(r.id) &&
                r.updated_at < NOW - 7 * DAY,
            )
            .map((r) => r.id);
          await oldConnection.table("queue_items").bulkDelete(ids);
          await oldConnection.table("media_blobs").bulkDelete(ids);
        },
      );
    });
  } finally {
    oldConnection.close();
  }
  expect(await row(parentId)).toBeUndefined();
  await expectBytes(childId);
  await runSync(owner);
  expect(prepareMediaUpload).not.toHaveBeenCalled();
  // This PASS proves coexistence danger; it is never a P0 safety pass.
});
