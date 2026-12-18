import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  FieldQueueDb,
  getQueueDb,
  closeQueueDatabasesForTests,
  namespacedRecordId,
  type ActiveNamespace,
} from "@/lib/queue/db";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import { inventoryCustody } from "./protocol";
import { installationRuntime } from "@/lib/installation/runtime";

// Independent frozen v4 store definitions. No source-derived schema fixture.
const V4 = {
  queue_items:
    "&id, local_id, [installation_id+auth_context_id+participant_id+local_id], [installation_id+auth_context_id+participant_id+state], [installation_id+auth_context_id+participant_id+survey_id], [installation_id+auth_context_id+participant_id+parent_local_id], [installation_id+auth_context_id+participant_id+created_at]",
  media_blobs: "&id, local_id, [installation_id+auth_context_id+participant_id+local_id]",
  tus_resume:
    "&id, fingerprint, [installation_id+auth_context_id+participant_id+fingerprint], [installation_id+auth_context_id+participant_id+local_id]",
  switch_journals:
    "&migration_id, [installation_id+auth_context_id+participant_id+phase], operation_kind",
  local_originals: "&id, [installation_id+auth_context_id+participant_id+received_at]",
  original_blobs: "&id",
  observation_drafts: "&id, [installation_id+auth_context_id+participant_id+created_at]",
  draft_original_links:
    "&id, draft_key, original_key, &active_original_key, &active_order_key, &detach_key",
  local_photo_state: "&id",
  draft_commits: "&id, &*operation_keys",
};

it("v6 to v8 adds the discard and original cleanup ledgers, preserves all 13 stores, and rolls back a failed upgrade", async () => {
  old.close();
  const frozen = new Dexie(getQueueDb(owner).name);
  connections.push(frozen);
  frozen.version(4).stores(V4);
  frozen.version(5).stores({
    custody_journals: "&id, [installation_id+auth_context_id+participant_id+created_at]",
    custody_switch_seals: "&id",
  });
  frozen.version(6).stores({ captured_sync: "&id" });
  await frozen.open();
  await frozen.table("captured_sync").put({
    ...owner,
    id: key(crypto.randomUUID()),
    version: 1,
    synthetic_preservation_sentinel: "do not rewrite",
  });
  const before = await Promise.all(
    frozen.tables.map(async (table) => ({
      name: table.name,
      schema: [table.schema.primKey.src, ...table.schema.indexes.map((i) => i.src)],
      rows: await table.toArray(),
    })),
  );
  expect(before).toHaveLength(13);
  frozen.close();
  class FailingV7 extends FieldQueueDb {
    constructor(name: string) {
      super(name);
      this.version(7).upgrade(() => {
        throw new Error("synthetic upgrade rollback");
      });
    }
  }
  const failing = new FailingV7(frozen.name);
  connections.push(failing);
  await expect(failing.open()).rejects.toThrow();
  failing.close();
  await frozen.open();
  expect(frozen.verno).toBe(6);
  expect(frozen.tables.some((t) => t.name === "observation_discards")).toBe(false);
  frozen.close();
  const upgraded = getQueueDb(owner);
  await upgraded.open();
  expect(upgraded.verno).toBe(8);
  for (const table of before) {
    expect(await upgraded.table(table.name).toArray()).toEqual(table.rows);
    expect([
      upgraded.table(table.name).schema.primKey.src,
      ...upgraded.table(table.name).schema.indexes.map((i) => i.src),
    ]).toEqual(table.schema);
  }
  expect(await upgraded.observation_discards.count()).toBe(0);
  expect(await (await upgraded.original_blobs.get(key(O)))!.blob.arrayBuffer()).toEqual(
    await blob.arrayBuffer(),
  );
});
const O = "10000000-0000-4000-8000-000000000001",
  D = "10000000-0000-4000-8000-000000000002",
  L = "10000000-0000-4000-8000-000000000003";
const OBS = "10000000-0000-4000-8000-000000000004",
  MEDIA = "10000000-0000-4000-8000-000000000005",
  SURVEY = "10000000-0000-4000-8000-000000000006";
let owner: ActiveNamespace, old: Dexie;
const connections: Dexie[] = [];
const blob = new Blob([new Uint8Array([255, 216, 69, 120, 105, 102, 0, 255, 217])], {
  type: "image/jpeg",
});
const key = (id: string) => namespacedRecordId(owner, id);
beforeEach(async () => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
  old = new Dexie(getQueueDb(owner).name);
  connections.push(old);
  old.version(4).stores(V4);
  await old.open();
  const columns = {
    installation_id: owner.installation_id,
    auth_context_id: owner.auth_context_id,
    participant_id: owner.participant_id,
  };
  const raw = { survey_id: SURVEY, session_id: null, form_values: { notes: "frozen incomplete" } };
  const payload = {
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
    notes: "frozen",
    survey_id: SURVEY,
  };
  const mediaPayload = {
    mime_type: "image/jpeg",
    size_bytes: blob.size,
    original_filename: "frozen.jpg",
    device_file_time: null,
    display_order: 0,
    media_role: "original",
    evidence_kind: null,
    source_local_id: null,
    captured_at: null,
    captured_at_source: null,
  };
  await old.table("local_originals").add({
    ...columns,
    binding_id: owner.binding_id,
    binding_epoch: owner.binding_epoch,
    id: key(O),
    local_id: O,
    received_via: "capture_input",
    received_at: 1,
    mime_type: "image/jpeg",
    original_filename: "frozen.jpg",
    file_last_modified: null,
    size_bytes: blob.size,
    storage_state: "saved",
    checksum_sha256: null,
    verification_state: "pending",
    verification_error: null,
    verified_at: null,
    verification_attempted_at: null,
  });
  await old.table("original_blobs").add({ ...columns, id: key(O), local_id: O, blob });
  await old.table("observation_drafts").add({
    ...owner,
    ...raw,
    creation_input: raw,
    id: key(D),
    draft_id: D,
    state: "committing",
    revision: 1,
    created_at: 2,
    updated_at: 3,
  });
  await old.table("draft_original_links").add({
    ...owner,
    id: key(L),
    link_operation_id: L,
    draft_id: D,
    local_original_id: O,
    draft_key: key(D),
    original_key: key(O),
    active_original_key: key(O),
    active_order_key: `${key(D)}:0`,
    display_order: 0,
    provenance: "user_selection",
    selected_at: 3,
    detached_at: null,
    detach_operation_id: null,
  });
  await old.table("draft_commits").add({
    ...owner,
    id: key(D),
    draft_id: D,
    phase: "prepared",
    input: { draft_id: D, expected_revision: 1, link_operation_ids: [L], payload },
    draft_content: raw,
    observation_client_sync_id: OBS,
    media: [
      {
        media_client_sync_id: MEDIA,
        link_operation_id: L,
        local_original_id: O,
        original_key: key(O),
        payload: mediaPayload,
      },
    ],
    operation_keys: [key(OBS), key(MEDIA)],
    prepared_at: 4,
    committed_at: null,
  });
  await old.table("local_photo_state").add({
    ...owner,
    id: key(O),
    local_original_id: O,
    intent: "photo_only",
    revision: 1,
    updated_at: 2,
  });
  await old.table("queue_items").add({
    recorded_authz_version: 2,
    ...columns,
    id: key("legacy"),
    local_id: "legacy",
    kind: "media",
    parent_local_id: null,
    survey_id: SURVEY,
    server_id: null,
    observation_server_id: "frozen-server",
    state: "failed",
    disposition: "active",
    attempts: 2,
    next_attempt_at: 0,
    last_error_category: "NETWORK",
    last_error_message: "frozen",
    label: "frozen",
    payload: mediaPayload,
    created_at: 1,
    updated_at: 2,
  });
  await old.table("media_blobs").add({
    ...columns,
    id: key("legacy"),
    local_id: "legacy",
    blob,
    mime: blob.type,
    size: blob.size,
  });
  await old.table("tus_resume").add({
    ...columns,
    id: key("tus"),
    local_id: "legacy",
    fingerprint: "frozen",
    upload: {
      size: blob.size,
      metadata: {},
      creationTime: "frozen",
      uploadUrl: "https://private.invalid/frozen",
      parallelUploadUrls: null,
    },
    created_at: 1,
    updated_at: 2,
  });
});
afterEach(async () => {
  for (const db of connections.splice(0)) db.close();
  await getQueueDb(owner).delete();
  closeQueueDatabasesForTests();
});

it("v4 to v8 preserves every index, prepared operation identity, namespace, TUS and both original byte copies", async () => {
  const records = await Promise.all(Object.keys(V4).map((name) => old.table(name).toArray()));
  const schemas = Object.keys(V4).map((name) => ({
    primary: old.table(name).schema.primKey.src,
    indexes: old.table(name).schema.indexes.map((i) => i.src),
  }));
  old.close();
  const db = getQueueDb(owner);
  await db.open();
  expect(db.verno).toBe(8);
  for (const [i, name] of Object.keys(V4).entries()) {
    expect(await db.table(name).toArray()).toEqual(records[i]);
    expect(db.table(name).schema.primKey.src).toBe(schemas[i].primary);
    expect(db.table(name).schema.indexes.map((i) => i.src)).toEqual(schemas[i].indexes);
  }
  expect(await (await db.original_blobs.get(key(O)))!.blob.arrayBuffer()).toEqual(
    await blob.arrayBuffer(),
  );
  expect(await (await db.media_blobs.get(key("legacy")))!.blob.arrayBuffer()).toEqual(
    await blob.arrayBuffer(),
  );
  const state = await inventoryCustody(
    owner,
    installationRuntime.capture(owner),
    async () => owner,
  );
  expect(state.unresolved_draft_ids).toEqual([key(D)]);
  expect(state.unresolved_original_ids).toEqual([key(O)]);
  expect(state.tus_count).toBe(1);
  expect(await db.custody_journals.count()).toBe(0);
  expect(await db.custody_switch_seals.count()).toBe(0);
});

it("v4 blocked upgrade fails closed without closing the blocker, then retries safely", async () => {
  old.on("versionchange", () => false);
  old.on("blocked", () => undefined);
  await expect(
    inventoryCustody(owner, installationRuntime.capture(owner), async () => owner),
  ).rejects.toMatchObject({ code: "UPGRADE_BLOCKED" });
  expect(old.verno).toBe(4);
  expect(await old.table("draft_commits").count()).toBe(1);
  old.close();
  expect(
    (await inventoryCustody(owner, installationRuntime.capture(owner), async () => owner))
      .unresolved_draft_ids,
  ).toEqual([key(D)]);
});

it("v4 aborted additive upgrade rolls back stores and preserves bytes and operation IDs", async () => {
  old.close();
  const failed = new FieldQueueDb(old.name);
  connections.push(failed);
  failed.version(5).upgrade(() => {
    throw new Error("synthetic upgrade rollback");
  });
  await expect(failed.open()).rejects.toThrow("synthetic upgrade rollback");
  failed.close();
  await old.open();
  expect(old.verno).toBe(4);
  expect((await old.table("draft_commits").get(key(D))).observation_client_sync_id).toBe(OBS);
  expect(await (await old.table("original_blobs").get(key(O))).blob.arrayBuffer()).toEqual(
    await blob.arrayBuffer(),
  );
  old.close();
  await getQueueDb(owner).open();
  expect(await getQueueDb(owner).custody_journals.count()).toBe(0);
});
it("v5 to v8 is metadata-only and rolls back atomically on upgrade failure", async () => {
  old.close();
  const v5 = new Dexie(old.name);
  connections.push(v5);
  v5.version(5).stores({
    ...V4,
    custody_journals: "&id, [installation_id+auth_context_id+participant_id+created_at]",
    custody_switch_seals: "&id",
  });
  await v5.open();
  await v5.table("custody_switch_seals").put({
    ...owner,
    id: "frozen-seal",
    operation_id: crypto.randomUUID(),
    state: "completed",
    created_at: 1,
    admitted_runtime_ids: [],
  });
  const before = await Promise.all(
    v5.tables.map(async (t) => ({
      name: t.name,
      rows: await t.toArray(),
      indexes: t.schema.indexes.map((i) => i.src),
    })),
  );
  v5.close();
  const failed = new FieldQueueDb(old.name);
  connections.push(failed);
  failed.version(6).upgrade(() => {
    throw new Error("synthetic B upgrade abort");
  });
  await expect(failed.open()).rejects.toThrow("synthetic B upgrade abort");
  failed.close();
  await v5.open();
  expect(v5.verno).toBe(5);
  expect(v5.tables.some((t) => t.name === "captured_sync")).toBe(false);
  v5.close();
  const upgraded = getQueueDb(owner);
  await upgraded.open();
  expect(upgraded.verno).toBe(8);
  for (const t of before) {
    expect(await upgraded.table(t.name).toArray()).toEqual(t.rows);
    expect(upgraded.table(t.name).schema.indexes.map((i) => i.src)).toEqual(t.indexes);
  }
  expect(await upgraded.captured_sync.count()).toBe(0);
});
