import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getQueueDb, namespacedRecordId, type ObservationPayload } from "./db";
import { enqueueObservation, pruneSynced, retryItem, runSync } from "./sync";
import {
  queueSurveyVersion,
  syncObservation,
  prepareMediaUpload,
  confirmMediaUpload,
} from "../field/sync-actions";
import { activateTestNamespace, TEST_NAMESPACE as namespace } from "./test-fixtures";
import { TEST_DELETE_REPLAY_MESSAGE } from "../test-delete/contract";
vi.mock("@/lib/field/sync-actions", () => ({
  queueSurveyVersion: vi.fn(),
  syncObservation: vi.fn(),
  prepareMediaUpload: vi.fn(),
  confirmMediaUpload: vi.fn(),
  prepareImageDerivativeUpload: vi.fn(),
  confirmImageDerivativeUpload: vi.fn(),
}));
vi.mock("@/lib/media/upload", () => ({ uploadOriginal: vi.fn(), uploadDerivative: vi.fn() }));
activateTestNamespace();
const db = getQueueDb(namespace);
const payload: ObservationPayload = {
  survey_id: crypto.randomUUID(),
  location_id: null,
  observed_at: "2026-10-24T10:00",
  observed_at_source: "manual",
  current_vernacular_name: "retained",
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
const original = new Blob(["unchanged original"], { type: "video/mp4" });
afterEach(async () => {
  await db.queue_items.clear();
  await db.media_blobs.clear();
  vi.resetAllMocks();
});
describe("G0 Queue: retain before any receipt/upload success branch", () => {
  it("retains original bytes and IDs after a delete tombstone refusal without automatic replay", async () => {
    vi.mocked(queueSurveyVersion).mockResolvedValue(2);
    vi.mocked(syncObservation).mockResolvedValue({
      ok: false,
      category: "VALIDATION",
      message: TEST_DELETE_REPLAY_MESSAGE,
    });
    const queued = await enqueueObservation(
      namespace,
      payload,
      [
        {
          blob: original,
          mime: original.type,
          size: original.size,
          name: "original.mp4",
          lastModified: null,
        },
      ],
      10000,
      2,
    );
    const before = await db.media_blobs.toArray();
    await runSync(namespace);
    await runSync(namespace);
    const row = await db.queue_items.get(namespacedRecordId(namespace, queued.observationLocalId));
    expect(row?.state).toBe("failed");
    expect(row?.last_error_category).toBe("READ_ONLY");
    expect(row?.last_error_message).toBe(TEST_DELETE_REPLAY_MESSAGE);
    expect(syncObservation).toHaveBeenCalledTimes(1);
    expect(await db.media_blobs.toArray()).toEqual(before);
    await pruneSynced(namespace);
    expect(await db.media_blobs.toArray()).toEqual(before);
  });
  it.each([1, null, "timeout"] as const)(
    "holds %s without upload, false synced, ID change, prune or automatic retry",
    async (version) => {
      if (version === "timeout")
        vi.mocked(queueSurveyVersion).mockRejectedValue(new Error("network timeout"));
      else vi.mocked(queueSurveyVersion).mockResolvedValue(version);
      vi.mocked(syncObservation).mockResolvedValue({
        ok: true,
        id: crypto.randomUUID(),
        created: false,
      });
      vi.mocked(confirmMediaUpload).mockResolvedValue({
        ok: true,
        id: crypto.randomUUID(),
        uploaded: true,
      });
      const result = await enqueueObservation(
        namespace,
        payload,
        [
          {
            blob: original,
            mime: original.type,
            size: original.size,
            name: "original.mp4",
            lastModified: null,
          },
        ],
        10000,
        2,
      );
      const before = await db.queue_items.toArray();
      await runSync(namespace);
      await runSync(namespace);
      expect(queueSurveyVersion).toHaveBeenCalledTimes(1);
      expect(syncObservation).not.toHaveBeenCalled();
      expect(prepareMediaUpload).not.toHaveBeenCalled();
      expect(confirmMediaUpload).not.toHaveBeenCalled();
      const after = await db.queue_items.toArray();
      expect(after.map((row) => row.local_id).sort()).toEqual(
        before.map((row) => row.local_id).sort(),
      );
      expect(after.every((row) => row.state === "failed" && !row.server_id)).toBe(true);
      expect(
        after.every(
          (row) => row.last_error_category === (version === 1 ? "READ_ONLY" : "TARGET_UNVERIFIED"),
        ),
      ).toBe(true);
      await pruneSynced(namespace, 0);
      const retained = await db.media_blobs.get(
        namespacedRecordId(namespace, result.mediaLocalIds[0]),
      );
      expect(await retained!.blob.text()).toBe(await original.text());
      if (version === 1) {
        await retryItem(namespace, result.observationLocalId);
        await runSync(namespace);
        expect(syncObservation).not.toHaveBeenCalled();
      }
    },
  );
  it("continues the existing v2 Observation queue", async () => {
    vi.mocked(queueSurveyVersion).mockResolvedValue(2);
    const serverId = crypto.randomUUID();
    vi.mocked(syncObservation).mockResolvedValue({ ok: true, id: serverId, created: true });
    const result = await enqueueObservation(namespace, payload, [], 10000, 2);
    await runSync(namespace);
    expect(
      (await db.queue_items.get(namespacedRecordId(namespace, result.observationLocalId)))
        ?.server_id,
    ).toBe(serverId);
  });
  it("never adopts an old unknown Queue after the same Survey ID becomes v2", async () => {
    vi.mocked(queueSurveyVersion).mockResolvedValue(2);
    const queued = await enqueueObservation(namespace, payload, [], 10000);
    await db.queue_items.update(namespacedRecordId(namespace, queued.observationLocalId), {
      recorded_authz_version: undefined,
    });
    await runSync(namespace);
    expect(syncObservation).not.toHaveBeenCalled();
    expect(
      (await db.queue_items.get(namespacedRecordId(namespace, queued.observationLocalId)))
        ?.last_error_category,
    ).toBe("TARGET_UNVERIFIED");
    await db.queue_items.update(namespacedRecordId(namespace, queued.observationLocalId), {
      state: "synced",
      server_id: crypto.randomUUID(),
      updated_at: 1,
      last_error_category: null,
      last_error_message: null,
    });
    await pruneSynced(namespace, 0);
    expect(
      await db.queue_items.get(namespacedRecordId(namespace, queued.observationLocalId)),
    ).toBeDefined();
  });
});
