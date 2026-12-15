import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { closeQueueDatabasesForTests, getQueueDb, type ActiveNamespace } from "@/lib/queue/db";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { extractPhotoMetadata } from "@/lib/media/metadata/extract";
import { generateImageDerivatives } from "@/lib/media/image-derivatives";
import { getLocalOriginal, saveLocalOriginal } from "./vault";
import { receiveCameraFile, saveCameraFile } from "./camera-intake";

vi.mock("@/lib/media/metadata/extract", () => ({ extractPhotoMetadata: vi.fn() }));
vi.mock("@/lib/media/image-derivatives", () => ({ generateImageDerivatives: vi.fn() }));
let namespace: ActiveNamespace;
const file = (mime = "image/jpeg", bytes = "synthetic bytes") =>
  new File([bytes], "synthetic.jpg", { type: mime, lastModified: 1 });
beforeEach(() => {
  namespace = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(namespace);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await getQueueDb(namespace).delete();
  closeQueueDatabasesForTests();
});

it("issues an immutable receipt/retained File once, commits exact bytes without extraction/hash/thumbnail/network/Queue", async () => {
  const input = file(),
    read = vi.spyOn(input, "arrayBuffer"),
    hash = vi.spyOn(crypto.subtle, "digest"),
    network = vi.spyOn(globalThis, "fetch");
  const handle = receiveCameraFile(namespace, input);
  expect(handle.file).toBe(input);
  expect(Object.isFrozen(handle)).toBe(true);
  expect(Object.isFrozen(handle.receipt)).toBe(true);
  expect(await getLocalOriginal(namespace, handle.receipt.local_id)).toBeNull();
  const first = await saveCameraFile(handle);
  expect(first.created).toBe(true);
  expect(first.original).toMatchObject({ ...handle.receipt, auth_kind: namespace.auth_kind });
  expect(read).not.toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
  expect(extractPhotoMetadata).not.toHaveBeenCalled();
  expect(generateImageDerivatives).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
  const retry = await saveCameraFile(handle);
  expect(retry).toEqual({ original: first.original, created: false });
  expect(await (await getLocalOriginal(namespace, handle.receipt.local_id))!.blob.text()).toBe(
    "synthetic bytes",
  );
  const db = getQueueDb(namespace);
  expect(await db.original_blobs.count()).toBe(1);
  expect(await db.observation_drafts.count()).toBe(0);
  expect(await db.queue_items.count()).toBe(0);
  expect(await db.media_blobs.count()).toBe(0);
});

it.each(["", "image/unknown", "image/svg+xml", "video/mp4", "text/plain"])(
  "rejects unsupported/unknown MIME %j without a receipt or saved row",
  async (mime) => {
    expect(() => receiveCameraFile(namespace, file(mime))).toThrow("INVALID_INPUT");
    expect(await getQueueDb(namespace).local_originals.count()).toBe(0);
  },
);
it("rejects non-File/empty inputs and forged handles", async () => {
  expect(() =>
    receiveCameraFile(namespace, new Blob(["synthetic"], { type: "image/jpeg" }) as File),
  ).toThrow("INVALID_INPUT");
  expect(() => receiveCameraFile(namespace, file("image/jpeg", ""))).toThrow("INVALID_INPUT");
  const handle = receiveCameraFile(namespace, file());
  await expect(saveCameraFile({ ...handle })).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
it.each(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"])(
  "preserves supported declared MIME %s without decoding",
  async (mime) => {
    expect(
      (await saveCameraFile(receiveCameraFile(namespace, file(mime)))).original.mime_type,
    ).toBe(mime);
  },
);

it("rolls back receipt on capacity failure, then retries with the exact same handle", async () => {
  const handle = receiveCameraFile(namespace, file()),
    table = IDBObjectStore.prototype,
    add = table.add;
  vi.spyOn(table, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof add>
  ) {
    if (this.name === "original_blobs") throw new DOMException("synthetic", "QuotaExceededError");
    return add.apply(this, args);
  });
  await expect(saveCameraFile(handle)).rejects.toMatchObject({ code: "CAPACITY" });
  vi.restoreAllMocks();
  expect(await getQueueDb(namespace).local_originals.count()).toBe(0);
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(0);
  expect((await saveCameraFile(handle)).original.local_id).toBe(handle.receipt.local_id);
});

it("preserves the original on a same-receipt, same-size different-byte conflict", async () => {
  const handle = receiveCameraFile(namespace, file());
  await saveCameraFile(handle);
  await expect(
    saveLocalOriginal(namespace, handle.receipt, file("image/jpeg", "different bytes")),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await (await getLocalOriginal(namespace, handle.receipt.local_id))!.blob.text()).toBe(
    "synthetic bytes",
  );
});

it("rejects stale handles even if the same full binding later becomes active again", async () => {
  const handle = receiveCameraFile(namespace, file());
  installationRuntime.invalidate(namespace);
  activateTestNamespace(namespace);
  await expect(saveCameraFile(handle)).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(await getQueueDb(namespace).local_originals.count()).toBe(0);
});
