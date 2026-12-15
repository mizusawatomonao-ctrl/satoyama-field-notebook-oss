import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installationRuntime } from "@/lib/installation/runtime";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import { closeQueueDatabasesForTests, getQueueDb } from "@/lib/queue/db";
import { receiveCameraFile, saveCameraFile } from "@/lib/original-vault/camera-intake";
import { ensureCurrent, getLocalOriginal } from "@/lib/original-vault/vault";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import { prepareCustodyExport, readCustodyExportFile, recoverCustodyOperations } from "./protocol";
import { verifyExternalCustodyFiles, type RecoveredExport } from "./external-files";

const owner = TEST_NAMESPACE;
const db = () => getQueueDb(owner);
const token = () => installationRuntime.capture(owner);
const verify = async () => owner;
let operation: RecoveredExport;
let manifest: File;
let files: File[];
let originalId: ReturnType<typeof receiveCameraFile>["receipt"]["local_id"];
const bytes = new Uint8Array([255, 216, 69, 120, 105, 102, 71, 80, 83, 255, 217]);
async function snapshot() {
  return Promise.all(db().tables.map(async (table) => [table.name, await table.toArray()]));
}
function check(input = manifest, originals = files, row = operation) {
  const current = token()!;
  return verifyExternalCustodyFiles(owner, row, input, originals, () =>
    ensureCurrent(owner, current),
  );
}
beforeEach(async () => {
  activateTestNamespace();
  await db().delete();
  await db().open();
  const handle = receiveCameraFile(
    owner,
    new File([bytes], "private.jpg", { type: "image/jpeg", lastModified: 100 }),
  );
  originalId = handle.receipt.local_id;
  await saveCameraFile(handle);
  const id = crypto.randomUUID();
  const descriptors = await prepareCustodyExport(owner, token(), verify, id);
  files = [];
  for (const descriptor of descriptors) {
    const artifact = await readCustodyExportFile(owner, token(), verify, id, descriptor.file_id);
    const file = new File([artifact.blob], artifact.filename, { type: artifact.blob.type });
    if (descriptor.kind === "manifest") manifest = file;
    else files.push(file);
  }
  [operation] = await recoverCustodyOperations(owner, token(), verify);
});
afterEach(async () => {
  await db().delete();
  closeQueueDatabasesForTests();
});

it("compares the existing D format and exact bytes without writes, confirmation or original/receipt changes", async () => {
  const before = await snapshot();
  const saved = await getLocalOriginal(owner, originalId);
  expect(await check()).toEqual({ matched_files: 2 });
  expect(await snapshot()).toEqual(before);
  const after = await getLocalOriginal(owner, originalId);
  expect(after!.original).toEqual(saved!.original);
  expect(new Uint8Array(await after!.blob.arrayBuffer())).toEqual(bytes);
  expect(operation.phase).toBe("prepared");
  expect(operation.files.every((file) => file.handoff === "unknown")).toBe(true);
});

it.each(["missing", "extra", "duplicate", "renamed", "size", "sha"])(
  "rejects %s external originals and preserves every store",
  async (kind) => {
    const before = await snapshot();
    let selected = files;
    if (kind === "missing") selected = [];
    if (kind === "extra" || kind === "duplicate") selected = [...files, files[0]];
    if (kind === "renamed") selected = [new File([bytes], "different.jpg")];
    if (kind === "size") selected = [new File([bytes.slice(1)], files[0].name)];
    if (kind === "sha") selected = [new File([new Uint8Array(bytes.length)], files[0].name)];
    await expect(check(manifest, selected)).rejects.toMatchObject({ code: "INTEGRITY" });
    expect(await snapshot()).toEqual(before);
  },
);

it("refuses missing/tampered manifest or an unrelated journal", async () => {
  await expect(
    verifyExternalCustodyFiles(owner, operation, null, files, () => {}),
  ).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(check(new File(["{}"], manifest.name))).rejects.toMatchObject({ code: "INTEGRITY" });
  await expect(
    check(manifest, files, { ...operation, operation_id: crypto.randomUUID() }),
  ).rejects.toMatchObject({ code: "INTEGRITY" });
});

it.each([
  "schema",
  "version",
  "binding_id",
  "binding_epoch",
  "auth_kind",
  "participant_id",
  "installation_id",
  "auth_context_id",
  "targets",
  "json",
  "utf8",
])("fails closed for %s even with a matching descriptor digest", async (kind) => {
  const parsed = JSON.parse(await manifest.text());
  if (kind === "schema") parsed.schema = "unknown";
  else if (kind === "version") parsed.schema_version = 2;
  else if (kind === "binding_epoch") parsed.source_binding.binding_epoch++;
  else if (kind === "auth_kind") parsed.source_binding.auth_kind = "anonymous";
  else if (kind === "targets") parsed.files = [];
  else if (kind !== "json" && kind !== "utf8") parsed.source_binding[kind] = crypto.randomUUID();
  const input = new File(
    [kind === "json" ? "{" : kind === "utf8" ? new Uint8Array([255]) : JSON.stringify(parsed)],
    manifest.name,
  );
  const row = { ...operation, files: operation.files.map((file) => ({ ...file })) };
  const descriptor = row.files.find((file) => file.file_id === "manifest")!;
  descriptor.size_bytes = input.size;
  descriptor.checksum_sha256 = await sha256Hex(await input.arrayBuffer());
  await expect(check(input, files, row)).rejects.toBeDefined();
});

it("rejects a delayed read after generation changes, without disclosing a successful result", async () => {
  let complete!: (data: ArrayBuffer) => void;
  const delayed = new File([bytes], files[0].name);
  delayed.arrayBuffer = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  const before = await snapshot();
  const result = check(manifest, [delayed]);
  while (!complete) await new Promise((resolve) => setTimeout(resolve, 0));
  installationRuntime.activate({ ...owner, binding_epoch: owner.binding_epoch + 1 });
  complete(bytes.buffer);
  await expect(result).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect(await snapshot()).toEqual(before);
});

it("keeps journal and originals unresolved after an external read failure", async () => {
  const before = await snapshot();
  const broken = new File([bytes], files[0].name);
  broken.arrayBuffer = async () => {
    throw new DOMException("synthetic", "NotReadableError");
  };
  await expect(check(manifest, [broken])).rejects.toBeDefined();
  expect(await snapshot()).toEqual(before);
});
