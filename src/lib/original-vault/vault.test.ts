import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeQueueDatabasesForTests,
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type QueueItem,
} from "@/lib/queue/db";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { installationRuntime } from "@/lib/installation/runtime";
import { pruneSynced } from "@/lib/queue/sync";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import {
  createLocalOriginalId,
  getLocalOriginal,
  listLocalOriginals,
  parseLocalOriginalId,
  saveLocalOriginal,
  verifyLocalOriginal,
} from "./vault";
import type { OriginalReceipt } from "./types";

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
const file = () =>
  new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "synthetic.jpg", {
    type: "image/jpeg",
    lastModified: 1,
  });
function receipt(blob = file()): OriginalReceipt {
  return {
    local_id: createLocalOriginalId(),
    received_via: "capture_input",
    received_at: 10,
    mime_type: blob.type,
    original_filename: blob.name,
    file_last_modified: blob.lastModified,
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

describe("inactive local original vault", () => {
  it.each([
    { binding_id: "00000000-0000-4000-8000-000000000104" },
    { binding_epoch: 2 },
    { auth_kind: "anonymous" as const },
  ])(
    "rejects old-binding reads, counts and saves after %j without changing stored bytes",
    async (patch) => {
      const input = receipt();
      await saveLocalOriginal(namespace, input, file());
      const db = getQueueDb(namespace);
      const before = await db.local_originals.toArray();
      const bytes = await (await db.original_blobs.toArray())[0].blob.arrayBuffer();
      installationRuntime.activate({ ...namespace, ...patch });
      for (const operation of [
        listLocalOriginals(namespace),
        getLocalOriginal(namespace, input.local_id),
        saveLocalOriginal(namespace, receipt(), file()),
      ])
        await expect(operation).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
      expect(await db.local_originals.toArray()).toEqual(before);
      expect(await db.original_blobs.count()).toBe(1);
      expect(await (await db.original_blobs.toArray())[0].blob.arrayBuffer()).toEqual(bytes);
    },
  );
  it("atomically stores exact bytes and receipt without hashing or enqueueing", async () => {
    const blob = file(),
      input = receipt(blob);
    const digest = vi.spyOn(crypto.subtle, "digest");
    const saved = await saveLocalOriginal(namespace, input, blob);
    expect(saved).toMatchObject({
      created: true,
      original: {
        ...input,
        size_bytes: blob.size,
        storage_state: "saved",
        checksum_sha256: null,
        verification_state: "pending",
        verification_error: null,
      },
    });
    expect(digest).not.toHaveBeenCalled();
    const loaded = (await getLocalOriginal(namespace, input.local_id))!;
    expect(await loaded.blob.arrayBuffer()).toEqual(await blob.arrayBuffer());
    expect(loaded.blob.type).toBe(blob.type);
    expect(loaded.original.original_filename).toBe(blob.name);
    const db = getQueueDb(namespace);
    expect(await db.local_originals.count()).toBe(1);
    expect(await db.original_blobs.count()).toBe(1);
    expect(await db.queue_items.count()).toBe(0);
    expect(await db.media_blobs.count()).toBe(0);
    expect(await db.tus_resume.count()).toBe(0);
  });

  it("reopens the database and recovers the same ID, bytes and pending verification", async () => {
    const blob = file(),
      input = receipt(blob);
    await saveLocalOriginal(namespace, input, blob);
    closeQueueDatabasesForTests();
    const recovered = (await listLocalOriginals(namespace))[0];
    expect(recovered.local_id).toBe(parseLocalOriginalId(input.local_id));
    expect(recovered.verification_state).toBe("pending");
    expect(
      await (await getLocalOriginal(namespace, recovered.local_id))!.blob.arrayBuffer(),
    ).toEqual(await blob.arrayBuffer());
  });

  it("verifies persisted bytes separately and repeats verification with the same digest", async () => {
    const blob = file(),
      input = receipt(blob);
    await saveLocalOriginal(namespace, input, blob);
    const expected = await sha256Hex(await blob.arrayBuffer());
    const results = await Promise.all([
      verifyLocalOriginal(namespace, input.local_id),
      verifyLocalOriginal(namespace, input.local_id),
    ]);
    for (const result of results)
      expect(result).toMatchObject({
        checksum_sha256: expected,
        verification_state: "verified",
        verification_error: null,
        storage_state: "saved",
      });
    expect((await getLocalOriginal(namespace, input.local_id))!.original.checksum_sha256).toBe(
      expected,
    );
    expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
  });

  it("retries duplicate/concurrent saves without extra binaries or overwriting verification", async () => {
    const blob = file(),
      input = receipt(blob);
    const first = await Promise.all([
      saveLocalOriginal(namespace, input, blob),
      saveLocalOriginal(namespace, input, file()),
    ]);
    expect(first.filter((value) => value.created)).toHaveLength(1);
    await verifyLocalOriginal(namespace, input.local_id);
    expect((await saveLocalOriginal(namespace, input, file())).original.verification_state).toBe(
      "verified",
    );
    expect(await getQueueDb(namespace).local_originals.count()).toBe(1);
    expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
  });

  it.each(["bytes", "filename", "time", "route"] as const)(
    "rejects duplicate ID with differing %s without replacing the saved original",
    async (change) => {
      const blob = file(),
        input = receipt(blob);
      await saveLocalOriginal(namespace, input, blob);
      const other =
        change === "bytes"
          ? new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xda])], { type: blob.type })
          : blob;
      const next: OriginalReceipt = {
        ...input,
        original_filename: change === "filename" ? "other.jpg" : input.original_filename,
        received_at: change === "time" ? 11 : input.received_at,
        received_via: change === "route" ? "file_picker" : input.received_via,
      };
      await expect(saveLocalOriginal(namespace, next, other)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const loaded = (await getLocalOriginal(namespace, input.local_id))!;
      expect(loaded.original).toMatchObject(input);
      expect(await loaded.blob.arrayBuffer()).toEqual(await blob.arrayBuffer());
    },
  );

  it.each(["QuotaExceededError", "UnknownError"])(
    "rolls back metadata and binary when persistence throws %s; same receipt can retry",
    async (name) => {
      const blob = file(),
        input = receipt(blob);
      const add = IDBObjectStore.prototype.add;
      const injected = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (this.name === "original_blobs")
          throw new DOMException("synthetic private detail", name);
        return add.call(this, value, key);
      });
      await expect(saveLocalOriginal(namespace, input, blob)).rejects.toMatchObject({
        code: name === "QuotaExceededError" ? "CAPACITY" : "SAVE_FAILED",
        message:
          name === "QuotaExceededError" ? "original_vault:CAPACITY" : "original_vault:SAVE_FAILED",
      });
      injected.mockRestore();
      expect(await listLocalOriginals(namespace)).toEqual([]);
      expect(await getQueueDb(namespace).original_blobs.count()).toBe(0);
      expect((await saveLocalOriginal(namespace, input, blob)).created).toBe(true);
    },
  );

  it("preserves saved bytes after hash failure and permits explicit verification retry", async () => {
    const blob = file(),
      input = receipt(blob);
    await saveLocalOriginal(namespace, input, blob);
    vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new Error("private hash detail"));
    expect(await verifyLocalOriginal(namespace, input.local_id)).toMatchObject({
      storage_state: "saved",
      verification_state: "failed",
      verification_error: "HASH_FAILED",
      checksum_sha256: null,
    });
    expect(await (await getLocalOriginal(namespace, input.local_id))!.blob.arrayBuffer()).toEqual(
      await blob.arrayBuffer(),
    );
    expect(await verifyLocalOriginal(namespace, input.local_id)).toMatchObject({
      verification_state: "verified",
    });
  });

  it("persists read failure separately without deleting the binary", async () => {
    const input = receipt();
    await saveLocalOriginal(namespace, input, file());
    vi.spyOn(Blob.prototype, "arrayBuffer").mockRejectedValueOnce(new Error("private read detail"));
    expect(await verifyLocalOriginal(namespace, input.local_id)).toMatchObject({
      storage_state: "saved",
      verification_state: "failed",
      verification_error: "BLOB_READ_FAILED",
    });
    expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
    expect(await verifyLocalOriginal(namespace, input.local_id)).toMatchObject({
      verification_state: "verified",
    });
  });

  it("flags changed persisted bytes without replacing the canonical checksum or binary", async () => {
    const input = receipt();
    await saveLocalOriginal(namespace, input, file());
    const checked = (await verifyLocalOriginal(namespace, input.local_id))!;
    const changed = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" });
    await getQueueDb(namespace).original_blobs.update(
      namespacedRecordId(namespace, input.local_id),
      { blob: changed },
    );
    expect(await verifyLocalOriginal(namespace, input.local_id)).toMatchObject({
      verification_state: "failed",
      verification_error: "CHECKSUM_MISMATCH",
      checksum_sha256: checked.checksum_sha256,
    });
    expect(await (await getLocalOriginal(namespace, input.local_id))!.blob.arrayBuffer()).toEqual(
      await changed.arrayBuffer(),
    );
  });

  it("fails closed for missing binary, including a previously verified record", async () => {
    const input = receipt();
    await saveLocalOriginal(namespace, input, file());
    await verifyLocalOriginal(namespace, input.local_id);
    await getQueueDb(namespace).original_blobs.delete(
      namespacedRecordId(namespace, input.local_id),
    );
    await expect(getLocalOriginal(namespace, input.local_id)).rejects.toMatchObject({
      code: "INTEGRITY",
    });
    await expect(saveLocalOriginal(namespace, input, file())).rejects.toMatchObject({
      code: "INTEGRITY",
    });
    expect(await verifyLocalOriginal(namespace, input.local_id)).toMatchObject({
      verification_state: "failed",
      verification_error: "BLOB_READ_FAILED",
    });
    expect(await getQueueDb(namespace).local_originals.count()).toBe(1);
  });

  it("maps an IDB read error to a fixed diagnostic and preserves rows", async () => {
    const input = receipt();
    await saveLocalOriginal(namespace, input, file());
    const get = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementationOnce(() => {
      throw new Error("synthetic private detail");
    });
    await expect(getLocalOriginal(namespace, input.local_id)).rejects.toMatchObject({
      code: "READ_FAILED",
      message: "original_vault:READ_FAILED",
    });
    get.mockRestore();
    expect(await getLocalOriginal(namespace, input.local_id)).not.toBeNull();
  });

  it("scopes identical IDs/bytes to separate namespaces, and rejects a foreign/stale caller", async () => {
    const input = receipt(),
      blob = file();
    await saveLocalOriginal(namespace, input, blob);
    const other: ActiveNamespace = {
      ...namespace,
      auth_context_id: crypto.randomUUID(),
      participant_id: crypto.randomUUID(),
      binding_id: crypto.randomUUID(),
    };
    activateTestNamespace(other);
    expect(await listLocalOriginals(other)).toEqual([]);
    expect(await getLocalOriginal(other, input.local_id)).toBeNull();
    await expect(listLocalOriginals(namespace)).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
    await expect(getLocalOriginal(namespace, input.local_id)).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
    await expect(saveLocalOriginal(namespace, input, blob)).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
    await saveLocalOriginal(other, input, blob);
    await verifyLocalOriginal(other, input.local_id);
    expect(await getQueueDb(namespace).original_blobs.count()).toBe(2);
    expect(await listLocalOriginals(other)).toHaveLength(1);
    activateTestNamespace(namespace);
    expect((await listLocalOriginals(namespace))[0].verification_state).toBe("pending");
    await expect(listLocalOriginals({ ...namespace, binding_epoch: 2 })).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
  });

  it("rejects access after logout/freeze and cannot publish a hash after context switches", async () => {
    const input = receipt();
    await saveLocalOriginal(namespace, input, file());
    const result = await crypto.subtle.digest("SHA-256", await file().arrayBuffer());
    let finish!: (value: ArrayBuffer) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(() => {
      started();
      return new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      });
    });
    const work = verifyLocalOriginal(namespace, input.local_id);
    const rejected = expect(work).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
    await ready;
    installationRuntime.invalidate(namespace);
    finish(result);
    await rejected;
    await expect(listLocalOriginals(namespace)).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
    activateTestNamespace(namespace);
    expect((await listLocalOriginals(namespace))[0].verification_state).toBe("pending");
  });

  it("does not let Queue prune delete a vault original even with the same local ID", async () => {
    const input = receipt();
    await saveLocalOriginal(namespace, input, file());
    const item: QueueItem = {
      recorded_authz_version: 2,
      ...namespaceColumns(namespace),
      id: namespacedRecordId(namespace, input.local_id),
      local_id: input.local_id,
      kind: "media",
      parent_local_id: null,
      survey_id: "synthetic",
      server_id: "synthetic",
      observation_server_id: "synthetic",
      state: "synced",
      disposition: "active",
      attempts: 0,
      next_attempt_at: 0,
      last_error_category: null,
      last_error_message: null,
      label: "synthetic",
      payload: {
        mime_type: file().type,
        size_bytes: file().size,
        original_filename: null,
        device_file_time: null,
        display_order: 0,
      },
      created_at: 0,
      updated_at: 0,
    };
    await getQueueDb(namespace).queue_items.add(item);
    await getQueueDb(namespace).media_blobs.add({
      ...namespaceColumns(namespace),
      id: item.id,
      local_id: input.local_id,
      blob: file(),
      mime: "image/jpeg",
      size: file().size,
    });
    await pruneSynced(namespace);
    expect(await getQueueDb(namespace).queue_items.count()).toBe(0);
    expect(await getQueueDb(namespace).media_blobs.count()).toBe(0);
    expect(await getLocalOriginal(namespace, input.local_id)).not.toBeNull();
  });

  it("returns null for an absent ID and rejects malformed/empty/mismatched input", async () => {
    const input = receipt();
    expect(await getLocalOriginal(namespace, input.local_id)).toBeNull();
    expect(await verifyLocalOriginal(namespace, input.local_id)).toBeNull();
    expect(() => parseLocalOriginalId("foreign:record")).toThrow("INVALID_INPUT");
    for (const bad of [
      { ...input, received_at: NaN },
      { ...input, mime_type: "image/png" },
      { ...input, received_via: "unknown" as OriginalReceipt["received_via"] },
    ]) {
      await expect(saveLocalOriginal(namespace, bad, file())).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
    await expect(
      saveLocalOriginal(namespace, input, new Blob([], { type: "image/jpeg" })),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await listLocalOriginals(namespace)).toEqual([]);
  });

  it("ignores extra deserialized receipt fields rather than overriding namespace ownership", async () => {
    const input = {
      ...receipt(),
      participant_id: crypto.randomUUID(),
      installation_id: crypto.randomUUID(),
      unrelated_secret: "synthetic-not-a-secret",
    };
    const saved = await saveLocalOriginal(namespace, input, file());
    expect(saved.original.participant_id).toBe(namespace.participant_id);
    expect(saved.original.installation_id).toBe(namespace.installation_id);
    expect(saved.original).not.toHaveProperty("unrelated_secret");
    expect(await listLocalOriginals(namespace)).toHaveLength(1);
  });
});
