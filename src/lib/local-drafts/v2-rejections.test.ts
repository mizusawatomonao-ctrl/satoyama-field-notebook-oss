import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import { closeQueueDatabasesForTests, getQueueDb, type ActiveNamespace } from "@/lib/queue/db";
import { getLocalOriginal, verifyLocalOriginal } from "@/lib/original-vault/vault";
import {
  intakeReason,
  receiveV2Original,
  V2_VAULT_MAX_BYTES,
} from "@/lib/original-vault/v2-intake";
import { V2Recorder } from "./v2-recorder";
import type { DraftContent } from "./types";

let owner: ActiveNamespace;
const surveyId = "00000000-0000-4000-8000-000000000015";
const content: DraftContent = {
  survey_id: surveyId,
  session_id: null,
  form_values: {
    observed_at: "2026-11-10T10:00",
    location_id: "",
    current_vernacular_name: "",
    current_scientific_name: "",
    taxonomic_group: "",
    count_value: "",
    abundance_text: "",
    presence: "present",
    count_basis: "not_counted",
    identification_status: "unidentified",
    location_visibility: "exact",
    notes: "rejection recovery",
  },
};
const source = (mime = "image/jpeg", name = "kept.jpg") =>
  new File(["exact original bytes"], name, { type: mime, lastModified: 12 });
const db = () => getQueueDb(owner);
beforeEach(() => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db().delete();
  closeQueueDatabasesForTests();
});

it("JPEG → refused movie → JPEG verify/refresh/retry/another JPEG cannot silently release the refusal", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  await recorder.receive([source()], "capture_input", content, "first");
  const jpeg = recorder.getSnapshot().entries[0];
  const before = await getLocalOriginal(owner, jpeg.original!.local_id);
  const links = await db().draft_original_links.toArray();
  await recorder.receive(
    [source("video/quicktime", "private.mov")],
    "capture_input",
    content,
    "movie",
  );
  const refusal = recorder.getSnapshot().rejections[0];
  expect(refusal).toMatchObject({
    reason: "unsupported_mime",
    state: "unresolved",
    external_confirmed_at: null,
  });
  const recheck = installationRuntime.beginRevalidation(true);
  installationRuntime.failRevalidation(recheck, true);
  expect(recorder.getSnapshot().rejections).toEqual([refusal]);
  const reconnect = installationRuntime.beginRevalidation(true);
  await installationRuntime.revalidate(reconnect, owner.installation_id, async () => owner);
  await verifyLocalOriginal(owner, jpeg.original!.local_id);
  await recorder.refresh();
  await recorder.retry(content);
  await recorder.receive([source("image/jpeg", "second.jpg")], "file_picker", content, "second");
  expect(recorder.getSnapshot().rejections).toEqual([refusal]);
  expect(recorder.selectionSettled("movie")).toBe(false);
  expect(recorder.selectionSettled("second")).toBe(true);
  expect(recorder.hasPendingFile()).toBe(true);
  await recorder.save(content);
  expect(recorder.getSnapshot().draft?.v2_capture?.commit).toBeNull();
  expect(recorder.next()).toBe(false);
  expect(() => recorder.excludeRejected(refusal.id, false)).toThrow();
  const after = await getLocalOriginal(owner, jpeg.original!.local_id);
  expect(await after!.blob.text()).toBe(await before!.blob.text());
  for (const key of [
    "id",
    "local_id",
    "received_at",
    "received_via",
    "file_last_modified",
    "original_filename",
    "mime_type",
    "size_bytes",
    "checksum_sha256",
  ] as const)
    expect(after!.original[key]).toEqual(before!.original[key]);
  expect((await db().draft_original_links.toArray()).find((l) => l.id === links[0].id)).toEqual(
    links[0],
  );
  recorder.excludeRejected(refusal.id, true);
  expect(recorder.selectionSettled("movie")).toBe(true);
  expect(recorder.getSnapshot().rejections[0]).toMatchObject({
    state: "excluded",
    external_confirmed_at: expect.any(Number),
  });
  await recorder.save(content);
  expect(recorder.getSnapshot().draft!.state).toBe("local_saved");
  expect(recorder.next()).toBe(true);
  expect(recorder.getSnapshot().rejections).toEqual([]);
  expect(recorder.getSnapshot().entries).toEqual([]);
  expect(await db().original_blobs.count()).toBe(2);
});

it("tracks every rejection in a mixed selection; excluding one cannot clear another or a pending accepted File", async () => {
  const recorder = new V2Recorder(owner, surveyId);
  await recorder.receive(
    [source(), source("video/quicktime", "a.mov"), source("", "b")],
    "file_picker",
    content,
    "mixed",
  );
  const rejected = recorder.getSnapshot().rejections;
  expect(rejected).toHaveLength(2);
  expect(recorder.getSnapshot().entries).toHaveLength(1);
  expect(await db().local_originals.count()).toBe(1);
  recorder.excludeRejected(rejected[0].id, true);
  expect(recorder.selectionSettled("mixed")).toBe(false);
  await recorder.save(content);
  expect(recorder.getSnapshot().draft!.v2_capture!.commit).toBeNull();
  recorder.excludeRejected(rejected[1].id, true);
  expect(recorder.selectionSettled("mixed")).toBe(true);
  expect(() => recorder.excludeRejected(rejected[1].id, true)).toThrow();
});

it("normal reselection and explicit resolution followed by the same File are distinct attempts", async () => {
  const recorder = new V2Recorder(owner, surveyId),
    movie = source("video/quicktime", "same.mov");
  await recorder.receive([movie], "capture_input", content, "old");
  const old = recorder.getSnapshot().rejections[0];
  await recorder.receive([movie], "capture_input", content, "again");
  expect(recorder.getSnapshot().rejections.filter((r) => r.state === "unresolved")).toHaveLength(2);
  recorder.excludeRejected(old.id, true);
  expect(recorder.selectionSettled("old")).toBe(true);
  expect(recorder.selectionSettled("again")).toBe(false);
  expect(recorder.originalsReady()).toBe(false);
});

it("a File delivered while an earlier write is unconfirmed remains a refusal after that write retries", async () => {
  const recorder = new V2Recorder(owner, surveyId),
    add = IDBObjectStore.prototype.add;
  const failure = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof add>
  ) {
    if (this.name === "original_blobs") throw new DOMException("synthetic", "QuotaExceededError");
    return add.apply(this, args);
  });
  await recorder.receive([source()], "capture_input", content, "pending");
  await recorder.receive(
    [source("image/jpeg", "not-admitted.jpg")],
    "file_picker",
    content,
    "blocked",
  );
  failure.mockRestore();
  await recorder.retry(content);
  expect(recorder.selectionSettled("pending")).toBe(true);
  expect(recorder.selectionSettled("blocked")).toBe(false);
  expect(recorder.getSnapshot().rejections[0]).toMatchObject({
    name: "not-admitted.jpg",
    state: "unresolved",
    reason: "uncertain",
  });
  expect(recorder.originalsReady()).toBe(false);
});

it("export probe/failed read never means external preservation; a lost reference remains unresolved", async () => {
  const recorder = new V2Recorder(owner, surveyId),
    movie = source("video/quicktime");
  await recorder.receive([movie], "file_picker", content);
  const id = recorder.getSnapshot().rejections[0].id;
  expect(await recorder.rejectedFileForExport(id)).toBe(movie);
  expect(recorder.originalsReady()).toBe(false);
  vi.spyOn(movie, "slice").mockImplementation(() => {
    throw new DOMException("synthetic", "NotReadableError");
  });
  await expect(recorder.rejectedFileForExport(id)).rejects.toMatchObject({ code: "READ_FAILED" });
  expect(recorder.getSnapshot().rejections[0]).toMatchObject({
    state: "unresolved",
    access: "unavailable",
    external_confirmed_at: null,
  });
  expect(await db().local_originals.count()).toBe(0);
});

it.each(["invalidate", "generation", "binding"])(
  "hides names/counts and rejects stale File access after %s",
  async (kind) => {
    const recorder = new V2Recorder(owner, surveyId);
    await recorder.receive([source("video/quicktime", "private.mov")], "file_picker", content);
    const id = recorder.getSnapshot().rejections[0].id;
    if (kind === "invalidate") installationRuntime.invalidate(owner);
    else if (kind === "generation")
      installationRuntime.failRevalidation(installationRuntime.beginRevalidation());
    else
      installationRuntime.activate({ ...owner, binding_id: crypto.randomUUID(), binding_epoch: 2 });
    expect(recorder.getSnapshot().rejections).toEqual([]);
    expect(recorder.getSnapshot().entries).toEqual([]);
    await expect(recorder.rejectedFileForExport(id)).rejects.toMatchObject({
      code: "NAMESPACE_UNAVAILABLE",
    });
    expect(() => recorder.excludeRejected(id, true)).toThrow();
  },
);

it.each([
  ["video/quicktime", 4, 12, "unsupported_mime"],
  ["", 4, 12, "unknown_mime"],
  ["application/octet-stream", 4, 12, "unknown_mime"],
  ["video/mp4", 0, 12, "empty"],
  ["video/mp4", V2_VAULT_MAX_BYTES + 1, 12, "too_large"],
  ["image/jpeg", -1, 12, "invalid_attributes"],
  ["image/jpeg", 4, NaN, "invalid_attributes"],
] as const)("classifies %s / %s / %s as %s before any receipt", (mime, size, modified, reason) => {
  const f = source(mime);
  Object.defineProperties(f, { size: { value: size }, lastModified: { value: modified } });
  try {
    receiveV2Original(owner, f, "capture_input");
    throw new Error("should reject");
  } catch (error) {
    expect(intakeReason(error)).toBe(reason);
  }
});

it("preserves the 32MiB bound and existing JPEG/MP4/WebM allowlist, and separates identity/unknown errors", () => {
  for (const mime of ["image/jpeg", "video/mp4", "video/webm"]) {
    const f = source(mime);
    Object.defineProperty(f, "size", { value: V2_VAULT_MAX_BYTES });
    expect(receiveV2Original(owner, f, "capture_input").file).toBe(f);
  }
  expect(intakeReason(new Error("unknown"))).toBe("uncertain");
  installationRuntime.invalidate(owner);
  try {
    receiveV2Original(owner, source(), "capture_input");
  } catch (error) {
    expect(intakeReason(error)).toBe("identity");
  }
});
