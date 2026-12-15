import "fake-indexeddb/auto";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { closeQueueDatabasesForTests, getQueueDb, type ActiveNamespace } from "@/lib/queue/db";
import {
  receiveV2Original,
  saveV2Original,
  V2_VAULT_MAX_BYTES,
} from "@/lib/original-vault/v2-intake";
import { getLocalOriginal } from "@/lib/original-vault/vault";
import { updateDraft, detachOriginal } from "./store";
import { prepareDraftCommit, recoverLocalDrafts } from "./commit";
import { createV2CaptureDraft, commitV2Capture } from "./v2-capture";
import { V2Recorder } from "./v2-recorder";
import type { DraftContent } from "./types";
import { inventoryCustody, prepareCustodyExport } from "@/lib/custody/protocol";

let owner: ActiveNamespace;
const surveyId = "00000000-0000-4000-8000-000000000015";
const content = (notes = ""): DraftContent => ({
  survey_id: surveyId,
  session_id: null,
  form_values: {
    location_id: "",
    observed_at: "2026-11-09T12:34",
    current_vernacular_name: "",
    current_scientific_name: "",
    taxonomic_group: "",
    presence: "present",
    count_value: "",
    count_basis: "not_counted",
    abundance_text: "",
    identification_status: "unidentified",
    location_visibility: "exact",
    notes,
  },
});
const token = () => installationRuntime.capture(owner)!;
const db = () => getQueueDb(owner);
const file = (mime = "image/jpeg", data: BlobPart = "exact synthetic bytes") =>
  new File([data], mime.startsWith("video") ? "original.mp4" : "original.jpg", {
    type: mime,
    lastModified: 12,
  });
beforeEach(() => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db().delete();
  closeQueueDatabasesForTests();
});

it("keeps intake busy from the first snapshot until initial recovery has completed", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  expect(recorder.getSnapshot().busy).toBe(true);
  await recorder.refresh();
  expect(recorder.getSnapshot().busy).toBe(false);
  await recorder.receive([file()], "capture_input", content());
  expect(recorder.getSnapshot().entries[0].state).toBe("linked");
});

it.each(["image/jpeg", "video/mp4", "video/webm"])(
  "commits %s receipt/bytes before hashing and without EXIF, conversion or dispatch",
  async (mime) => {
    const source = file(mime);
    const handle = receiveV2Original(owner, source, "capture_input");
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
      expect(await db().local_originals.count()).toBe(1);
      return originalDigest(...args);
    });
    const network = vi.spyOn(globalThis, "fetch");
    const saved = await saveV2Original(handle);
    expect(saved).toMatchObject({
      ...handle.receipt,
      verification_state: "verified",
      checksum_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await (await getLocalOriginal(owner, handle.receipt.local_id))!.blob.text()).toBe(
      "exact synthetic bytes",
    );
    expect(await saveV2Original(handle)).toMatchObject({
      ...handle.receipt,
      checksum_sha256: saved.checksum_sha256,
      verification_state: "verified",
    });
    expect(network).not.toHaveBeenCalled();
    expect(await db().queue_items.count()).toBe(0);
    expect(await db().media_blobs.count()).toBe(0);
  },
);

it("continues mixed originals and two committed observations through a transport recheck without dispatch authority", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  const token = installationRuntime.captureLocal(owner)!;
  const ticket = installationRuntime.beginRevalidation(true);
  installationRuntime.failRevalidation(ticket, true);
  await recorder.receive([file(), file("video/mp4")], "capture_input", content());
  await recorder.save(content());
  const first = recorder.getSnapshot().draft!;
  const originalId = recorder.getSnapshot().entries[0].original!.local_id;
  expect(first.state).toBe("local_saved");
  expect(
    recorder.getSnapshot().entries.every((e) => e.original?.verification_state === "verified"),
  ).toBe(true);
  expect(recorder.next()).toBe(true);
  await recorder.save(content("second offline memo"));
  expect(recorder.getSnapshot().draft!.v2_capture!.observation_local_id).not.toBe(
    first.v2_capture!.observation_local_id,
  );
  expect(
    (await recoverLocalDrafts(owner)).drafts.filter((r) => r.draft.state === "local_saved"),
  ).toHaveLength(2);
  expect(await db().original_blobs.count()).toBe(2);
  expect(installationRuntime.isLocalCurrent(token)).toBe(true);
  expect(installationRuntime.capture(owner)).toBeNull();
  expect(await db().queue_items.count()).toBe(0);
  installationRuntime.invalidate(owner);
  expect(recorder.current()).toBe(false);
  await expect(getLocalOriginal(owner, originalId)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  expect(await db().original_blobs.count()).toBe(2);
});

it("mixed photo/video selection, unnamed photo-only and media-free observations have separate immutable IDs; same commit retries dedupe", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  await recorder.receive([file(), file("video/mp4")], "file_picker", content());
  const before = recorder.getSnapshot().entries;
  expect(before.every((e) => e.state === "linked")).toBe(true);
  await Promise.all([recorder.save(content()), recorder.save(content())]);
  const first = recorder.getSnapshot().draft!;
  expect(first.v2_capture?.commit?.link_operation_ids).toEqual(before.map((e) => e.operation_id));
  expect(first.v2_capture?.commit?.payload.current_vernacular_name).toBeNull();
  expect(first.v2_capture?.commit?.payload.observed_at).toBe("2026-11-09T12:34");
  const ids = [first.draft_id, first.v2_capture!.observation_local_id, ...before.map((e) => e.id)];
  expect(new Set(ids).size).toBe(ids.length);
  expect(recorder.next()).toBe(true);
  await recorder.save(content("memo only"));
  const second = recorder.getSnapshot().draft!;
  expect(second.v2_capture!.observation_local_id).not.toBe(first.v2_capture!.observation_local_id);
  expect(second.v2_capture!.commit!.link_operation_ids).toEqual([]);
  closeQueueDatabasesForTests();
  const recovery = await recoverLocalDrafts(owner);
  expect(recovery.drafts).toHaveLength(2);
  expect(recovery.drafts.flatMap((d) => d.links)).toHaveLength(2);
  expect(await db().queue_items.count()).toBe(0);
  expect(await db().draft_commits.count()).toBe(0);
  await expect(
    updateDraft(owner, first.draft_id, first.revision, content("changed")),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    detachOriginal(owner, before[0].operation_id, crypto.randomUUID(), first.revision),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    prepareDraftCommit(owner, token(), {
      draft_id: first.draft_id,
      expected_revision: first.revision,
      link_operation_ids: [],
      payload: first.v2_capture!.commit!.payload,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("quota failure leaves neither receipt nor Blob and reuses retained original/selection IDs on retry", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof add>
  ) {
    if (this.name === "original_blobs") throw new DOMException("synthetic", "QuotaExceededError");
    return add.apply(this, args);
  });
  await recorder.receive([file()], "capture_input", content());
  const before = recorder.getSnapshot().entries[0];
  expect(before.state).toBe("failed");
  expect(recorder.next()).toBe(false);
  expect(await db().local_originals.count()).toBe(0);
  expect(await db().original_blobs.count()).toBe(0);
  vi.restoreAllMocks();
  await recorder.retry(content());
  expect(recorder.getSnapshot().entries[0]).toMatchObject({
    id: before.id,
    operation_id: before.operation_id,
    state: "linked",
  });
});

it("post-Vault link failure and local commit failure retain exact original and expose unfinished recovery", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof add>
  ) {
    if (this.name === "draft_original_links")
      throw new DOMException("synthetic", "QuotaExceededError");
    return add.apply(this, args);
  });
  await recorder.receive([file("video/mp4")], "capture_input", content());
  expect(recorder.getSnapshot().entries[0].state).toBe("stored");
  expect((await recoverLocalDrafts(owner)).unlinked).toHaveLength(1);
  const original = (await db().local_originals.toArray())[0];
  vi.restoreAllMocks();
  await recorder.retry(content());
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    if (this.name === "observation_drafts")
      throw new DOMException("synthetic", "QuotaExceededError");
    return put.apply(this, args);
  });
  await recorder.save(content());
  expect(recorder.getSnapshot().draft?.v2_capture?.commit).toBeNull();
  expect(await db().local_originals.get(original.id)).toEqual(original);
  expect((await recoverLocalDrafts(owner)).drafts[0].draft.v2_capture?.commit).toBeNull();
  vi.restoreAllMocks();
  await recorder.save(content());
  expect(recorder.getSnapshot().draft?.v2_capture?.commit).toBeTruthy();
});

it("File read failure is never displayed as saved or replaced by another file under the same ID", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  const read = vi
    .spyOn(Blob.prototype, "arrayBuffer")
    .mockRejectedValue(new DOMException("synthetic", "NotReadableError"));
  await recorder.receive([file("video/mp4")], "capture_input", content());
  const initial = recorder.getSnapshot().entries[0];
  expect(initial.state).toBe("failed");
  await recorder.receive([file()], "capture_input", content());
  expect(recorder.getSnapshot().entries).toHaveLength(1);
  expect(recorder.getSnapshot().entries[0].name).toBe("original.mp4");
  expect((await db().local_originals.toArray())[0].verification_state).toBe("failed");
  read.mockRestore();
  await recorder.retry(content());
  expect(recorder.getSnapshot().entries[0]).toMatchObject({ id: initial.id, state: "linked" });
});

it.each(["binding_id", "binding_epoch", "auth_kind", "auth_context_id", "participant_id"] as const)(
  "%s change refuses old handles/read/link/commit and discloses no old view",
  async (key) => {
    const handle = receiveV2Original(owner, file(), "capture_input");
    const recorder = new V2Recorder(owner, surveyId);
    await recorder.receive([file()], "capture_input", content());
    const draft = recorder.getSnapshot().draft!;
    const next = {
      ...owner,
      [key]: key === "binding_epoch" ? 2 : key === "auth_kind" ? "anonymous" : crypto.randomUUID(),
    } as ActiveNamespace;
    installationRuntime.activate(next);
    expect(recorder.getSnapshot().entries).toEqual([]);
    expect(recorder.getSnapshot().recovery).toBeNull();
    await expect(saveV2Original(handle)).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
    await expect(
      commitV2Capture(owner, token(), {
        draft_id: draft.draft_id,
        expected_revision: draft.revision,
        operation_id: crypto.randomUUID(),
        link_operation_ids: [],
        content: content(),
      }),
    ).rejects.toBeTruthy();
    await expect(getLocalOriginal(next, handle.receipt.local_id)).resolves.toBeNull();
  },
);

it("auth generation invalidation during byte verification never publishes success", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  const read = Blob.prototype.arrayBuffer;
  vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (this: Blob) {
    const bytes = await read.call(this);
    installationRuntime.invalidate(owner);
    return bytes;
  });
  await recorder.receive([file()], "capture_input", content());
  expect(recorder.getSnapshot().entries).toEqual([]);
  expect(await db().draft_original_links.count()).toBe(0);
  expect(await db().original_blobs.count()).toBe(1);
});

it("local-v2 originals, ordered links and local acceptance remain visible to D custody and manifest; no legacy delivery rows", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  await recorder.receive([file(), file("video/mp4")], "file_picker", content("kept"));
  await recorder.save(content("kept"));
  const summary = await inventoryCustody(owner, token(), async () => owner);
  expect(summary.unresolved_draft_ids).toHaveLength(1);
  expect(summary.unresolved_original_ids).toHaveLength(2);
  const exported = await prepareCustodyExport(
    owner,
    token(),
    async () => owner,
    crypto.randomUUID(),
  );
  expect(exported).toBeTruthy();
  const journal = (await db().custody_journals.toArray())[0];
  const manifest = JSON.parse(journal.manifest_json!);
  expect(manifest.drafts[0].v2_capture.commit.payload.notes).toBe("kept");
  expect(manifest.drafts[0].associations).toHaveLength(2);
  expect(journal.files.filter((f) => f.kind === "original")).toHaveLength(2);
  expect(await db().queue_items.count()).toBe(0);
});

it("same generation refresh preserves pending File, while cold recovery distinguishes uncommitted and committed work", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  await recorder.receive([file()], "capture_input", content());
  const draft = recorder.getSnapshot().draft!;
  installationRuntime.activate({ ...owner });
  expect(recorder.getSnapshot().entries).toHaveLength(1);
  const fresh = new V2Recorder(owner, surveyId);
  await fresh.refresh();
  await fresh.resume(draft);
  expect(fresh.getSnapshot().draft?.v2_capture?.commit).toBeNull();
  await fresh.save(content());
  expect((await recoverLocalDrafts(owner)).drafts[0].draft.v2_capture?.commit).toBeTruthy();
});

it("local commit retry accepts only the same frozen canonical input", async () => {
  const draft = await createV2CaptureDraft(
    owner,
    token(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    content("memo"),
  );
  const input = {
    draft_id: draft.draft_id,
    expected_revision: 0,
    operation_id: crypto.randomUUID(),
    link_operation_ids: [],
    content: content("memo"),
  };
  const first = await commitV2Capture(owner, token(), input);
  expect(await commitV2Capture(owner, token(), input)).toEqual(first);
  await expect(
    commitV2Capture(owner, token(), { ...input, content: content("changed") }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    commitV2Capture(owner, token(), { ...input, operation_id: crypto.randomUUID() }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("bounds per-file memory independently of R3 and rejects invalid MIME/size/anonymous intake", () => {
  for (const mime of ["", "text/plain", "image/svg+xml"])
    expect(() => receiveV2Original(owner, file(mime), "file_picker")).toThrow("INVALID_INPUT");
  expect(() =>
    receiveV2Original(
      owner,
      file("video/mp4", new Uint8Array(V2_VAULT_MAX_BYTES + 1)),
      "file_picker",
    ),
  ).toThrow("INVALID_INPUT");
  const anonymous = { ...owner, auth_kind: "anonymous" as const };
  installationRuntime.activate(anonymous);
  expect(() => receiveV2Original(anonymous, file(), "capture_input")).toThrow(
    "NAMESPACE_UNAVAILABLE",
  );
});

it("aborting the original IDB transaction rolls back both records; stable handle retry remains possible", async () => {
  const handle = receiveV2Original(owner, file(), "capture_input");
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof add>
  ) {
    const request = add.apply(this, args);
    if (this.name === "original_blobs") this.transaction.abort();
    return request;
  });
  await expect(saveV2Original(handle)).rejects.toMatchObject({ code: "SAVE_FAILED" });
  expect(await db().original_blobs.count()).toBe(0);
  expect(await db().local_originals.count()).toBe(0);
  vi.restoreAllMocks();
  expect((await saveV2Original(handle)).local_id).toBe(handle.receipt.local_id);
});

it("different full binding cannot read/link preserved originals or infer counts; duplicate Observation IDs are refused", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  await recorder.receive([file()], "capture_input", content());
  const entry = recorder.getSnapshot().entries[0];
  const draft = recorder.getSnapshot().draft!;
  await expect(
    createV2CaptureDraft(
      owner,
      token(),
      crypto.randomUUID(),
      draft.v2_capture!.observation_local_id,
      content(),
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const other = {
    ...owner,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  };
  installationRuntime.activate(other);
  expect(await recoverLocalDrafts(other)).toMatchObject({ drafts: [], unlinked: [] });
  await expect(getLocalOriginal(other, entry.original!.local_id)).resolves.toBeNull();
  const wrongEpoch = { ...owner, binding_epoch: 2 };
  installationRuntime.activate(wrongEpoch);
  await expect(getLocalOriginal(wrongEpoch, entry.original!.local_id)).rejects.toMatchObject({
    code: "INTEGRITY",
  });
  await expect(recoverLocalDrafts(wrongEpoch)).rejects.toMatchObject({ code: "INTEGRITY" });
});

it("same-binding revalidation during verification retains a retryable File instead of a permanent saving state", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  const originalRead = Blob.prototype.arrayBuffer;
  let begin!: () => void;
  const started = new Promise<void>((resolve) => (begin = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (this: Blob) {
    begin();
    await gate;
    return originalRead.call(this);
  });
  const saving = recorder.receive([file()], "capture_input", content());
  await started;
  const ticket = installationRuntime.beginRevalidation();
  release();
  await saving;
  expect(recorder.getSnapshot().entries).toEqual([]);
  await installationRuntime.revalidate(ticket, owner.installation_id, async () => owner);
  expect(recorder.getSnapshot().entries[0].state).toBe("failed");
  vi.restoreAllMocks();
  await recorder.retry(content());
  expect(recorder.getSnapshot().entries[0].state).toBe("linked");
});

it("a competing writer's commit never becomes success for the losing form's changed input", async () => {
  const first = new V2Recorder(owner, surveyId);
  await first.receive([file()], "capture_input", content());
  const second = new V2Recorder(owner, surveyId);
  await second.resume(first.getSnapshot().draft!);
  await first.save(content("first writer"));
  await second.save(content("different second input"));
  expect(second.getSnapshot().draft?.v2_capture?.commit).toBeNull();
  expect(second.next()).toBe(false);
  const recovered = (await recoverLocalDrafts(owner)).drafts[0];
  expect(recovered.draft.v2_capture?.commit?.payload.notes).toBe("first writer");
  expect(recovered.links).toHaveLength(1);
  expect(await db().original_blobs.count()).toBe(1);
  expect(await db().queue_items.count()).toBe(0);
});
