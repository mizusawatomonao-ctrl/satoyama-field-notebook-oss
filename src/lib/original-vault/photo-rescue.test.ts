import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { closeQueueDatabasesForTests, getQueueDb, type ActiveNamespace } from "@/lib/queue/db";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import * as intake from "./camera-intake";
import * as vault from "./vault";
import * as store from "@/lib/local-drafts/store";
import {
  getPhotoState,
  setPhotoIntent,
  journalPhotoExport,
  createDraft,
} from "@/lib/local-drafts/store";
import { assertLegacyCustodySafe } from "@/lib/custody/protocol";
import { PhotoRescue } from "./photo-rescue";

let namespace: ActiveNamespace;
let screens: PhotoRescue[];
const file = () =>
  new File([new Uint8Array([255, 216, 0, 69, 120, 105, 102, 255, 217])], "private.jpg", {
    type: "image/jpeg",
    lastModified: 13,
  });
function screen() {
  const model = new PhotoRescue(namespace);
  screens.push(model);
  return model;
}
beforeEach(() => {
  namespace = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(namespace);
  screens = [];
});
afterEach(async () => {
  for (const model of screens) model.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await getQueueDb(namespace).delete();
  closeQueueDatabasesForTests();
});

it("commits original before success, restores unlinked and photo_only after reopen, without network/Queue/drafts", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  const hash = vi.spyOn(crypto.subtle, "digest");
  const input = file();
  const read = vi.spyOn(input, "arrayBuffer");
  const model = screen();
  const saving = model.receive(input);
  expect(model.getSnapshot()).toMatchObject({ busy: true, pending: "saving", photos: [] });
  expect(model.getSnapshot().message).not.toContain("保存済み");
  await saving;
  expect(read).not.toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
  expect(model.getSnapshot().message).toContain("アプリ内保存済み");
  const first = model.getSnapshot().photos[0];
  const original = structuredClone(first.original);
  expect(first.state).toMatchObject({ selection: "unlinked", intent: "unreviewed" });
  model.dispose();
  closeQueueDatabasesForTests();
  const restored = screen();
  await restored.refresh();
  expect(restored.getSnapshot().photos[0].original).toEqual(original);
  await restored.keepPhotoOnly(restored.getSnapshot().photos[0]);
  const next = screen();
  await next.refresh();
  expect(next.getSnapshot().photos[0].state).toMatchObject({
    selection: "unlinked",
    intent: "photo_only",
  });
  const saved = await vault.getLocalOriginal(namespace, original.local_id);
  expect(saved?.original).toEqual(original);
  expect(new Uint8Array(await saved!.blob.arrayBuffer())).toEqual(
    new Uint8Array(await input.arrayBuffer()),
  );
  const db = getQueueDb(namespace);
  for (const table of [
    db.queue_items,
    db.media_blobs,
    db.observation_drafts,
    db.draft_original_links,
    db.draft_commits,
    db.tus_resume,
    db.custody_journals,
  ])
    expect(await table.count()).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["QuotaExceededError", "AbortError", "UnknownError"])(
  "keeps the same File/receipt after %s and retries without duplicate originals",
  async (name) => {
    const model = screen();
    const receive = vi.spyOn(intake, "receiveCameraFile");
    const add = IDBObjectStore.prototype.add;
    const fail = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<typeof add>
    ) {
      if (this.name === "original_blobs") throw new DOMException("synthetic", name);
      return add.apply(this, args);
    });
    const input = file();
    await model.receive(input);
    expect(model.getSnapshot()).toMatchObject({ pending: "failed", photos: [] });
    expect(model.getSnapshot().message).not.toContain("保存済み");
    expect(await getQueueDb(namespace).local_originals.count()).toBe(0);
    const handle = receive.mock.results[0].value;
    expect(Object.isFrozen(handle.receipt)).toBe(true);
    await model.receive(file()); // Cannot replace the retained File.
    fail.mockRestore();
    await Promise.all([model.retry(), model.retry()]);
    expect(receive).toHaveBeenCalledTimes(1);
    expect(handle.file).toBe(input);
    expect(model.getSnapshot().photos[0].original).toMatchObject(handle.receipt);
    expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
  },
);

it.each([
  { binding_epoch: 2 },
  { binding_id: crypto.randomUUID() },
  { auth_kind: "anonymous" as const },
  { participant_id: crypto.randomUUID(), auth_context_id: crypto.randomUUID() },
])("hides all old metadata and rejects stale async save/preview/export after %j", async (patch) => {
  const model = screen();
  await model.receive(file());
  const id = model.getSnapshot().photos[0].original.local_id;
  const oldRead = vault.getLocalOriginal;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(vault, "getLocalOriginal").mockImplementation(async (...args) => {
    const result = await oldRead(...args);
    await wait;
    return result;
  });
  const create = vi.spyOn(URL, "createObjectURL");
  const opening = model.open(id);
  installationRuntime.activate({ ...namespace, ...patch });
  expect(model.getSnapshot()).toMatchObject({ available: false, photos: [], preview: null });
  release();
  await opening;
  await model.exportPhoto(id);
  await model.receive(file());
  expect(create).not.toHaveBeenCalled();
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
});

it("revokes preview URLs on replacement/close/revalidation/dispose and resumes the same full binding", async () => {
  const model = screen();
  model.start();
  await vi.waitFor(() => expect(model.getSnapshot().busy).toBe(false));
  await model.receive(file());
  const id = model.getSnapshot().photos[0].original.local_id;
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  await model.open(id);
  const first = model.getSnapshot().preview!.url;
  await model.open(id);
  expect(revoke).toHaveBeenCalledWith(first);
  model.closePreview();
  await model.open(id);
  const third = model.getSnapshot().preview!.url;
  const ticket = installationRuntime.beginRevalidation();
  expect(model.getSnapshot()).toMatchObject({ available: false, photos: [] });
  expect(revoke).toHaveBeenCalledWith(third);
  await installationRuntime.revalidate(ticket, namespace.installation_id, async () => namespace);
  expect(model.getSnapshot()).toMatchObject({ available: true, preview: null });
  await model.open(id);
  const fourth = model.getSnapshot().preview!.url;
  model.dispose();
  expect(revoke).toHaveBeenCalledWith(fourth);
});

it("journals failed/unknown/requested handoffs, requires user destination confirmation, preserves journal across intent changes and never resolves logout custody", async () => {
  const model = screen();
  await model.receive(file());
  const id = model.getSnapshot().photos[0].original.local_id;
  const original = structuredClone(model.getSnapshot().photos[0].original);
  const click = vi.fn<() => void>(() => {
    throw new Error("synthetic");
  });
  vi.stubGlobal("document", { createElement: () => ({ click }) });
  await model.exportPhoto(id);
  expect((await getPhotoState(namespace, id)).export_attempts[0]).toMatchObject({
    handoff: "failed",
    user_confirmed_at: null,
  });
  const pendingId = crypto.randomUUID();
  await journalPhotoExport(namespace, id, pendingId, "prepare");
  await expect(
    journalPhotoExport(namespace, id, pendingId, "user_confirmed"),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  click.mockImplementation(() => undefined);
  await Promise.all([model.exportPhoto(id), model.exportPhoto(id)]);
  expect(click).toHaveBeenCalledTimes(2);
  const restored = screen();
  await restored.refresh();
  const attempts = restored.getSnapshot().photos[0].state.export_attempts;
  expect(attempts.map((a) => a.handoff)).toEqual(["failed", "pending", "requested"]);
  expect(attempts.every((a) => a.user_confirmed_at === null)).toBe(true);
  await restored.confirmDestination(id, attempts[2].operation_id);
  expect((await getPhotoState(namespace, id)).export_attempts[2].user_confirmed_at).not.toBeNull();
  await restored.keepPhotoOnly(restored.getSnapshot().photos[0]);
  expect((await getPhotoState(namespace, id)).export_attempts).toHaveLength(3);
  expect((await vault.getLocalOriginal(namespace, id))?.original).toEqual(original);
  await expect(
    installationRuntime.withIdentitySwitchLock(
      namespace,
      (context) => assertLegacyCustodySafe(namespace, context),
      async () => namespace,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  installationRuntime.unfreeze(namespace);
  expect(await getQueueDb(namespace).custody_switch_seals.count()).toBe(0);
});

it("a late export read cannot dispatch bytes after auth invalidation", async () => {
  const model = screen();
  await model.receive(file());
  const id = model.getSnapshot().photos[0].original.local_id;
  const real = vault.getLocalOriginal;
  const click = vi.fn();
  vi.stubGlobal("document", { createElement: () => ({ click }) });
  vi.spyOn(vault, "getLocalOriginal").mockImplementation(async (...args) => {
    const result = await real(...args);
    installationRuntime.invalidate(namespace);
    return result;
  });
  await model.exportPhoto(id);
  expect(click).not.toHaveBeenCalled();
  activateTestNamespace(namespace);
  expect((await getPhotoState(namespace, id)).export_attempts[0]).toMatchObject({
    handoff: "pending",
    user_confirmed_at: null,
  });
  expect(model.getSnapshot().available).toBe(false);
});

it("does not publish a late save completion after generation invalidation, even on the same binding", async () => {
  const model = screen();
  const real = intake.saveCameraFile;
  vi.spyOn(intake, "saveCameraFile").mockImplementation(async (handle) => {
    const saved = await real(handle);
    installationRuntime.invalidate(namespace);
    activateTestNamespace(namespace);
    return saved;
  });
  await model.receive(file());
  expect(model.getSnapshot()).toMatchObject({
    available: false,
    photos: [],
    message: expect.not.stringContaining("保存済み"),
  });
  const restored = screen();
  await restored.refresh();
  expect(restored.getSnapshot().photos).toHaveLength(1);
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
});

it("retains a camera File arriving while an earlier refresh is busy and saves it after the read yields", async () => {
  const model = screen();
  const real = store.listUnlinkedOriginals;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(store, "listUnlinkedOriginals").mockImplementationOnce(async (...args) => {
    await wait;
    return real(...args);
  });
  const refreshing = model.refresh();
  await model.receive(file());
  expect(model.getSnapshot()).toMatchObject({ busy: true, pending: "saving", photos: [] });
  release();
  await refreshing;
  await vi.waitFor(() =>
    expect(model.getSnapshot()).toMatchObject({
      busy: false,
      pending: null,
      photos: [expect.anything()],
    }),
  );
  expect(await getQueueDb(namespace).original_blobs.count()).toBe(1);
});

it("photo operations leave existing draft, Queue and custody records unchanged", async () => {
  const draftId = crypto.randomUUID();
  const created = await createDraft(namespace, draftId, {
    survey_id: null,
    session_id: null,
    form_values: { notes: "existing" },
  });
  const db = getQueueDb(namespace);
  const before = await Promise.all(
    db.tables
      .filter((t) => !["local_originals", "original_blobs", "local_photo_state"].includes(t.name))
      .map(async (t) => [t.name, await t.toArray()]),
  );
  const model = screen();
  await Promise.all([model.receive(file()), model.receive(file())]);
  const photo = model.getSnapshot().photos[0];
  await setPhotoIntent(namespace, photo.original.local_id, "photo_only", photo.state.revision);
  const after = await Promise.all(
    db.tables
      .filter((t) => !["local_originals", "original_blobs", "local_photo_state"].includes(t.name))
      .map(async (t) => [t.name, await t.toArray()]),
  );
  expect(after).toEqual(before);
  expect(await db.observation_drafts.get(created.draft.id)).toEqual(created.draft);
  expect(await db.original_blobs.count()).toBe(1);
});
