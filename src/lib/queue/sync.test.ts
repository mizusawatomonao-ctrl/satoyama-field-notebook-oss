import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getQueueDb as getQueueDbForNamespace,
  namespacedRecordId,
  namespaceColumns,
  type MediaPayload,
  type QueueItem,
} from "./db";
import {
  retryItem as retryItemForNamespace,
  runSync as runSyncForNamespace,
  enqueueObservationMedia as enqueueObservationMediaForNamespace,
} from "./sync";
import { MediaSyncError, mediaDiagnostic } from "../media/sync-diagnostics";
import {
  prepareMediaUpload,
  confirmMediaUpload,
  prepareImageDerivativeUpload,
  confirmImageDerivativeUpload,
} from "../field/sync-actions";
import { uploadDerivative, uploadOriginal } from "../media/upload";
import { generateImageDerivatives, ImageDerivativeError } from "../media/image-derivatives";
import { extractFromBuffer } from "../media/metadata/extract";
import { activateTestNamespace, TEST_NAMESPACE } from "./test-fixtures";

vi.mock("@/lib/field/sync-actions", () => ({
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
}));
vi.mock("@/lib/media/upload", () => ({ uploadOriginal: vi.fn(), uploadDerivative: vi.fn() }));
vi.mock("@/lib/media/image-derivatives", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media/image-derivatives")>();
  return { ...actual, generateImageDerivatives: vi.fn() };
});

activateTestNamespace();
const getQueueDb = () => getQueueDbForNamespace(TEST_NAMESPACE);
const queueKey = (id: string) => namespacedRecordId(TEST_NAMESPACE, id);
const retryItem = (id: string) => retryItemForNamespace(TEST_NAMESPACE, id);
const runSync = () => runSyncForNamespace(TEST_NAMESPACE);
const enqueueObservationMedia = (
  target: Parameters<typeof enqueueObservationMediaForNamespace>[1],
  files: Parameters<typeof enqueueObservationMediaForNamespace>[2],
  maxBytes: number,
) => enqueueObservationMediaForNamespace(TEST_NAMESPACE, target, files, maxBytes, 2);

afterEach(async () => {
  vi.restoreAllMocks();
  await getQueueDb().queue_items.clear();
  await getQueueDb().media_blobs.clear();
  vi.resetAllMocks();
});

function unsupportedGeneration() {
  vi.mocked(generateImageDerivatives).mockRejectedValue(
    new ImageDerivativeError("DECODE_FAILED", "synthetic unsupported image"),
  );
}

it.each([
  "action",
  "blob",
  "commit",
  "upload",
  "integrity_size",
  "integrity_read",
  "confirm",
  "auth",
  "extraction",
] as const)(
  "%s failure persists only a safe diagnostic and retries the identical Blob/identity/payload",
  async (failure) => {
    unsupportedGeneration();
    const db = getQueueDb();
    const blob = new Blob([new Uint8Array([7, 8, 9])], { type: "image/jpeg" });
    const extraction =
      failure === "extraction"
        ? {
            ...(await extractFromBuffer({
              buffer: new ArrayBuffer(0),
              filename: null,
              lastModified: null,
            })),
            raw_tags: { GPSProcessingMethod: "synthetic\u0000" },
          }
        : null;
    const [localId] = await enqueueObservationMedia(
      { observationId: crypto.randomUUID(), surveyId: crypto.randomUUID(), maxDisplayOrder: -1 },
      [
        {
          blob,
          mime: "image/jpeg",
          size: 3,
          name: "synthetic.jpg",
          lastModified: null,
          extraction,
        },
      ],
      100,
    );
    const before = (await db.queue_items.get(queueKey(localId)))!;
    const prepared = {
      ok: true as const,
      id: crypto.randomUUID(),
      bucket: "synthetic",
      storage_path: "synthetic.jpg",
      uploaded: false,
    };
    vi.mocked(prepareMediaUpload).mockResolvedValue(prepared);
    vi.mocked(uploadOriginal).mockResolvedValue(undefined);
    vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: prepared.id, uploaded: true });
    const privateError = new Error(
      "https://private/path.jpg?token=secret JWT EXIF GPS private database body",
    );
    const expected = {
      action: "PREPARE_ACTION:unexpected_response",
      blob: "LOCAL_BLOB_READ:idb_read_failed",
      commit: "LOCAL_COMMIT:idb_write_failed",
      upload: "DIRECT_UPLOAD:http_403",
      integrity_size: "DIRECT_UPLOAD:blob_size_mismatch",
      integrity_read: "DIRECT_UPLOAD:blob_read_failed",
      confirm: "CONFIRM_UPDATE:server_error",
      auth: "PREPARE_AUTH:session_missing",
      extraction: "PREPARE_EXTRACTION:invalid_unicode (http_400)",
    }[failure];
    if (failure === "action")
      vi.mocked(prepareMediaUpload).mockRejectedValueOnce(
        Object.assign(privateError, { __NEXT_ERROR_CODE: "E394" }),
      );
    if (failure === "extraction")
      vi.mocked(prepareMediaUpload).mockResolvedValueOnce({
        ok: false,
        category: "UNKNOWN",
        message: privateError.message,
        diagnostic: mediaDiagnostic("PREPARE_EXTRACTION", { code: "22P05", status: 400 }),
      });
    if (failure === "blob") vi.spyOn(db.media_blobs, "get").mockRejectedValueOnce(privateError);
    // Fail after markSynced is written within the final transaction: rollback must restore both stores.
    if (failure === "commit")
      vi.spyOn(db.media_blobs, "delete").mockRejectedValueOnce(privateError);
    if (failure === "upload")
      vi.mocked(uploadOriginal).mockRejectedValueOnce(
        new MediaSyncError(
          mediaDiagnostic("DIRECT_UPLOAD", { statusCode: "403", message: privateError.message }),
        ),
      );
    if (failure === "integrity_size" || failure === "integrity_read")
      vi.mocked(uploadOriginal).mockRejectedValueOnce(
        new MediaSyncError(
          mediaDiagnostic(
            "DIRECT_UPLOAD",
            undefined,
            failure === "integrity_size" ? "blob_size_mismatch" : "blob_read_failed",
          ),
        ),
      );
    if (failure === "confirm")
      vi.mocked(confirmMediaUpload).mockResolvedValueOnce({
        ok: false,
        category: "UNKNOWN",
        message: privateError.message,
        diagnostic: { stage: "CONFIRM_UPDATE", code: "server_error" },
      });
    if (failure === "auth")
      vi.mocked(prepareMediaUpload).mockResolvedValueOnce({
        ok: false,
        category: "AUTHENTICATION",
        message: privateError.message,
        diagnostic: { stage: "PREPARE_AUTH", code: "session_missing" },
      });
    await runSync();
    const failed = (await db.queue_items.get(queueKey(localId)))!;
    expect(failed.state).toBe("failed");
    expect(failed.last_error_message).toBe(
      `${failure === "commit" ? "派生画像の送信に失敗しました" : "送信に失敗しました"} [${expected}]`,
    );
    expect(failed.payload).toMatchObject(before.payload);
    expect(failed.local_id).toBe(localId);
    expect(await (await db.media_blobs.get(queueKey(localId)))!.blob.arrayBuffer()).toEqual(
      await blob.arrayBuffer(),
    );
    expect(await db.queue_items.count()).toBe(1);
    if (failure === "extraction") {
      expect(uploadOriginal).not.toHaveBeenCalled();
      expect(prepareMediaUpload).toHaveBeenCalledWith(
        expect.objectContaining({ client_sync_id: localId, extraction }),
      );
    }
    vi.mocked(uploadOriginal).mockImplementation(
      async (_namespace, _token, _local, _media, _target, persisted) => {
        expect(await persisted.arrayBuffer()).toEqual(await blob.arrayBuffer());
      },
    );
    await retryItem(localId);
    await runSync();
    const after = (await db.queue_items.get(queueKey(localId)))!;
    expect(after.state).toBe("synced");
    expect(after.local_id).toBe(localId);
    expect(after.payload).toEqual({
      ...before.payload,
      derivative: { state: "unsupported", completed_kinds: [] },
    });
    expect(after.server_id).toBe(prepared.id);
    expect(prepareMediaUpload).toHaveBeenLastCalledWith(
      expect.objectContaining({ client_sync_id: localId }),
    );
    expect(await db.media_blobs.get(queueKey(localId))).toBeUndefined();
    expect(await db.queue_items.count()).toBe(1);
  },
);

describe("isolated media adapter retry (mocked server, explicit v2 scheduling provenance)", () => {
  it("normalizes only the outbound copy, keeps persisted evidence and bytes across failure, then syncs with the same identity", async () => {
    unsupportedGeneration();
    const db = getQueueDb();
    const localId = crypto.randomUUID();
    const observationId = crypto.randomUUID();
    const serverId = crypto.randomUUID();
    const extraction = {
      ...(await extractFromBuffer({
        buffer: new ArrayBuffer(0),
        filename: null,
        lastModified: null,
      })),
      exif_width: 0,
      exif_height: -1,
      raw_tags: { PixelXDimension: "0", PixelYDimension: "-1" },
    };
    const payload: MediaPayload = {
      mime_type: "image/jpeg",
      size_bytes: 3,
      original_filename: "synthetic.jpg",
      device_file_time: null,
      display_order: 0,
      extraction,
    };
    const item: QueueItem = {
      recorded_authz_version: 2,
      ...namespaceColumns(TEST_NAMESPACE),
      id: queueKey(localId),
      local_id: localId,
      kind: "media",
      parent_local_id: null,
      survey_id: crypto.randomUUID(),
      server_id: null,
      observation_server_id: observationId,
      state: "failed",
      disposition: "active",
      attempts: 1,
      next_attempt_at: Date.now() + 60_000,
      last_error_category: "VALIDATION",
      last_error_message: "synthetic legacy dimension failure",
      label: "synthetic",
      payload,
      created_at: Date.now(),
      updated_at: Date.now(),
    };
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
    await db.queue_items.add(item);
    await db.media_blobs.add({
      ...namespaceColumns(TEST_NAMESPACE),
      id: queueKey(localId),
      local_id: localId,
      blob,
      mime: "image/jpeg",
      size: 3,
    });
    vi.mocked(prepareMediaUpload).mockResolvedValue({
      ok: true,
      id: serverId,
      bucket: "synthetic",
      storage_path: "synthetic.jpg",
      uploaded: false,
    });
    vi.mocked(uploadOriginal).mockImplementation(
      async (_namespace, _token, _local, _media, _target, outgoingBlob) => {
        expect(await outgoingBlob.arrayBuffer()).toEqual(await blob.arrayBuffer());
        expect((await db.queue_items.get(queueKey(localId)))?.payload).toEqual(payload);
        throw new Error("storage: synthetic interruption after preparation");
      },
    );
    await retryItem(localId);
    await runSync();
    expect(prepareMediaUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        client_sync_id: localId,
        observation_id: observationId,
        extraction: { ...extraction, exif_width: null, exif_height: null },
      }),
    );
    const failed = (await db.queue_items.get(queueKey(localId)))!;
    expect(failed.state).toBe("failed");
    expect(failed.last_error_category).toBe("STORAGE");
    expect(failed.payload).toEqual(payload);
    expect(await (await db.media_blobs.get(queueKey(localId)))!.blob.arrayBuffer()).toEqual(
      await blob.arrayBuffer(),
    );
    expect(await db.queue_items.count()).toBe(1);

    vi.mocked(uploadOriginal).mockResolvedValue(undefined);
    vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: serverId, uploaded: true });
    await retryItem(localId);
    await runSync();
    const synced = (await db.queue_items.get(queueKey(localId)))!;
    expect(synced.state).toBe("synced");
    expect(synced.local_id).toBe(localId);
    expect(synced.payload).toEqual({
      ...payload,
      derivative: { state: "unsupported", completed_kinds: [] },
    });
    expect(synced.server_id).toBe(serverId);
    expect(prepareMediaUpload).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ client_sync_id: localId }),
    );
    // Existing success cleanup still removes the local Blob only after confirmation.
    expect(await db.media_blobs.get(queueKey(localId))).toBeUndefined();
    expect(await db.queue_items.count()).toBe(1);
  });
});

describe("image derivative queue integration", () => {
  async function queuedImage(mime = "image/jpeg") {
    const db = getQueueDb();
    const blob = new Blob(["original"], { type: mime });
    const observationId = crypto.randomUUID();
    const [localId] = await enqueueObservationMedia(
      { observationId, surveyId: crypto.randomUUID(), maxDisplayOrder: -1 },
      [{ blob, mime, size: blob.size, name: "field-photo", lastModified: null }],
      100,
    );
    const mediaId = crypto.randomUUID();
    vi.mocked(prepareMediaUpload).mockResolvedValue({
      ok: true,
      id: mediaId,
      bucket: "media",
      storage_path: "original.jpg",
      uploaded: false,
    });
    vi.mocked(uploadOriginal).mockResolvedValue(undefined);
    vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: mediaId, uploaded: true });
    return { db, blob, localId, mediaId, observationId };
  }

  function generatedPair() {
    const previewBlob = new Blob(["preview"], { type: "image/webp" });
    const thumbnailBlob = new Blob(["thumb"], { type: "image/webp" });
    vi.mocked(generateImageDerivatives).mockResolvedValue([
      {
        kind: "preview",
        profileVersion: 1,
        blob: previewBlob,
        mimeType: "image/webp",
        width: 1200,
        height: 800,
        byteSize: previewBlob.size,
      },
      {
        kind: "thumbnail",
        profileVersion: 1,
        blob: thumbnailBlob,
        mimeType: "image/webp",
        width: 480,
        height: 320,
        byteSize: thumbnailBlob.size,
      },
    ]);
    vi.mocked(prepareImageDerivativeUpload).mockImplementation(async (input) => ({
      ok: true,
      bucket: "media",
      storage_path: `deterministic/${(input as { kind: string }).kind}.webp`,
      uploaded: false,
      registered: false,
    }));
    vi.mocked(confirmImageDerivativeUpload).mockResolvedValue({ ok: true, registered: true });
  }

  it("uploads, verifies/registers sequential derivatives, then releases the source Blob", async () => {
    const { db, blob, localId } = await queuedImage();
    generatedPair();
    await runSync();
    expect(generateImageDerivatives).toHaveBeenCalledWith(blob);
    expect(uploadDerivative).toHaveBeenCalledTimes(2);
    expect(confirmImageDerivativeUpload).toHaveBeenCalledTimes(2);
    expect((await db.queue_items.get(queueKey(localId)))?.payload).toMatchObject({
      derivative: { state: "complete", completed_kinds: ["preview", "thumbnail"] },
    });
    expect((await db.queue_items.get(queueKey(localId)))?.state).toBe("synced");
    expect(await db.media_blobs.get(queueKey(localId))).toBeUndefined();
  });

  it("retains the Blob after transient derivative upload failure and reconciles without overwrite", async () => {
    const { db, localId, mediaId } = await queuedImage();
    generatedPair();
    vi.mocked(uploadDerivative).mockRejectedValueOnce(new Error("temporary network failure"));
    await runSync();
    expect((await db.queue_items.get(queueKey(localId)))?.state).toBe("failed");
    expect((await db.queue_items.get(queueKey(localId)))?.server_id).not.toBeNull();
    expect(await db.media_blobs.get(queueKey(localId))).toBeDefined();

    vi.mocked(prepareImageDerivativeUpload).mockResolvedValue({
      ok: true,
      bucket: "media",
      storage_path: "deterministic/reconciled.webp",
      uploaded: true,
      registered: true,
    });
    vi.mocked(prepareMediaUpload).mockResolvedValueOnce({
      ok: true,
      id: mediaId,
      bucket: "media",
      storage_path: "original.jpg",
      uploaded: true,
    });
    await retryItem(localId);
    await runSync();
    expect(uploadDerivative).toHaveBeenCalledTimes(1);
    expect(uploadOriginal).toHaveBeenCalledTimes(1);
    expect((await db.queue_items.get(queueKey(localId)))?.state).toBe("synced");
    expect(await db.media_blobs.get(queueKey(localId))).toBeUndefined();
  });

  it("retains the Blob when derivative DB registration is interrupted", async () => {
    const { db, localId } = await queuedImage();
    generatedPair();
    vi.mocked(confirmImageDerivativeUpload).mockResolvedValueOnce({
      ok: false,
      category: "UNKNOWN",
      message: "interrupted",
    });
    await runSync();
    expect((await db.queue_items.get(queueKey(localId)))?.state).toBe("failed");
    expect(await db.media_blobs.get(queueKey(localId))).toBeDefined();
  });

  it("reports derivative preparation validation without mislabeling the Blob read", async () => {
    const { db, localId } = await queuedImage();
    generatedPair();
    vi.mocked(prepareImageDerivativeUpload).mockResolvedValueOnce({
      ok: false,
      category: "VALIDATION",
      message: "invalid derivative input",
    });

    await runSync();

    const failed = (await db.queue_items.get(queueKey(localId)))!;
    expect(failed.state).toBe("failed");
    expect(failed.last_error_category).toBe("VALIDATION");
    expect(failed.last_error_message).toBe(
      "派生画像の送信に失敗しました [DERIVATIVE_PREPARE:validation_error]",
    );
    expect(await db.media_blobs.get(queueKey(localId))).toBeDefined();
    expect(uploadDerivative).not.toHaveBeenCalled();
  });

  it("does not start derivatives when original upload fails", async () => {
    const { db, localId } = await queuedImage();
    generatedPair();
    vi.mocked(uploadOriginal).mockRejectedValueOnce(new Error("original failed"));
    await runSync();
    expect(generateImageDerivatives).not.toHaveBeenCalled();
    expect(await db.media_blobs.get(queueKey(localId))).toBeDefined();
  });

  it("treats browser decode failure as terminal without invalidating the original", async () => {
    const { db, localId } = await queuedImage("image/heic");
    unsupportedGeneration();
    await runSync();
    expect((await db.queue_items.get(queueKey(localId)))?.payload).toMatchObject({
      derivative: { state: "unsupported" },
    });
    expect((await db.queue_items.get(queueKey(localId)))?.state).toBe("synced");
    expect(await db.media_blobs.get(queueKey(localId))).toBeUndefined();
  });

  it("never invokes image generation for a video original", async () => {
    const { db, localId } = await queuedImage("video/mp4");
    await runSync();
    expect(generateImageDerivatives).not.toHaveBeenCalled();
    expect((await db.queue_items.get(queueKey(localId)))?.payload).toMatchObject({
      derivative: { state: "not_applicable" },
    });
  });
});
