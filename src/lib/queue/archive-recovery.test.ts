import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { getQueueDb, namespacedRecordId, type ObservationPayload } from "./db";
import { enqueueObservation, enqueueObservationMedia, retryItem, runSync } from "./sync";
import {
  syncObservation,
  prepareMediaUpload,
  confirmMediaUpload,
  prepareImageDerivativeUpload,
  confirmImageDerivativeUpload,
} from "../field/sync-actions";
import { uploadOriginal, uploadDerivative } from "../media/upload";
import { generateImageDerivatives } from "../media/image-derivatives";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "../media/derivatives";
import { ARCHIVED_WRITE_MESSAGE } from "../field/archive-recovery";
import { activateTestNamespace, TEST_NAMESPACE as ns } from "./test-fixtures";

vi.mock("@/lib/field/sync-actions", () => ({
  queueSurveyVersion: vi.fn(async () => 2 as const),
  syncObservation: vi.fn(),
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
}));
vi.mock("@/lib/media/upload", () => ({ uploadOriginal: vi.fn(), uploadDerivative: vi.fn() }));
vi.mock("@/lib/media/image-derivatives", async (original) => ({
  ...(await original<typeof import("../media/image-derivatives")>()),
  generateImageDerivatives: vi.fn(),
}));
activateTestNamespace();
const db = getQueueDb(ns);
const key = (id: string) => namespacedRecordId(ns, id);
const blocked = {
  ok: false as const,
  category: "VALIDATION" as const,
  message: ARCHIVED_WRITE_MESSAGE,
};
const blob = new Blob(["retained local evidence"], { type: "video/mp4" });
const file = { blob, mime: blob.type, size: blob.size, name: "synthetic.mp4", lastModified: null };
const payload: ObservationPayload = {
  survey_id: crypto.randomUUID(),
  location_id: null,
  observed_at: "2026-10-06T10:00",
  observed_at_source: "manual",
  current_vernacular_name: "Synthetic",
  current_scientific_name: null,
  taxonomic_group: null,
  presence: "present",
  count_value: null,
  count_basis: "not_counted",
  abundance_text: null,
  identification_status: "unidentified",
  location_visibility: "exact",
  notes: null,
};
afterEach(async () => {
  await db.queue_items.clear();
  await db.media_blobs.clear();
  vi.resetAllMocks();
});

it("archived Survey failure keeps queued Observation, children and Blob; restore retries with identical identities", async () => {
  const queued = await enqueueObservation(ns, payload, [file], 1000, 2);
  const before = await db.queue_items.get(key(queued.observationLocalId));
  vi.mocked(syncObservation).mockResolvedValue(blocked);
  await runSync(ns);
  expect(await db.queue_items.get(key(queued.observationLocalId))).toMatchObject({
    payload: before!.payload,
    local_id: before!.local_id,
    survey_id: before!.survey_id,
    state: "failed",
    last_error_category: "VALIDATION",
    last_error_message: ARCHIVED_WRITE_MESSAGE,
    attempts: 1,
  });
  expect(await db.queue_items.get(key(queued.mediaLocalIds[0]))).toHaveProperty("state", "pending");
  expect(await (await db.media_blobs.get(key(queued.mediaLocalIds[0])))!.blob.text()).toBe(
    await blob.text(),
  );
  expect(prepareMediaUpload).not.toHaveBeenCalled();
  expect(uploadOriginal).not.toHaveBeenCalled();
  const serverId = crypto.randomUUID();
  const mediaId = crypto.randomUUID();
  vi.mocked(syncObservation).mockResolvedValue({ ok: true, id: serverId, created: true });
  vi.mocked(prepareMediaUpload).mockResolvedValue({
    ok: true,
    id: mediaId,
    bucket: "media",
    storage_path: "synthetic",
    uploaded: false,
  });
  vi.mocked(uploadOriginal).mockResolvedValue(undefined);
  vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: mediaId, uploaded: true });
  await retryItem(ns, queued.observationLocalId);
  await runSync(ns);
  expect(vi.mocked(syncObservation).mock.calls[0]).toEqual(
    vi.mocked(syncObservation).mock.calls[1],
  );
  expect(await db.queue_items.get(key(queued.observationLocalId))).toMatchObject({
    state: "synced",
    local_id: queued.observationLocalId,
    server_id: serverId,
  });
  expect(await db.queue_items.get(key(queued.mediaLocalIds[0]))).toMatchObject({
    state: "synced",
    local_id: queued.mediaLocalIds[0],
    server_id: mediaId,
  });
});

it.each(["prepare", "confirm", "derivative_prepare", "derivative_confirm"] as const)(
  "archive at %s retains Blob/checkpoint and retries the same media identities",
  async (stage) => {
    const image = stage.startsWith("derivative");
    const mediaFile = image
      ? { ...file, blob: new Blob(["image"], { type: "image/jpeg" }), mime: "image/jpeg", size: 5 }
      : file;
    const target = {
      observationId: crypto.randomUUID(),
      surveyId: crypto.randomUUID(),
      maxDisplayOrder: -1,
    };
    const [id] = await enqueueObservationMedia(ns, target, [mediaFile], 1000, 2);
    const before = (await db.queue_items.get(key(id)))!;
    const prepared = {
      ok: true as const,
      id: crypto.randomUUID(),
      bucket: "media",
      storage_path: "synthetic",
      uploaded: false,
    };
    vi.mocked(prepareMediaUpload).mockResolvedValue(prepared);
    vi.mocked(confirmMediaUpload).mockResolvedValue({ ok: true, id: prepared.id, uploaded: true });
    vi.mocked(uploadOriginal).mockResolvedValue(undefined);
    vi.mocked(uploadDerivative).mockResolvedValue(undefined);
    vi.mocked(generateImageDerivatives).mockResolvedValue([
      {
        kind: "preview",
        profileVersion: IMAGE_DERIVATIVE_PROFILE_VERSION,
        mimeType: "image/webp",
        width: 2,
        height: 2,
        byteSize: 2,
        blob: new Blob(["ok"]),
      },
    ]);
    vi.mocked(prepareImageDerivativeUpload).mockResolvedValue({
      ok: true,
      bucket: "media",
      storage_path: "derivative",
      uploaded: false,
      registered: false,
    });
    vi.mocked(confirmImageDerivativeUpload).mockResolvedValue({ ok: true, registered: true });
    const action = {
      prepare: prepareMediaUpload,
      confirm: confirmMediaUpload,
      derivative_prepare: prepareImageDerivativeUpload,
      derivative_confirm: confirmImageDerivativeUpload,
    }[stage];
    vi.mocked(action).mockResolvedValueOnce(blocked);
    await runSync(ns);
    const failed = (await db.queue_items.get(key(id)))!;
    expect(failed.state).toBe("failed");
    expect(failed.last_error_message).toContain(ARCHIVED_WRITE_MESSAGE);
    expect(failed.local_id).toBe(id);
    expect(failed.payload).toMatchObject(before.payload);
    expect(await (await db.media_blobs.get(key(id)))!.blob.text()).toBe(
      await mediaFile.blob.text(),
    );
    if (stage === "prepare") expect(uploadOriginal).not.toHaveBeenCalled();
    // Restore: existing original identities resume; already uploaded bytes need no new upload.
    if (image) vi.mocked(prepareMediaUpload).mockResolvedValue({ ...prepared, uploaded: true });
    await retryItem(ns, id);
    await runSync(ns);
    expect(await db.queue_items.get(key(id))).toMatchObject({
      state: "synced",
      local_id: id,
      server_id: prepared.id,
    });
    expect(vi.mocked(prepareMediaUpload).mock.calls[0]).toEqual(
      vi.mocked(prepareMediaUpload).mock.calls[1],
    );
    expect(await db.media_blobs.get(key(id))).toBeUndefined();
  },
);
