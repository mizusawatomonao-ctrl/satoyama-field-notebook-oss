import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import {
  closeQueueDatabasesForTests,
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type QueueItem,
} from "@/lib/queue/db";
import { ObservationSaveStore } from "@/lib/media/native-v2/observation-save-store";
import { V2Recorder } from "./v2-recorder";
import type { DraftContent } from "./types";
import { readLocalObservationDiagnostics } from "./local-observation-diagnostics";
import { changeCapturedSync } from "./split-sync-store";
import type { CustodyJournal } from "@/lib/custody/types";

let owner: ActiveNamespace;
const survey = "00000000-0000-4000-8000-000000000015";
const content: DraftContent = {
  survey_id: survey,
  session_id: null,
  form_values: {
    location_id: "",
    current_scientific_name: "",
    taxonomic_group: "",
    abundance_text: "",
    notes: "",
    observed_at: "2026-11-14T12:00",
    current_vernacular_name: "名称不明",
    presence: "present",
    count_value: "",
    count_basis: "not_counted",
    identification_status: "unidentified",
    location_visibility: "exact",
  },
};
const db = () => getQueueDb(owner);
function storage() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (index: number): string | null => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
  };
}
beforeEach(() => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db().delete();
  closeQueueDatabasesForTests();
});
async function capture() {
  const recorder = new V2Recorder(owner, survey);
  await recorder.receive(
    [new File(["private original bytes"], "private.jpg", { type: "image/jpeg" })],
    "file_picker",
    content,
  );
  await recorder.save(content);
  expect(recorder.getSnapshot().draft?.state).toBe("local_saved");
  return recorder.getSnapshot().draft!;
}

it("identifies a stranded unnamed VLF observation without changing stores, touching bytes or sending anything", async () => {
  const draft = await capture();
  const before = await Promise.all(db().tables.map((table) => table.toArray()));
  const byteRead = vi.spyOn(Blob.prototype, "arrayBuffer");
  const network = vi.spyOn(globalThis, "fetch");
  const memory = storage();
  const result = await readLocalObservationDiagnostics(owner, memory);
  expect(result.records).toMatchObject([
    {
      source: "vlf",
      localId: draft.v2_capture!.observation_local_id,
      name: "名称不明",
      bodyState: "unverified",
      serverId: null,
      media: [{ state: "unverified", blobPresent: true, history: false }],
    },
  ]);
  expect(result.issues).toEqual([]);
  expect(await Promise.all(db().tables.map((table) => table.toArray()))).toEqual(before);
  expect(byteRead).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
  expect(memory.setItem).not.toHaveBeenCalled();
  expect(memory.removeItem).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toMatch(
    /private\.jpg|private original|checksum|uploadUrl|token/,
  );
});

it("honors the held-envelope marker without resurrecting or double-counting the retained legacy active journal", async () => {
  const memory = storage();
  const batch = {
    localId: crypto.randomUUID(),
    observationId: crypto.randomUUID(),
    entries: [
      {
        id: crypto.randomUUID(),
        name: "private.mp4",
        journal: "secret reservation",
        original: { mime: "video/mp4", size: 7 },
      },
    ],
  };
  const store = new ObservationSaveStore(memory, bindingKey(owner), survey, () => undefined);
  store.journal().write(JSON.stringify(batch));
  store.hold(JSON.stringify(batch));
  memory.setItem.mockClear();
  memory.removeItem.mockClear();
  const result = await readLocalObservationDiagnostics(owner, memory);
  expect(result.records).toMatchObject([
    { source: "r3_held", localId: batch.localId, media: [{ blobPresent: null, history: true }] },
  ]);
  expect(result.records).toHaveLength(1);
  expect(memory.setItem).not.toHaveBeenCalled();
  expect(memory.removeItem).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toMatch(/private\.mp4|secret reservation/);
});

it("shows an active R3 operation and its correlated Queue without pretending its journal contains original bytes", async () => {
  const memory = storage();
  const localId = crypto.randomUUID();
  memory.setItem(
    `satoyama.observation-media.v1:${bindingKey(owner)}:${survey}`,
    JSON.stringify({ localId, observationId: null, entries: [] }),
  );
  const row: QueueItem = {
    ...namespaceColumns(owner),
    id: namespacedRecordId(owner, localId),
    local_id: localId,
    kind: "observation",
    parent_local_id: null,
    survey_id: survey,
    server_id: null,
    observation_server_id: null,
    state: "failed",
    disposition: "active",
    attempts: 1,
    next_attempt_at: 0,
    last_error_category: "UNKNOWN",
    last_error_message: "private error",
    label: "private label",
    payload: {} as QueueItem["payload"],
    created_at: 1,
    updated_at: 1,
  };
  await db().queue_items.add(row);
  await db().queue_items.add({
    ...row,
    id: namespacedRecordId(owner, crypto.randomUUID()),
    local_id: crypto.randomUUID(),
  });
  const result = await readLocalObservationDiagnostics(owner, memory);
  expect(result.records[0]).toMatchObject({
    source: "r3_active",
    queue: [{ localId, state: "failed" }],
  });
  expect(result.records[0].queue).toHaveLength(1);
  expect(JSON.stringify(result)).not.toMatch(/private error|private label/);
});

it.each([
  { binding_epoch: 2 },
  { binding_id: "00000000-0000-4000-8000-000000000104" },
  { participant_id: "00000000-0000-4000-8000-000000000103" },
])(
  "does not reveal previous-binding records, counts or corrupted journal errors under %j",
  async (patch) => {
    await capture();
    const memory = storage();
    memory.setItem(
      `satoyama.observation-media.v1:${bindingKey(owner)}:${survey}`,
      "private malformed data",
    );
    const other = { ...owner, ...patch };
    activateTestNamespace(other);
    expect(await readLocalObservationDiagnostics(other, memory)).toEqual({
      records: [],
      issues: [],
      sessionStorage: "read",
    });
  },
);

it("rejects stale/anonymous authority and a late old-binding read", async () => {
  await capture();
  installationRuntime.beginRevalidation();
  await expect(readLocalObservationDiagnostics(owner, storage())).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  activateTestNamespace({ ...owner, auth_kind: "anonymous" });
  await expect(
    readLocalObservationDiagnostics({ ...owner, auth_kind: "anonymous" }, storage()),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  activateTestNamespace(owner);
  const memory = storage();
  memory.key = () => {
    installationRuntime.invalidate(owner);
    return null;
  };
  memory.setItem("trigger", "value");
  await expect(readLocalObservationDiagnostics(owner, memory)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
});

it("reports unavailable storage and malformed local records without hiding a readable VLF record", async () => {
  await capture();
  const memory = storage();
  memory.setItem(
    `satoyama.observation-media.v1:${bindingKey(owner)}:${survey}`,
    "malformed private data",
  );
  expect(await readLocalObservationDiagnostics(owner, memory)).toMatchObject({
    issues: ["r3_record"],
    records: [{ source: "vlf" }],
  });
  expect(await readLocalObservationDiagnostics(owner, null)).toMatchObject({
    sessionStorage: "unavailable",
    records: [{ source: "vlf" }],
  });
  const draft = (await db().observation_drafts.toArray())[0];
  await db().observation_drafts.put({
    ...draft,
    id: namespacedRecordId(owner, crypto.randomUUID()),
  });
  const result = await readLocalObservationDiagnostics(owner, storage());
  expect(result.records).toHaveLength(1);
  expect(result.issues).toEqual(["local_record"]);
});

it("flags mismatched synchronization evidence and malformed D metadata rather than presenting them as trusted state", async () => {
  const draft = await capture();
  const sync = await changeCapturedSync(
    owner,
    installationRuntime.capture(owner)!,
    draft.draft_id,
    (row) => {
      row.body_state = "uncertain";
    },
  );
  expect((await readLocalObservationDiagnostics(owner, storage())).records[0].bodyState).toBe(
    "uncertain",
  );
  await db().captured_sync.put({ ...sync, observation_local_id: crypto.randomUUID() });
  expect(await readLocalObservationDiagnostics(owner, storage())).toMatchObject({
    records: [],
    issues: ["local_record"],
  });
  await db().captured_sync.put(sync);
  await db().custody_journals.add({
    ...owner,
    id: namespacedRecordId(owner, crypto.randomUUID()),
  } as CustodyJournal);
  const result = await readLocalObservationDiagnostics(owner, storage());
  expect(result.records).toHaveLength(1);
  expect(result.issues).toEqual(["local_record"]);
});

it("does not disclose another binding's Blob existence through a corrupt current-binding link", async () => {
  await capture();
  const original = (await db().local_originals.toArray())[0];
  await db().local_originals.update(original.id, { binding_epoch: owner.binding_epoch + 1 });
  const withForeignBlob = await readLocalObservationDiagnostics(owner, storage());
  expect(withForeignBlob).toEqual({
    records: [],
    issues: ["local_record"],
    sessionStorage: "read",
  });
  await db().original_blobs.delete(original.id);
  expect(await readLocalObservationDiagnostics(owner, storage())).toEqual(withForeignBlob);
});
