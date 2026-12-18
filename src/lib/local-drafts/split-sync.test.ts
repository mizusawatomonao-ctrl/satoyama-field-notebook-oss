import "fake-indexeddb/auto";
import { ensureCurrent } from "@/lib/original-vault/vault";
import {
  readLocalCustodyInventory,
  openCustodyBlob,
  preservationReminder,
} from "@/lib/original-vault/custody-inventory";
import { checkExternalBytes } from "@/lib/media/original-custody/browser";
import {
  makeLocalCustodyManifest,
  readLocalCustodyManifest,
  parseLocalCustodyManifest,
  localManifestMatchesResults,
  localManifestTargets,
  pendingResult,
  verifyLocalCustodyManifest,
} from "@/lib/original-vault/custody-manifest";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
vi.mock("@/lib/field/vlf-sync-actions", () => ({ syncVlfObservation: vi.fn() }));
vi.mock("@/lib/installation/namespace", () => ({ resolveActiveNamespace: vi.fn() }));
import { installationRuntime } from "@/lib/installation/runtime";
import { TEST_NAMESPACE, activateTestNamespace } from "@/lib/queue/test-fixtures";
import {
  getQueueDb,
  closeQueueDatabasesForTests,
  namespacedRecordId,
  type ActiveNamespace,
} from "@/lib/queue/db";
import { detachOriginal, getDraft, listDraftOriginals } from "./store";
import { V2Recorder } from "./v2-recorder";
import { SplitSync, type SplitSyncDependencies } from "./split-sync";
import { getCapturedSync, beginCapturedMedia, storeCapturedJournal } from "./split-sync-store";
import type { DraftContent } from "./types";
import type { Intent, Reservation, Receipt, UploadResult } from "@/lib/media/native-v2/contract";
import type { OperationDependencies } from "@/lib/media/native-v2/operation";
import { inventoryCustody, prepareCustodyExport } from "@/lib/custody/protocol";
import { ObservationDiscardController, discardTargetHash } from "./observation-discard";
import {
  listBulkRecords,
  exportBulkOriginals,
  canBulkSend,
  canBulkSendUnsent,
  sendBulkMedia,
  type BulkTarget,
} from "./bulk-media";

let owner: ActiveNamespace;
const survey = "00000000-0000-4000-8000-000000000005";
const content: DraftContent = {
  survey_id: survey,
  session_id: null,
  form_values: {
    location_id: "",
    observed_at: "2026-11-09T13:00",
    current_vernacular_name: "",
    current_scientific_name: "",
    taxonomic_group: "",
    presence: "present",
    count_value: "",
    count_basis: "not_counted",
    abundance_text: "",
    identification_status: "unidentified",
    location_visibility: "exact",
    notes: "",
  },
};
const token = () => installationRuntime.capture(owner)!;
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
async function capture(mimes = ["image/jpeg", "video/mp4"]) {
  const recorder = new V2Recorder(owner, survey);
  await recorder.receive(
    mimes.map(
      (m) =>
        new File([`original ${m}`], m.startsWith("video") ? "clip.mp4" : "photo.jpg", {
          type: m,
          lastModified: 1,
        }),
    ),
    "capture_input",
    content,
  );
  await recorder.save(content);
  return recorder.getSnapshot().draft!;
}
function fixture() {
  const parents = new Map<string, string>();
  const reservations = new Map<string, Reservation>();
  const receipts = new Map<string, Receipt>();
  const objects = new Set<string>();
  const calls: string[] = [];
  let loseBody = false,
    loseFinalize = false,
    denied = false;
  const body = vi.fn(async (input: unknown) => {
    const i = input as { payload: { client_sync_id: string }; inspect_only: boolean };
    calls.push(i.inspect_only ? "inspect-body" : "body");
    if (denied) return { ok: false as const, reason: "UNAVAILABLE" as const };
    const id = parents.get(i.payload.client_sync_id) ?? crypto.randomUUID();
    parents.set(i.payload.client_sync_id, id);
    if (loseBody) {
      loseBody = false;
      throw new Error("lost response");
    }
    return { ok: true as const, id };
  });
  const call = vi.fn(async (input: unknown): Promise<UploadResult> => {
    const i = input as Intent & { action: string; reservationId: string };
    calls.push(i.action);
    if (denied) throw new Error("refused");
    if (i.action === "reserve") {
      let r = reservations.get(i.operationId);
      if (!r) {
        r = {
          id: crypto.randomUUID(),
          operation_id: i.operationId,
          observation_id: i.observationId,
          storage_bucket: "v2-media",
          storage_path: crypto.randomUUID(),
          expected_size_bytes: i.size,
          expected_mime_type: i.mime,
          expected_sha256: i.sha256,
          expires_at: "2099-01-01T00:00:00Z",
          state: "reserved",
        };
        reservations.set(i.operationId, r);
      }
      return { status: "reserved", reservation: r };
    }
    const r = reservations.get(i.operationId)!;
    if (receipts.has(i.operationId))
      return { status: "finalized", receipt: receipts.get(i.operationId)! };
    if (i.action === "reconcile")
      return { status: objects.has(r.storage_path) ? "matched" : "missing", reservation: r };
    const receipt: Receipt = {
      id: crypto.randomUUID(),
      reservation_id: r.id,
      operation_id: r.operation_id,
      media_asset_id: crypto.randomUUID(),
      verified_size_bytes: r.expected_size_bytes,
      verified_mime_type: r.expected_mime_type,
      verified_sha256: r.expected_sha256,
      finalized_at: new Date().toISOString(),
    };
    receipts.set(i.operationId, receipt);
    if (loseFinalize) {
      loseFinalize = false;
      throw new Error("unknown finalize");
    }
    return { status: "finalized", receipt };
  });
  const upload = vi.fn(async (path: string) => {
    calls.push("upload");
    objects.add(path);
    return { data: null, error: null };
  });
  let chain = Promise.resolve();
  const deps: SplitSyncDependencies = {
    verify: async () => owner,
    body,
    media: () => ({
      assertCurrent: () => {},
      call,
      storage: { from: () => ({ upload }) } as unknown as OperationDependencies["storage"],
    }),
    lock: async (_name, work) => {
      const previous = chain;
      let done!: () => void;
      chain = new Promise<void>((resolve) => (done = resolve));
      await previous;
      try {
        return await work();
      } finally {
        done();
      }
    },
  };
  return {
    deps,
    body,
    call,
    upload,
    calls,
    parents,
    reservations,
    receipts,
    loseBody: () => (loseBody = true),
    loseFinalize: () => (loseFinalize = true),
    deny: () => (denied = true),
  };
}

it("a deleted operation becomes terminal only for that photo and the batch sends its sibling without erasing originals", async () => {
  const draft = await capture();
  const f = fixture(),
    service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const ids = (await getCapturedSync(owner, token(), draft.draft_id)).sync!.media.map(
    (m) => m.link_operation_id,
  );
  const originals = await Promise.all(
    (await db().original_blobs.toArray()).map(async (b) => [b.id, await b.blob.text()]),
  );
  const call = f.call.getMockImplementation()!;
  let deleted = false;
  f.call.mockImplementation(async (input) => {
    if (!deleted) {
      deleted = true;
      return { status: "deleted" };
    }
    return call(input);
  });
  const record = (await listBulkRecords(owner, token())).find((r) => r.draftId === draft.draft_id)!;
  const progress = vi.fn();
  expect(
    await sendBulkMedia(
      owner,
      token(),
      record.media.map((media) => ({ record, media })),
      new AbortController().signal,
      progress,
      service,
    ),
  ).toBe(true);
  expect(progress.mock.calls).toEqual([
    [1, 1],
    [2, 1],
  ]);
  const result = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(result.media.map((m) => m.state)).toEqual(["deleted", "finalized"]);
  expect(
    await Promise.all(
      (await db().original_blobs.toArray()).map(async (b) => [b.id, await b.blob.text()]),
    ),
  ).toEqual(originals);
  const count = f.call.mock.calls.length;
  const restarted = new SplitSync(owner, f.deps);
  await restarted.sendMedia(draft.draft_id, ids);
  expect(f.call).toHaveBeenCalledTimes(count);
  service.dispose();
  restarted.dispose();
});

it("explicit resume retains nonce/permit history across lost replies without touching Vault, links or later originals", async () => {
  const draft = await capture();
  const f = fixture(),
    service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const ids = row.media.map((m) => m.link_operation_id),
    beforeDrafts = await db().observation_drafts.toArray(),
    beforeLinks = await db().draft_original_links.toArray();
  const beforeBytes = await Promise.all(
    (await db().original_blobs.toArray()).map(async (b) => [b.id, await b.blob.text()]),
  );
  const call = f.call.getMockImplementation()!;
  let lost = true;
  const permits = new Map<string, import("@/lib/media/native-v2/contract").ResumePermit>();
  f.call.mockImplementation(async (input) => {
    const i = input as { action: string; operationId: string; requestId: string };
    const r = f.reservations.get(i.operationId);
    if (i.action === "reconcile" && !f.receipts.has(i.operationId)) return { status: "expired" };
    if (i.action === "resume") {
      const p = permits.get(i.requestId) ?? {
        id: crypto.randomUUID(),
        request_id: i.requestId,
        reservation_id: r!.id,
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      };
      permits.set(i.requestId, p);
      if (lost) {
        lost = false;
        throw new Error("lost permit acknowledgment");
      }
      return { status: "resumable", reservation: r!, permit: p };
    }
    return call(input);
  });
  await service.sendMedia(draft.draft_id, ids, true);
  const stopped = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(stopped.media[0].resume_requests).toHaveLength(1);
  expect(stopped.media[0].resume_requests![0].permit).toBeUndefined();
  expect(stopped.media[1]).toEqual(row.media[1]);
  expect(f.upload).not.toHaveBeenCalled();
  await new SplitSync(owner, f.deps).sendMedia(draft.draft_id, [ids[0]]);
  expect(permits.size).toBe(1);
  expect(f.upload).not.toHaveBeenCalled();
  await new SplitSync(owner, f.deps).sendMedia(draft.draft_id, [ids[0]], true);
  const final = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(final.media[0].state).toBe("finalized");
  expect(final.media[0].intent).toEqual(stopped.media[0].intent);
  expect(final.media[0].reservation).toEqual(stopped.media[0].reservation);
  expect(final.media[0].resume_requests).toHaveLength(1);
  expect(final.media[0].resume_requests![0].permit!.id).toBe([...permits.values()][0].id);
  await expect(
    storeCapturedJournal(
      owner,
      token(),
      draft.draft_id,
      ids[0],
      JSON.stringify({
        intent: final.media[0].intent,
        reservation: final.media[0].reservation,
        resume_requests: [],
      }),
    ),
  ).rejects.toThrow();
  expect(await db().observation_drafts.toArray()).toEqual(beforeDrafts);
  expect(await db().draft_original_links.toArray()).toEqual(beforeLinks);
  expect(
    await Promise.all(
      (await db().original_blobs.toArray()).map(async (b) => [b.id, await b.blob.text()]),
    ),
  ).toEqual(beforeBytes);
});

it("bulk lists thirty committed photo observations with one validated metadata snapshot and no operation creation", async () => {
  // Seed this reader's boundary from a real committed capture. Repeating all
  // recorder recovery/verification operations belongs to the 31-record UI E2E.
  const draft = await capture(["image/jpeg"]);
  const link = (await db().draft_original_links.toArray())[0];
  const original = (await db().local_originals.toArray())[0];
  const binary = (await db().original_blobs.toArray())[0];
  await db().transaction("rw", db().tables, async () => {
    for (let i = 1; i < 30; i++) {
      const draftId = crypto.randomUUID(),
        linkId = crypto.randomUUID();
      const localId = crypto.randomUUID() as typeof original.local_id;
      const draftKey = namespacedRecordId(owner, draftId),
        originalKey = namespacedRecordId(owner, localId);
      await db().observation_drafts.add({
        ...draft,
        id: draftKey,
        draft_id: draftId,
        v2_capture: {
          ...draft.v2_capture!,
          observation_local_id: crypto.randomUUID(),
          commit: {
            ...draft.v2_capture!.commit!,
            operation_id: crypto.randomUUID(),
            link_operation_ids: [linkId],
          },
        },
      });
      await db().local_originals.add({ ...original, id: originalKey, local_id: localId });
      await db().original_blobs.add({ ...binary, id: originalKey, local_id: localId });
      await db().draft_original_links.add({
        ...link,
        id: namespacedRecordId(owner, linkId),
        link_operation_id: linkId,
        draft_id: draftId,
        draft_key: draftKey,
        local_original_id: localId,
        original_key: originalKey,
        active_original_key: originalKey,
        active_order_key: `${draftKey}:0`,
      });
    }
  });
  expect(await listBulkRecords(owner, token())).toHaveLength(30);
  expect(await db().captured_sync.count()).toBe(0);
});

it("bulk exports same-name JPEG/MP4 sequentially with byte-identical receipts and manifest, without changing any store", async () => {
  await capture();
  await capture();
  const before = await Promise.all(
    db().tables.map(async (table) => ({ name: table.name, rows: await table.toArray() })),
  );
  const records = await listBulkRecords(owner, token());
  expect(records).toHaveLength(2);
  const targets = records.flatMap((record) => record.media.map((media) => ({ record, media })));
  const written = new Map<string, Blob>();
  let active = 0;
  const manifest = await exportBulkOriginals(
    owner,
    token(),
    targets,
    new AbortController().signal,
    async (name, blob, check) => {
      expect(++active).toBe(1);
      check();
      written.set(name, blob);
      active--;
    },
    () => {},
  );
  expect(manifest.entries).toHaveLength(4);
  expect(new Set(manifest.entries.map((e) => e.filename)).size).toBe(4);
  expect(manifest.external_preservation).toBe("not_confirmed");
  expect(JSON.parse(await written.get("manifest.json")!.text())).toEqual(manifest);
  for (const entry of manifest.entries) {
    expect(entry.state).toBe("write_closed");
    const blob = written.get(entry.filename)!;
    const stored = await db().original_blobs.get(
      (await db().local_originals.toArray()).find((o) => o.local_id === entry.local_original_id)!
        .id,
    );
    expect(await blob.arrayBuffer()).toEqual(await stored!.blob.arrayBuffer());
    expect(blob.size).toBe(entry.receipt.size_bytes);
    expect(blob.type).toBe(entry.receipt.mime_type);
  }
  expect(
    await Promise.all(
      db().tables.map(async (table) => ({ name: table.name, rows: await table.toArray() })),
    ),
  ).toEqual(before);
  expect(await db().captured_sync.count()).toBe(0);
});

it.each(["stop", "missing", "checksum", "generation"])(
  "bulk export %s leaves unconfirmed manifest entries and never discards originals",
  async (fault) => {
    await capture();
    const records = await listBulkRecords(owner, token());
    const targets = records.flatMap((record) => record.media.map((media) => ({ record, media })));
    const heldToken = token();
    if (fault === "missing")
      await db().original_blobs.delete((await db().local_originals.toArray())[0].id);
    if (fault === "checksum") {
      const original = (await db().local_originals.toArray())[0];
      await db().original_blobs.update(original.id, {
        blob: new Blob([new Uint8Array(original.size_bytes)], { type: original.mime_type }),
      });
    }
    const before = await db().local_originals.toArray();
    let lastManifest = "";
    const files: string[] = [];
    const signal = new AbortController();
    await expect(
      exportBulkOriginals(
        owner,
        heldToken,
        targets,
        signal.signal,
        async (name, blob) => {
          if (name === "manifest.json") lastManifest = await blob.text();
          else {
            files.push(name);
            if (fault === "generation") installationRuntime.invalidate(owner);
          }
        },
        () => {
          if (fault === "stop") signal.abort();
        },
      ),
    ).rejects.toThrow();
    expect(files.length).toBeLessThanOrEqual(1);
    expect(
      JSON.parse(lastManifest).entries.some((e: { state: string }) => e.state === "not_confirmed"),
    ).toBe(true);
    expect(await db().local_originals.toArray()).toEqual(before);
  },
);

it("only marks the attempted original sending and safely resumes intent without reservation", async () => {
  const draft = await capture();
  const f = fixture();
  const engine = new SplitSync(owner, f.deps);
  await engine.syncBody(draft.draft_id);
  const current = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const ids = current.media.map((m) => m.link_operation_id);
  // Simulate process exit after intent commit, before any reserve request.
  const consent = await beginCapturedMedia(owner, token(), draft.draft_id, [ids[0]]);
  expect(f.call).not.toHaveBeenCalled();
  f.loseFinalize();
  await engine.sendMedia(draft.draft_id, ids);
  const stopped = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(stopped.media[0].intent).toEqual(consent.media[0].intent);
  expect(stopped.media[0].state).toBe("uncertain");
  expect(stopped.media[1]).toEqual(current.media[1]);
  await new SplitSync(owner, f.deps).sendMedia(draft.draft_id, ids);
  expect(f.upload).toHaveBeenCalledTimes(2);
  expect(f.reservations.size).toBe(2);
  const finalized = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  await new SplitSync(owner, f.deps).sendMedia(draft.draft_id, ids);
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync!).toEqual(finalized);
  expect(f.upload).toHaveBeenCalledTimes(2);
});

it("recovers a lost reserve response with the same intent and preserves Vault bytes", async () => {
  const draft = await capture(["image/jpeg"]);
  const f = fixture();
  const engine = new SplitSync(owner, f.deps);
  await engine.syncBody(draft.draft_id);
  const ids = (await getCapturedSync(owner, token(), draft.draft_id)).sync!.media.map(
    (m) => m.link_operation_id,
  );
  const before = await db().original_blobs.toArray();
  const call = f.call.getMockImplementation()!;
  f.call.mockImplementationOnce(async (input) => {
    await call(input);
    throw new Error("reserve response lost");
  });
  await engine.sendMedia(draft.draft_id, ids);
  const held = (await getCapturedSync(owner, token(), draft.draft_id)).sync!.media[0];
  expect(held.intent).not.toBeNull();
  expect(held.reservation).toBeNull();
  expect(f.upload).not.toHaveBeenCalled();
  await new SplitSync(owner, f.deps).sendMedia(draft.draft_id, ids);
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync!.media[0].intent).toEqual(
    held.intent,
  );
  expect(f.reservations.size).toBe(1);
  expect(f.upload).toHaveBeenCalledTimes(1);
  expect(await db().original_blobs.toArray()).toEqual(before);
});

it("bulk sends only selected links of synced bodies, skips finalized receipts and keeps every other original unsent", async () => {
  const drafts = [await capture(), await capture(), await capture()];
  const f = fixture();
  const engine = new SplitSync(owner, f.deps);
  await engine.syncBody(drafts[0].draft_id);
  await engine.syncBody(drafts[1].draft_id);
  const records = await listBulkRecords(owner, token());
  const ready = records.filter((r) => r.bodyState === "synced");
  const selection = ready.map((record) => ({ record, media: record.media[0] }));
  expect(
    records
      .filter((r) => r.bodyState !== "synced")
      .every((r) => r.media.every((m) => !canBulkSend(r, m))),
  ).toBe(true);
  const pending = records.find((r) => r.bodyState !== "synced")!;
  await expect(
    sendBulkMedia(
      owner,
      token(),
      [{ record: pending, media: pending.media[0] }],
      new AbortController().signal,
      () => {},
      new SplitSync(owner, f.deps),
    ),
  ).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled();
  expect(
    await sendBulkMedia(owner, token(), selection, new AbortController().signal, () => {}, engine),
  ).toBe(true);
  expect(f.upload).toHaveBeenCalledTimes(2);
  expect(
    await sendBulkMedia(
      owner,
      token(),
      selection,
      new AbortController().signal,
      () => {},
      new SplitSync(owner, f.deps),
    ),
  ).toBe(true);
  expect(f.upload).toHaveBeenCalledTimes(2);
  for (const r of ready) {
    const sidecar = (await getCapturedSync(owner, token(), r.draftId)).sync!;
    expect(sidecar.media[0].receipt).not.toBeNull();
    expect(sidecar.media[1].consented_at).toBeNull();
  }
});

it("bulk stops at unknown, permits unsent-only rescue, then reconciles the held operation without duplicate upload", async () => {
  const drafts = [await capture(["image/jpeg"]), await capture(["video/mp4"])];
  const f = fixture();
  const engine = new SplitSync(owner, f.deps);
  for (const d of drafts) await engine.syncBody(d.draft_id);
  const targets: BulkTarget[] = (await listBulkRecords(owner, token())).map((record) => ({
    record,
    media: record.media[0],
  }));
  f.loseFinalize();
  expect(
    await sendBulkMedia(owner, token(), targets, new AbortController().signal, () => {}, engine),
  ).toBe(false);
  const first = (await getCapturedSync(owner, token(), targets[0].record.draftId)).sync!.media[0];
  expect(first.state).toBe("uncertain");
  expect(
    (await getCapturedSync(owner, token(), targets[1].record.draftId)).sync!.media[0].consented_at,
  ).toBeNull();
  expect(f.upload).toHaveBeenCalledTimes(1);
  const rescue = (await listBulkRecords(owner, token())).flatMap((record) =>
    record.media
      .filter((media) => canBulkSendUnsent(record, media))
      .map((media) => ({ record, media })),
  );
  expect(rescue).toHaveLength(1);
  expect(
    await sendBulkMedia(
      owner,
      token(),
      rescue,
      new AbortController().signal,
      () => {},
      new SplitSync(owner, f.deps),
    ),
  ).toBe(true);
  expect((await getCapturedSync(owner, token(), targets[0].record.draftId)).sync!.media[0]).toEqual(
    first,
  );
  expect(f.upload).toHaveBeenCalledTimes(2);
  expect(
    await sendBulkMedia(
      owner,
      token(),
      targets,
      new AbortController().signal,
      () => {},
      new SplitSync(owner, f.deps),
    ),
  ).toBe(true);
  expect(
    (await getCapturedSync(owner, token(), targets[0].record.draftId)).sync!.media[0].intent,
  ).toEqual(first.intent);
  expect(f.reservations.size).toBe(2);
  expect(f.upload).toHaveBeenCalledTimes(2);
});

it("bulk refuses altered parent/link selection and stops on runtime loss before the next Media", async () => {
  const drafts = [await capture(["image/jpeg"]), await capture(["image/jpeg"])];
  const f = fixture();
  for (const d of drafts) await new SplitSync(owner, f.deps).syncBody(d.draft_id);
  const targets = (await listBulkRecords(owner, token())).map((record) => ({
    record,
    media: record.media[0],
  }));
  await expect(
    sendBulkMedia(
      owner,
      token(),
      [{ record: targets[0].record, media: targets[1].media }],
      new AbortController().signal,
      () => {},
      new SplitSync(owner, f.deps),
    ),
  ).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled();
  const heldToken = token();
  await expect(
    sendBulkMedia(
      owner,
      heldToken,
      targets,
      new AbortController().signal,
      () => installationRuntime.invalidate(owner),
      new SplitSync(owner, f.deps),
    ),
  ).rejects.toThrow();
  expect(f.upload).toHaveBeenCalledTimes(1);
  expect(
    await listBulkRecords({ ...owner, binding_id: crypto.randomUUID() }, heldToken).catch(
      () => null,
    ),
  ).toBeNull();
});

it("automatically eligible body uses A's stable ID; no Media request until explicit consent; mixed originals stay immutable", async () => {
  const draft = await capture();
  const before = await db().local_originals.toArray();
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await Promise.all([service.syncBody(draft.draft_id), service.syncBody(draft.draft_id)]);
  expect(f.body).toHaveBeenCalledTimes(1);
  expect(f.call).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.parents.has(draft.v2_capture!.observation_local_id)).toBe(true);
  let row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(row.body_state).toBe("synced");
  expect(row.media.every((m) => m.consented_at === null && m.state === "unsent")).toBe(true);
  await service.sendMedia(
    draft.draft_id,
    row.media.map((m) => m.link_operation_id),
  );
  row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(row.media.every((m) => m.receipt && m.state === "finalized")).toBe(true);
  expect(f.upload).toHaveBeenCalledTimes(2);
  for (const m of row.media)
    expect(f.reservations.get(m.intent!.operationId)?.observation_id).toBe(
      row.observation_server_id,
    );
  expect(await db().local_originals.toArray()).toEqual(before);
  expect(await db().observation_drafts.get(draft.id)).toEqual(draft);
  expect(await db().queue_items.count()).toBe(0);
  const custody = await inventoryCustody(owner, token(), async () => owner);
  expect(custody.unresolved_draft_ids).toEqual([]);
  expect(custody.retention_only_original_ids).toHaveLength(2);
});
it("lost body acknowledgment retries the same client_sync_id after reload, with one parent", async () => {
  const draft = await capture([]);
  const f = fixture();
  f.loseBody();
  await expect(new SplitSync(owner, f.deps).syncBody(draft.draft_id)).rejects.toThrow();
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync?.body_state).toBe(
    "uncertain",
  );
  closeQueueDatabasesForTests();
  await new SplitSync(owner, f.deps).syncBody(draft.draft_id);
  expect(f.parents.size).toBe(1);
  expect(f.call).not.toHaveBeenCalled();
});
it("unknown finalize and browser restart retain operation/reservation and reconcile without another upload", async () => {
  const draft = await capture(["video/mp4"]);
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  let row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  f.loseFinalize();
  await service.sendMedia(draft.draft_id, [row.media[0].link_operation_id]);
  row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(row.media[0].state).toBe("uncertain");
  const operation = row.media[0].intent!.operationId;
  const reservation = row.media[0].reservation!.id;
  closeQueueDatabasesForTests();
  await new SplitSync(owner, f.deps).sendMedia(draft.draft_id, [row.media[0].link_operation_id]);
  row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(row.media[0]).toMatchObject({
    state: "finalized",
    intent: { operationId: operation },
    reservation: { id: reservation },
  });
  expect(f.upload).toHaveBeenCalledTimes(1);
  expect(f.reservations.size).toBe(1);
});
it("quota writing consent or journal stops before reserve/upload and leaves A intact", async () => {
  const draft = await capture(["image/jpeg"]);
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof put>
  ) {
    if (this.name === "captured_sync") throw new DOMException("synthetic", "QuotaExceededError");
    return put.apply(this, args);
  });
  await expect(
    service.sendMedia(draft.draft_id, [row.media[0].link_operation_id]),
  ).rejects.toMatchObject({ code: "CAPACITY" });
  expect(f.call).not.toHaveBeenCalled();
  expect(await db().original_blobs.count()).toBe(1);
  expect(await db().observation_drafts.get(draft.id)).toEqual(draft);
});
it.each(["missing", "sha"])("%s original cannot enter R3", async (fault) => {
  const draft = await capture(["image/jpeg"]);
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const binary = (await db().original_blobs.toArray())[0];
  if (fault === "missing") await db().original_blobs.delete(binary.id);
  else
    await db().original_blobs.put({
      ...binary,
      blob: new Blob(["different bytes"], { type: "image/jpeg" }),
    });
  await expect(
    service.sendMedia(draft.draft_id, [row.media[0].link_operation_id]),
  ).rejects.toBeTruthy();
  expect(f.call).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
});
it("another observation's link cannot be selected, and new Account/binding/generation cannot access or send", async () => {
  const a = await capture(["image/jpeg"]),
    b = await capture(["video/mp4"]);
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await service.syncBody(a.draft_id);
  await service.syncBody(b.draft_id);
  const other = (await getCapturedSync(owner, token(), b.draft_id)).sync!;
  await expect(
    service.sendMedia(a.draft_id, [other.media[0].link_operation_id]),
  ).rejects.toBeTruthy();
  expect(f.call).not.toHaveBeenCalled();
  installationRuntime.invalidate(owner);
  await expect(service.syncBody(a.draft_id)).rejects.toBeTruthy();
  installationRuntime.activate({ ...owner, binding_epoch: 2 });
  await expect(
    getCapturedSync(
      { ...owner, binding_epoch: 2 },
      installationRuntime.capture({ ...owner, binding_epoch: 2 })!,
      a.draft_id,
    ),
  ).rejects.toBeTruthy();
});
it("unavailable Session/contributor cannot establish rejection or send Media; originals remain", async () => {
  const draft = await capture(["video/mp4"]);
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  f.deny();
  await service.syncBody(draft.draft_id);
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync?.body_state).toBe(
    "uncertain",
  );
  expect(f.call).not.toHaveBeenCalled();
  expect(await db().original_blobs.count()).toBe(1);
});
it("D manifest retains pending split operations and freezes further dispatch", async () => {
  const draft = await capture(["image/jpeg"]);
  const f = fixture();
  await new SplitSync(owner, f.deps).syncBody(draft.draft_id);
  await prepareCustodyExport(owner, token(), async () => owner, crypto.randomUUID());
  const journal = (await db().custody_journals.toArray())[0];
  expect(JSON.parse(journal.manifest_json!).captured_sync[0].observation_local_id).toBe(
    draft.v2_capture!.observation_local_id,
  );
  await expect(new SplitSync(owner, f.deps).sendMedia(draft.draft_id, [])).rejects.toBeTruthy();
  expect(f.call).not.toHaveBeenCalled();
});
it("late body acknowledgment cannot persist success into a different generation", async () => {
  const draft = await capture([]);
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const original = f.deps.body;
  let reached!: () => void;
  const entered = new Promise<void>((resolve) => (reached = resolve));
  f.deps.body = async (input) => {
    const result = await original(input);
    reached();
    await gate;
    return result;
  };
  const work = new SplitSync(owner, f.deps).syncBody(draft.draft_id);
  await entered;
  installationRuntime.invalidate(owner);
  activateTestNamespace(owner);
  release();
  await expect(work).rejects.toBeTruthy();
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync?.body_state).not.toBe(
    "synced",
  );
  f.deps.body = original;
  await new SplitSync(owner, f.deps).syncBody(draft.draft_id);
  expect(f.parents.size).toBe(1);
});
it("double Media start cannot reserve or upload a finalized original again", async () => {
  const draft = await capture(["image/jpeg"]),
    f = fixture(),
    service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const results = await Promise.allSettled([
    service.sendMedia(draft.draft_id, [row.media[0].link_operation_id]),
    service.sendMedia(draft.draft_id, [row.media[0].link_operation_id]),
  ]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(f.reservations.size).toBe(1);
  expect(f.upload).toHaveBeenCalledTimes(1);
});
it("A-only custody fingerprint keeps its pre-B shape for prepared v5 exports", async () => {
  await capture(["image/jpeg"]);
  await prepareCustodyExport(owner, token(), async () => owner, crypto.randomUUID());
  const journal = (await db().custody_journals.toArray())[0];
  expect(JSON.parse(journal.frozen_inventory)).not.toHaveProperty("captured");
  expect(JSON.parse(journal.manifest_json!)).not.toHaveProperty("captured_sync");
});
it("global foreground scan handles committed bodies across Sessions without Media or legacy Queue", async () => {
  const a = await capture(["image/jpeg"]),
    f = fixture();
  await capture(["video/mp4"]);
  await new SplitSync(owner, f.deps).syncPendingBodies();
  expect(f.parents.size).toBe(2);
  expect(f.call).not.toHaveBeenCalled();
  expect((await getCapturedSync(owner, token(), a.draft_id)).sync?.body_state).toBe("synced");
  expect(await db().queue_items.count()).toBe(0);
});
it("UNAVAILABLE after server acceptance persists uncertain and background retry after restart reuses the same ID", async () => {
  const draft = await capture(["image/jpeg"]),
    f = fixture(),
    body = f.deps.body;
  let lost = true;
  f.deps.body = async (input) => {
    const receipt = await body(input);
    if (lost) {
      lost = false;
      return { ok: false, reason: "UNAVAILABLE" };
    }
    return receipt;
  };
  await new SplitSync(owner, f.deps).syncBody(draft.draft_id);
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync?.body_state).toBe(
    "uncertain",
  );
  expect(f.parents.size).toBe(1);
  closeQueueDatabasesForTests();
  await new SplitSync(owner, f.deps).syncPendingBodies();
  const row = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  expect(row.body_state).toBe("synced");
  expect(row.observation_server_id).toBe(f.parents.get(draft.v2_capture!.observation_local_id));
  expect(f.parents.size).toBe(1);
  expect(f.call).not.toHaveBeenCalled();
  expect(await db().original_blobs.count()).toBe(1);
});
it("only an explicit payload conflict is refused and omitted from automatic retry", async () => {
  const draft = await capture([]),
    f = fixture();
  f.deps.body = vi.fn(async () => ({ ok: false as const, reason: "CONFLICT" as const }));
  await new SplitSync(owner, f.deps).syncBody(draft.draft_id);
  expect((await getCapturedSync(owner, token(), draft.draft_id)).sync?.body_state).toBe("refused");
  await new SplitSync(owner, f.deps).syncPendingBodies();
  expect(f.deps.body).toHaveBeenCalledTimes(1);
  expect(f.call).not.toHaveBeenCalled();
});

it("after owner discard, continuous new captures, cross-observation selected bulk sync, unknown reconciliation and D export remain usable", async () => {
  const obsolete = await capture(["image/jpeg"]),
    protectedDraft = await capture(["image/jpeg"]);
  const f = fixture();
  const sync = new SplitSync(owner, f.deps);
  await sync.syncPendingBodies();
  const protectedRecord = (await getCapturedSync(owner, token(), protectedDraft.draft_id)).sync!;
  await sync.sendMedia(
    protectedDraft.draft_id,
    protectedRecord.media.map((m) => m.link_operation_id),
  );
  const protectedBefore = await getCapturedSync(owner, token(), protectedDraft.draft_id);
  const receiptBefore = [...f.receipts.entries()];
  vi.stubGlobal("navigator", { userAgent: "iPhone", locks: {} });
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_ENABLED", "true");
  vi.stubEnv(
    "NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS",
    [
      await discardTargetHash(owner, obsolete.draft_id, obsolete.v2_capture!.observation_local_id),
      await discardTargetHash(
        owner,
        protectedDraft.draft_id,
        protectedDraft.v2_capture!.observation_local_id,
      ),
    ].join(","),
  );
  try {
    const storage = { length: 0, key: () => null, getItem: () => null } as unknown as Storage;
    const scopeValues = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => scopeValues.get(key) ?? null,
      setItem: (key: string, value: string) => scopeValues.set(key, value),
    });
    const discard = new ObservationDiscardController(owner, storage, {
      verify: async () => owner,
      lock: f.deps.lock,
    });
    await discard.designate({
      version: 1,
      environment: false,
      surveys: [],
      sessions: [],
      records: [
        { draftId: obsolete.draft_id, observationId: obsolete.v2_capture!.observation_local_id },
      ],
    });
    await expect(discard.preview(protectedDraft.draft_id)).rejects.toThrow();
    const p = await discard.preview(obsolete.draft_id);
    await discard.discard(p, {
      closedOldScreensAndUpdated: true,
      reviewedTargetAndLoss: true,
      irreversibleDelete: true,
    });
    expect([...f.receipts.entries()]).toEqual(receiptBefore);
    expect(f.parents.size).toBe(2); // Deletion never invokes a server delete/write.
    expect(await getCapturedSync(owner, token(), protectedDraft.draft_id)).toEqual(protectedBefore);
    const next = [
      await capture(["image/jpeg", "video/mp4"]),
      await capture(["image/jpeg", "video/mp4"]),
    ];
    await sync.syncPendingBodies();
    const records = (await listBulkRecords(owner, token())).filter((r) =>
      next.some((d) => d.draft_id === r.draftId),
    );
    const selected = records.map((record) => ({ record, media: record.media[0] }));
    f.loseFinalize();
    expect(
      await sendBulkMedia(owner, token(), selected, new AbortController().signal, () => {}, sync),
    ).toBe(false);
    const held = (await getCapturedSync(owner, token(), selected[0].record.draftId)).sync!.media[0];
    expect(held.state).toBe("uncertain");
    closeQueueDatabasesForTests();
    expect(
      await sendBulkMedia(
        owner,
        token(),
        selected,
        new AbortController().signal,
        () => {},
        new SplitSync(owner, f.deps),
      ),
    ).toBe(true);
    for (const r of records) {
      const after = (await getCapturedSync(owner, token(), r.draftId)).sync!;
      expect(after.media[0].receipt).not.toBeNull();
      expect(after.media[1].consented_at).toBeNull();
    }
    expect(
      (await getCapturedSync(owner, token(), selected[0].record.draftId)).sync!.media[0].intent,
    ).toEqual(held.intent);
    expect(f.reservations.size).toBe(3);
    expect(f.upload).toHaveBeenCalledTimes(3);
    expect(await db().original_blobs.count()).toBe(5);
    await expect(sync.syncBody(obsolete.draft_id)).rejects.toThrow();
    await expect(sync.sendMedia(obsolete.draft_id, [p.media[0].id])).rejects.toThrow();
    await prepareCustodyExport(owner, token(), async () => owner, crypto.randomUUID());
    const manifest = (await db().custody_journals.toArray())[0].manifest_json!;
    expect(manifest).not.toContain(obsolete.draft_id);
    expect(manifest).toContain(next[0].draft_id);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it("exports a scoped snapshot of native photo and video lineage without modifying any accepted evidence", async () => {
  const draft = await capture();
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const staged = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const mixed = await readLocalCustodyInventory(owner, token());
  expect(mixed.map((item) => item.state)).toEqual(["unsent", "unsent"]);
  await service.sendMedia(
    draft.draft_id,
    staged.media.map((item) => item.link_operation_id),
  );
  service.dispose();

  const current = token();
  const before = await db().captured_sync.toArray();
  const rows = await readLocalCustodyInventory(owner, current);
  expect(rows).toHaveLength(2);
  const originals = rows.map((row) => row.original!);
  const results = {};
  for (const row of rows) {
    expect(row.state).toBe("finalized");
    const original = row.original!;
    const blob = await openCustodyBlob(owner, current, row.id, original);
    const check = () => ensureCurrent(owner, current);
    expect(await checkExternalBytes(blob, original.size, original.digest.value, check)).toBe(
      "match",
    );
    const changed = new File([new Uint8Array(blob.size)], original.originalFilename!);
    expect(await checkExternalBytes(changed, original.size, original.digest.value, check)).toBe(
      "mismatch",
    );
  }
  const expected = makeLocalCustodyManifest(crypto.randomUUID(), "本人のFiles", originals, results);
  const external = await readLocalCustodyManifest(
    new File([JSON.stringify(expected)], "custody.json"),
  );
  expect(localManifestTargets(external, originals)).toEqual(rows.map((row) => row.id));
  expect(() => verifyLocalCustodyManifest(external, expected)).not.toThrow();
  expect(external.files[0].associations[0]).toMatchObject({
    survey,
    observationClientId: staged.observation_local_id,
    observation: staged.observation_server_id,
    draft: draft.draft_id,
    commit: { id: draft.v2_capture!.commit!.operation_id },
    bodyAtCapture: { survey_id: survey, observed_at: content.form_values.observed_at },
  });
  expect(JSON.stringify(external)).not.toMatch(
    /storage_path|storage_bucket|binding_id|participant_id|auth_context_id|access_token|signed_url/,
  );
  for (const changed of [
    { ...external, version: 2 },
    { ...external, files: [external.files[0], external.files[0]] },
    { ...external, files: [{ ...external.files[0], intake: undefined }] },
    { ...external, files: [{ ...external.files[0], size: external.files[0].size + 1 }] },
    { ...external, files: [{ ...external.files[0], associations: [] }] },
    { ...external, schema: "satoyama-owner-original-custody" },
  ])
    expect(() => parseLocalCustodyManifest(changed)).toThrow();
  const fewer = parseLocalCustodyManifest({ ...external, files: external.files.slice(0, 1) });
  expect(() => verifyLocalCustodyManifest(fewer, expected)).toThrow(
    "local_custody_manifest_mismatch",
  );
  expect(() => verifyLocalCustodyManifest(expected, fewer)).toThrow(
    "local_custody_manifest_mismatch",
  );
  const matched = {
    ...pendingResult,
    source: "verified",
    readback: "match",
    checkedAt: "2026-12-04T00:00:00.000Z",
    externalFilename: "preserved.jpg",
  } as const;
  const currentResults = { [originals[0].id]: matched };
  expect(localManifestMatchesResults(external, currentResults)).toBe(false);
  const partial = makeLocalCustodyManifest(
    expected.operationId,
    expected.location,
    originals,
    currentResults,
  );
  expect(
    localManifestMatchesResults(partial, {
      [originals[0].id]: { ...matched, checkedAt: "2026-12-04T01:00:00.000Z" },
    }),
  ).toBe(true);
  expect(
    localManifestMatchesResults(partial, {
      [originals[0].id]: { ...matched, externalFilename: "other.jpg" },
    }),
  ).toBe(false);
  const wrongCommit = structuredClone(external);
  wrongCommit.files[0].associations[0].commit.id = crypto.randomUUID();
  expect(() => localManifestTargets(wrongCommit, originals)).toThrow(
    "local_custody_target_changed",
  );
  expect(await db().captured_sync.toArray()).toEqual(before);
  expect(await db().original_blobs.count()).toBe(2);
  expect(await db().observation_discards.count()).toBe(0);

  installationRuntime.invalidate(owner);
  await expect(openCustodyBlob(owner, current, rows[0].id, originals[0])).rejects.toThrow();
  const newBinding = { ...owner, binding_epoch: owner.binding_epoch + 1 };
  activateTestNamespace(newBinding);
  const newToken = installationRuntime.capture(newBinding)!;
  expect(await readLocalCustodyInventory(newBinding, newToken)).toEqual([]);
  const other = {
    ...newBinding,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
  };
  activateTestNamespace(other);
  const otherRows = await readLocalCustodyInventory(other, installationRuntime.capture(other)!);
  expect(otherRows).toEqual([]);
  expect(() => localManifestTargets(external, [])).toThrow("local_custody_target_changed");
});

it("reports a missing Vault binary without suppressing siblings and grades only elapsed Session days", async () => {
  const draft = await capture();
  const f = fixture();
  const service = new SplitSync(owner, f.deps);
  await service.syncBody(draft.draft_id);
  const staged = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  await service.sendMedia(
    draft.draft_id,
    staged.media.map((item) => item.link_operation_id),
  );
  service.dispose();

  const first = staged.media[0];
  await db().original_blobs.delete(namespacedRecordId(owner, first.local_original_id));
  const rows = await readLocalCustodyInventory(owner, token());
  expect(rows.find((row) => row.id === first.local_original_id)).toMatchObject({
    availability: "missing",
    original: null,
    surveys: [survey],
  });
  expect(rows.find((row) => row.id === staged.media[1].local_original_id)?.original).toBeTruthy();
  const end = "2026-11-09T00:00:00Z";
  const at = Date.parse(end);
  const day = 86400000;
  expect(preservationReminder(end, at - 1)).toBeNull();
  expect(preservationReminder(end, at)).toBe("ended");
  expect(preservationReminder(end, at + 3 * day)).toBe("recommended");
  expect(preservationReminder(end, at + 7 * day)).toBe("priority");
  expect(preservationReminder(null, at)).toBeNull();
});

it("holds a finalized original when the regular writers detached it from another draft", async () => {
  const earlier = new V2Recorder(owner, survey);
  await earlier.receive(
    [new File(["reattached original"], "leaf.jpg", { type: "image/jpeg" })],
    "capture_input",
    content,
  );
  const { draft, entries } = earlier.getSnapshot();
  const original = entries[0].original!;
  const detachId = crypto.randomUUID();
  const latest = (await getDraft(owner, draft!.draft_id))!;
  const detached = await detachOriginal(owner, entries[0].operation_id, detachId, latest.revision);
  expect(detached.link).toMatchObject({
    draft_id: draft!.draft_id,
    local_original_id: original.local_id,
    detach_operation_id: detachId,
  });
  expect(detached.link.active_original_key).toBeUndefined();

  const current = new V2Recorder(owner, survey);
  await current.selectRecovered(original, content);
  await current.receive(
    [new File(["unrelated original"], "other.jpg", { type: "image/jpeg" })],
    "capture_input",
    content,
  );
  await current.save(content);
  const committed = current.getSnapshot().draft!;
  expect(committed.draft_id).not.toBe(draft!.draft_id);
  const service = new SplitSync(owner, fixture().deps);
  await service.syncBody(committed.draft_id);
  const { sync } = await getCapturedSync(owner, token(), committed.draft_id);
  await service.sendMedia(
    committed.draft_id,
    sync!.media.map((item) => item.link_operation_id),
  );
  service.dispose();
  const rows = await readLocalCustodyInventory(owner, token());
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.id === original.local_id)).toMatchObject({
    state: "hold",
    availability: "present",
    receipts: ["original"],
    original: null,
  });
  expect(rows.find((row) => row.id !== original.local_id)?.original).toBeTruthy();
  expect(await listDraftOriginals(owner, draft!.draft_id, true)).toEqual([detached.link]);
  expect(await db().original_blobs.count()).toBe(2);
});

import sharp from "sharp";
import { deliver, DeliveryError, type DeliveryDependencies } from "@/lib/media/delivery/protocol";
import { DerivativeCacheStore } from "@/lib/media/derivative-cache-store";
import { SyncedDerivativeCache } from "@/lib/media/synced-derivative-cache";
import * as l3Native from "@/lib/media/native-v2/browser";
import * as l3Inventory from "@/lib/media/original-custody/browser";
import * as l3Authorization from "@/lib/original-vault/custody-authorization";
import {
  getLocalOriginal,
  getPurgedOriginal,
  parseLocalOriginalId,
} from "@/lib/original-vault/vault";
import { FieldQueueDb } from "@/lib/queue/db";
import {
  cancelOriginalCleanup,
  checkCleanupFiles,
  finishOriginalCleanup,
  inspectOriginalCleanup,
  prepareOriginalCleanup,
} from "@/lib/original-vault/cleanup";

async function cleanupFixture(mime: "image/jpeg" | "video/mp4", retired = false) {
  const draft = await capture([mime]);
  await capture(["image/jpeg"]); // Another unprotected local record must remain.
  const f = fixture(),
    engine = new SplitSync(owner, f.deps);
  await engine.syncBody(draft.draft_id);
  const source = (await getCapturedSync(owner, token(), draft.draft_id)).sync!.media[0];
  await engine.sendMedia(draft.draft_id, [source.link_operation_id]);
  const original = (await readLocalCustodyInventory(owner, token())).find(
    (row) => row.id === source.local_original_id,
  )!.original!;
  const [relation] = original.associations;
  const key = namespacedRecordId(owner, original.id);
  const binary = (await db().original_blobs.get(key))!;
  const account = crypto.randomUUID();
  const signal = new AbortController().signal;
  let admitted = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: admitted ? 204 : 403 })),
  );
  vi.spyOn(l3Native, "withNativeMediaContext").mockImplementation(
    async (_owner, boundSignal, run) =>
      run({
        token: token(),
        signal: boundSignal,
        assertCurrent: () => boundSignal.throwIfAborted(),
        headers: async () => ({}),
      } as l3Native.NativeMediaContext),
  );
  vi.spyOn(l3Authorization, "confirmLocalCustody").mockResolvedValue(undefined);
  const row = {
    id: relation.media,
    observation: relation.observation,
    survey: relation.survey,
    lineage: "native" as const,
    availability: retired ? ("server_original_retired" as const) : ("catalog_present" as const),
    holds: [] as ("reference" | "operation")[],
    sha256: original.digest.value,
    size: original.size,
    mime,
    derivatives: [mime === "video/mp4" ? ("poster" as const) : ("thumbnail" as const)],
    label: null,
    observedAt: "2026-11-09",
    name: null,
    metadata: null,
    width: 640,
    height: 480,
    durationMs: 1000,
  };
  vi.spyOn(l3Inventory, "readInventory").mockImplementation(async () => [row]);
  vi.spyOn(l3Inventory, "metadataReview").mockReturnValue({ state: "stored", evidence: null });
  const derivative = vi.spyOn(l3Inventory, "verifyDerivative").mockResolvedValue({
    kind: row.derivatives[0],
    version: 1,
    sha256: "a".repeat(64),
    checkedAt: new Date().toISOString(),
  });
  const file = new File(
    [await binary.blob.arrayBuffer()],
    binary.blob.type.startsWith("video") ? "picked.mp4" : "picked.jpg",
    {
      type: mime,
    },
  );
  const backup = makeLocalCustodyManifest(crypto.randomUUID(), "外部バックアップ", [original], {
    [original.id]: {
      ...pendingResult,
      source: "verified",
      transfer: "written",
      readback: "match",
      checkedAt: new Date().toISOString(),
      externalFilename: file.name,
    },
  });
  const manifest = new File([JSON.stringify(backup)], "manifest.json", {
    type: "application/json",
  });
  return {
    f,
    engine,
    source,
    original,
    key,
    binary,
    account,
    signal,
    file,
    manifest,
    row,
    derivative,
    deny: () => {
      admitted = false;
    },
  };
}

it.each([
  ["image/jpeg", false],
  ["video/mp4", true],
] as const)(
  "L3 keeps the %s receipt, rejects a current parallel Blob writer and purges only the proven copy",
  async (mime, retired) => {
    const f = await cleanupFixture(mime, retired);
    try {
      const operation = await prepareOriginalCleanup(
        owner,
        token(),
        f.account,
        f.original,
        f.signal,
      );
      expect((await inspectOriginalCleanup(owner, token(), f.original.id, operation))?.phase).toBe(
        "prepared",
      );
      const otherTab = new FieldQueueDb(db().name);
      try {
        const replacement = new Blob([new Uint8Array(f.binary.blob.size)], { type: mime });
        await expect(
          otherTab.original_blobs.put({ ...f.binary, blob: replacement }),
        ).rejects.toThrow();
        await expect(otherTab.original_blobs.clear()).rejects.toThrow();
      } finally {
        otherTab.close();
      }
      const proof = await checkCleanupFiles(
        token(),
        f.account,
        f.original,
        operation,
        f.manifest,
        f.file,
        f.signal,
      );
      expect((await finishOriginalCleanup(proof, f.signal))?.phase).toBe("purged");
      await expect(finishOriginalCleanup(proof, f.signal)).rejects.toThrow();
      closeQueueDatabasesForTests();
      expect((await inspectOriginalCleanup(owner, token(), f.original.id, operation))?.phase).toBe(
        "purged",
      );
      expect(await db().original_blobs.get(f.key)).toBeUndefined();
      expect(await db().original_blobs.count()).toBe(1);
      const id = parseLocalOriginalId(f.original.id);
      expect(await getLocalOriginal(owner, id)).toBeNull();
      // Use the existing display reader and delivery protocol after the real
      // Vault purge. Only the identity, DB and Storage providers are fixtures.
      const [relation] = f.original.associations;
      const kind = mime === "video/mp4" ? "poster" : "thumbnail";
      const pixels = {
        create: { width: 8, height: 6, channels: 3 as const, background: "#42875f" },
      };
      const webp = Uint8Array.from(await sharp(pixels).webp().toBuffer());
      const authorization = "Bearer synthetic-owner";
      const identity = {
        subject: f.account,
        binding: owner.binding_id,
        anonymous: false,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      const finalAuthorization = vi.fn(async () => {});
      const delivery: DeliveryDependencies = {
        verify: async (request) => {
          if (request.headers.get("authorization") !== authorization) throw new DeliveryError(404);
          return identity;
        },
        accountActive: async () => {},
        db: {
          async resolve(caller, selection) {
            if (
              caller !== identity ||
              selection.media !== relation.media ||
              selection.objectClass !== kind ||
              selection.version !== 1
            )
              throw new DeliveryError(404);
            return {
              request_id: crypto.randomUUID(),
              storage_bucket: "v2-media",
              storage_path: `fixture/${kind}.webp`,
            };
          },
          finalize: finalAuthorization,
          discard: async () => {},
        },
        prepare: async () =>
          new Response(webp, {
            headers: { "Content-Type": "image/webp", "Content-Length": String(webp.length) },
          }),
        register: () => () => {},
      };
      const transport: typeof fetch = async (input, init) =>
        deliver(
          new Request(new URL(String(input), "https://app.test"), init),
          relation.media,
          delivery,
        );
      const store = new DerivativeCacheStore(`l3-display-${crypto.randomUUID()}`);
      const reader = new SyncedDerivativeCache(store);
      try {
        await l3Native.withNativeMediaContext(owner, f.signal, async (context) => {
          const load = (headers: Record<string, string>) =>
            reader.load(context, relation.media, kind, 1, headers, transport, relation.observation);
          await expect(load({})).rejects.toMatchObject({ status: 404 });
          const url = await load({ Authorization: authorization });
          expect(finalAuthorization).toHaveBeenCalledOnce();
          expect(reader.ownsUrl(url)).toBe(true);
          const shown = (await import("node:buffer")).resolveObjectURL(url)!;
          const decoded = await sharp(Buffer.from(await shown.arrayBuffer()))
            .raw()
            .toBuffer({
              resolveWithObject: true,
            });
          expect(decoded.info).toMatchObject({ width: 8, height: 6 });
        });
      } finally {
        reader.dispose();
        await store.delete();
      }
      expect((await getPurgedOriginal(owner, id))?.checksum_sha256).toBe(f.original.digest.value);
      expect(
        (await readLocalCustodyInventory(owner, token())).find((row) => row.id === id)
          ?.availability,
      ).toBe("purged");
      await f.engine.sendMedia(f.original.associations[0].draft, [f.source.link_operation_id]);
      expect(f.f.upload).toHaveBeenCalledTimes(1);
      const custody = await inventoryCustody(owner, token(), async () => owner);
      expect(custody.unresolved_original_ids).not.toContain(f.key);
      expect(custody.unresolved_original_ids).toHaveLength(1);
      const exported = await prepareCustodyExport(
        owner,
        token(),
        async () => owner,
        crypto.randomUUID(),
      );
      expect(exported.some((item) => item.record_id === f.key)).toBe(false);
      const journal = (await db().custody_journals.toArray())[0];
      expect(JSON.parse(journal.manifest_json!).original_cleanup_evidence[0]).toMatchObject({
        record_id: f.key,
        operation_id: operation,
        reason: "purged_after_external_custody",
      });
      await expect(db().original_blobs.put(f.binary)).rejects.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("L3 holds wrong or incomplete external evidence, revocation, and an incomplete terminal transaction", async () => {
  const f = await cleanupFixture("image/jpeg");
  try {
    f.row.holds.push("reference");
    await expect(
      prepareOriginalCleanup(owner, token(), f.account, f.original, f.signal),
    ).rejects.toThrow();
    f.row.holds.length = 0;
    const op = await prepareOriginalCleanup(owner, token(), f.account, f.original, f.signal);
    const wrongFile = new File([new Uint8Array(f.file.size)], f.file.name, { type: f.file.type });
    const incomplete = new File(["{}"], "manifest.json");
    await expect(
      checkCleanupFiles(token(), f.account, f.original, op, f.manifest, wrongFile, f.signal),
    ).rejects.toThrow();
    await expect(
      checkCleanupFiles(token(), f.account, f.original, op, incomplete, f.file, f.signal),
    ).rejects.toThrow();
    const aborted = AbortSignal.abort();
    await expect(
      checkCleanupFiles(token(), f.account, f.original, op, f.manifest, f.file, aborted),
    ).rejects.toThrow();
    const proof = await checkCleanupFiles(
      token(),
      f.account,
      f.original,
      op,
      f.manifest,
      f.file,
      f.signal,
    );
    const nativePut = IDBObjectStore.prototype.put;
    const failedWrite = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      if (this.name === "original_cleanups" && value?.phase === "purged")
        throw new Error("fixture terminal write interruption");
      return key === undefined ? nativePut.call(this, value) : nativePut.call(this, value, key);
    });
    try {
      await expect(finishOriginalCleanup(proof, f.signal)).rejects.toThrow();
    } finally {
      failedWrite.mockRestore();
    }
    expect(await db().original_blobs.get(f.key)).toBeDefined();
    expect((await inspectOriginalCleanup(owner, token(), f.original.id, op))?.phase).toBe(
      "prepared",
    );
    const again = await checkCleanupFiles(
      token(),
      f.account,
      f.original,
      op,
      f.manifest,
      f.file,
      f.signal,
    );
    f.deny();
    await expect(finishOriginalCleanup(again, f.signal)).rejects.toThrow();
    const other = { ...owner, installation_id: crypto.randomUUID() };
    await expect(inspectOriginalCleanup(other, token(), f.original.id, op)).rejects.toThrow();
    await cancelOriginalCleanup(owner, token(), f.original.id, op);
    expect(await db().original_blobs.get(f.key)).toBeDefined();
    expect(await db().original_cleanups.count()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
