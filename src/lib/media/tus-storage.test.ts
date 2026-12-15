import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { getQueueDb, type ActiveNamespace } from "@/lib/queue/db";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import { installationRuntime } from "@/lib/installation/runtime";
import { NamespacedTusUrlStorage, tusFingerprint } from "./tus-storage";

const OTHER: ActiveNamespace = Object.freeze({
  ...TEST_NAMESPACE,
  auth_context_id: "00000000-0000-4000-8000-000000000402",
  participant_id: "00000000-0000-4000-8000-000000000403",
  binding_id: "00000000-0000-4000-8000-000000000404",
});

afterEach(async () => {
  await getQueueDb(TEST_NAMESPACE).tus_resume.clear();
});

describe("namespaced TUS resume storage", () => {
  it("makes fingerprints differ across auth contexts and media reservations", () => {
    const a = tusFingerprint(TEST_NAMESPACE, "media-a", "v1", "media", "same.jpg", 10);
    const b = tusFingerprint(OTHER, "media-a", "v1", "media", "same.jpg", 10);
    const c = tusFingerprint(TEST_NAMESPACE, "media-b", "v1", "media", "same.jpg", 10);
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  it("never reveals A's bearer-like upload handle to B", async () => {
    activateTestNamespace(TEST_NAMESPACE);
    const fingerprintA = tusFingerprint(TEST_NAMESPACE, "media-a", "v1", "media", "same.jpg", 10);
    const fingerprintB = tusFingerprint(OTHER, "media-a", "v1", "media", "same.jpg", 10);
    const storageA = new NamespacedTusUrlStorage(TEST_NAMESPACE, "local-a");
    await storageA.addUpload(fingerprintA, {
      size: 10,
      metadata: { objectName: "same.jpg" },
      creationTime: new Date(0).toISOString(),
      uploadUrl: "https://secret.invalid/A",
      parallelUploadUrls: null,
    });

    expect(await storageA.findUploadsByFingerprint(fingerprintA)).toHaveLength(1);
    activateTestNamespace(OTHER);
    const storageB = new NamespacedTusUrlStorage(OTHER, "local-a");
    await expect(storageA.findAllUploads()).rejects.toThrow("tus_context_changed");
    expect(await storageB.findUploadsByFingerprint(fingerprintA)).toEqual([]);
    expect(await storageB.findUploadsByFingerprint(fingerprintB)).toEqual([]);
    expect(await storageB.findAllUploads()).toEqual([]);
  });

  it("late TUS callbacks cannot add/remove state after generation invalidation, even after reactivation", async () => {
    activateTestNamespace();
    const storage = new NamespacedTusUrlStorage(TEST_NAMESPACE, "local-a");
    const upload = {
      size: 10,
      metadata: {},
      creationTime: "synthetic",
      uploadUrl: "https://secret.invalid/A",
      parallelUploadUrls: null,
    };
    const id = await storage.addUpload("fingerprint", upload);
    installationRuntime.invalidate(TEST_NAMESPACE);
    activateTestNamespace();
    await expect(storage.addUpload("fingerprint", upload)).rejects.toThrow("tus_context_changed");
    await expect(storage.removeUpload(id)).rejects.toThrow("tus_context_changed");
    expect(await getQueueDb(TEST_NAMESPACE).tus_resume.count()).toBe(1);
  });
});
