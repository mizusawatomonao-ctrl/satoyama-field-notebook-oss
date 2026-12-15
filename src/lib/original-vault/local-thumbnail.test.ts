import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import { closeQueueDatabasesForTests, getQueueDb, type ActiveNamespace } from "@/lib/queue/db";
import { generateLocalPhotoThumbnail } from "@/lib/media/image-derivatives";
import { receiveV2Original, saveV2Original } from "./v2-intake";
import { readLocalThumbnail, thumbnailSource } from "./local-thumbnail";
import type { LocalOriginal } from "./types";

vi.mock("@/lib/media/image-derivatives", () => ({ generateLocalPhotoThumbnail: vi.fn() }));
let owner: ActiveNamespace, original: LocalOriginal;
const thumbnail = new Blob(["transient thumbnail"], { type: "image/jpeg" });
const db = () => getQueueDb(owner);
const snapshot = () =>
  Promise.all(
    db().tables.map(async (table) => ({ name: table.name, values: await table.toArray() })),
  );
beforeEach(async () => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
  vi.mocked(generateLocalPhotoThumbnail).mockReset().mockResolvedValue(thumbnail);
  original = await saveV2Original(
    receiveV2Original(
      owner,
      new File(["immutable received JPEG bytes"], "synthetic.jpg", {
        type: "image/jpeg",
        lastModified: 3,
      }),
      "capture_input",
    ),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db().delete();
  closeQueueDatabasesForTests();
});

it("persists one display thumbnail and reuses it without changing the original bytes", async () => {
  const before = await snapshot();
  const bytes = await (await db().original_blobs.get(original.id))!.blob.arrayBuffer();
  expect(await readLocalThumbnail(owner, thumbnailSource(original), () => true)).toBe(thumbnail);
  expect(generateLocalPhotoThumbnail).toHaveBeenCalledOnce();
  const [source] = vi.mocked(generateLocalPhotoThumbnail).mock.calls[0];
  expect(await source.arrayBuffer()).toEqual(bytes);
  const after = await snapshot();
  expect(after.filter((table) => table.name !== "original_blobs")).toEqual(
    before.filter((table) => table.name !== "original_blobs"),
  );
  const saved = (await db().original_blobs.get(original.id))!;
  expect(await saved.blob.arrayBuffer()).toEqual(bytes);
  expect(saved.thumbnail?.sourceSha256).toBe(original.checksum_sha256);
  expect(await (await readLocalThumbnail(owner, original, () => true)).text()).toBe(
    await thumbnail.text(),
  );
  expect(generateLocalPhotoThumbnail).toHaveBeenCalledOnce();
});

it.each(["pending", "receipt", "checksum", "missing"])(
  "refuses %s evidence before decoding, without repairing or writing original records",
  async (fault) => {
    if (fault === "pending")
      await db().local_originals.update(original.id, { verification_state: "pending" });
    if (fault === "checksum")
      await db().original_blobs.update(original.id, {
        blob: new Blob([new Uint8Array(original.size_bytes).fill(9)], { type: "image/jpeg" }),
      });
    if (fault === "missing") await db().original_blobs.delete(original.id);
    const before = await snapshot();
    await expect(
      readLocalThumbnail(
        owner,
        fault === "receipt" ? { ...original, received_at: original.received_at + 1 } : original,
        () => true,
      ),
    ).rejects.toMatchObject({ reason: "original" });
    expect(generateLocalPhotoThumbnail).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  },
);

it("treats a decoder failure as display-only and leaves the verified original available", async () => {
  vi.mocked(generateLocalPhotoThumbnail).mockRejectedValueOnce(new Error("synthetic decode"));
  const before = await snapshot();
  await expect(readLocalThumbnail(owner, original, () => true)).rejects.toMatchObject({
    reason: "display",
  });
  expect(await snapshot()).toEqual(before);
  expect((await db().local_originals.get(original.id))?.verification_state).toBe("verified");
});

it("serializes decoders and cancels a queued offscreen request before reading its original", async () => {
  let finish!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.mocked(generateLocalPhotoThumbnail).mockImplementationOnce(async () => {
    entered();
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return thumbnail;
  });
  const first = readLocalThumbnail(owner, original, () => true);
  await started;
  const second = readLocalThumbnail(owner, original, () => false);
  finish();
  expect(await first).toBe(thumbnail);
  await expect(second).rejects.toMatchObject({ reason: "cancelled" });
  expect(generateLocalPhotoThumbnail).toHaveBeenCalledOnce();
});

it.each(["revalidate", "invalidate", "binding"])(
  "cannot publish a late thumbnail after %s",
  async (kind) => {
    let finish!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.mocked(generateLocalPhotoThumbnail).mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return thumbnail;
    });
    const pending = readLocalThumbnail(owner, original, () => true);
    await started;
    if (kind === "revalidate") installationRuntime.beginRevalidation(true);
    else if (kind === "invalidate") installationRuntime.invalidate(owner);
    else
      installationRuntime.activate({
        ...owner,
        binding_id: crypto.randomUUID(),
        binding_epoch: owner.binding_epoch + 1,
      });
    finish();
    await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
    expect(generateLocalPhotoThumbnail).toHaveBeenCalledOnce();
  },
);

it("rejects a foreign binding, video, and oversized source without decoding", async () => {
  for (const [context, source] of [
    [{ ...owner, binding_id: crypto.randomUUID() }, original],
    [owner, { ...original, mime_type: "video/mp4" }],
    [owner, { ...original, size_bytes: 32 * 1024 * 1024 + 1 }],
  ] as const)
    await expect(readLocalThumbnail(context, source, () => true)).rejects.toThrow();
  expect(generateLocalPhotoThumbnail).not.toHaveBeenCalled();
});

it("permits only the existing document's local continuation after transport loss, without granting dispatch or surviving sign-out", async () => {
  const ticket = installationRuntime.beginRevalidation(true);
  installationRuntime.failRevalidation(ticket, true);
  expect(installationRuntime.capture(owner)).toBeNull();
  await expect(readLocalThumbnail(owner, original, () => true)).rejects.toMatchObject({
    reason: "cancelled",
  });
  expect(await readLocalThumbnail(owner, original, () => true, true)).toBe(thumbnail);
  installationRuntime.invalidate(owner);
  await expect(readLocalThumbnail(owner, original, () => true, true)).rejects.toMatchObject({
    reason: "cancelled",
  });
});
