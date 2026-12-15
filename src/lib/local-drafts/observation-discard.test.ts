import "fake-indexeddb/auto";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
vi.mock("@/lib/installation/namespace", () => ({ resolveActiveNamespace: vi.fn() }));
vi.mock("@/lib/field/vlf-sync-actions", () => ({ syncVlfObservation: vi.fn() }));
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { readDiscardScope, writeDiscardScope } from "./discard-scope";
import { installationRuntime } from "@/lib/installation/runtime";
import { activateTestNamespace, TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
import {
  getQueueDb,
  closeQueueDatabasesForTests,
  namespacedRecordId,
  namespaceColumns,
  type ActiveNamespace,
  type TusResumeRecord,
} from "@/lib/queue/db";
import { V2Recorder } from "./v2-recorder";
import { recoverLocalDrafts } from "./commit";
import { createV2CaptureDraft } from "./v2-capture";
import { getCapturedSync, changeCapturedSync, beginCapturedMedia } from "./split-sync-store";
import {
  ObservationDiscardController,
  discardTargetAllowed,
  discardTargetHash,
  discardOwnerHash,
  type DiscardPreview,
} from "./observation-discard";
import { inventoryCustody } from "@/lib/custody/protocol";
import {
  getLocalOriginal,
  saveLocalOriginal,
  verifyLocalOriginal,
} from "@/lib/original-vault/vault";
import { SplitSync } from "./split-sync";
import { listBulkRecords } from "./bulk-media";
import { validateDiscardTerminals } from "./discard-terminal";
import type { DraftContent, ObservationDraft } from "./types";

let owner: ActiveNamespace;
let storage: Storage;
const db = () => getQueueDb(owner);
const token = () => installationRuntime.capture(owner)!;
const key = (s: string) => namespacedRecordId(owner, s);
const survey = "00000000-0000-4000-8000-000000000005";
const content: DraftContent = {
  survey_id: survey,
  session_id: null,
  form_values: {
    location_id: "",
    observed_at: "2026-01-01T12:00",
    current_scientific_name: "",
    taxonomic_group: "",
    count_value: "",
    abundance_text: "",
    presence: "present",
    count_basis: "not_counted",
    identification_status: "unidentified",
    location_visibility: "exact",
    notes: "private test note",
    current_vernacular_name: "synthetic plant",
  },
};
const consent = {
  closedOldScreensAndUpdated: true,
  reviewedTargetAndLoss: true,
  irreversibleDelete: true,
} as const;
const controller = () => new ObservationDiscardController(owner, storage);
beforeEach(() => {
  owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
  activateTestNamespace(owner);
  vi.mocked(resolveActiveNamespace).mockResolvedValue(owner);
  const values = new Map<string, string>();
  storage = {
    get length() {
      return values.size;
    },
    key: (i) => [...values.keys()][i] ?? null,
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => {
      values.set(k, v);
    },
    removeItem: (k) => {
      values.delete(k);
    },
    clear: () => values.clear(),
  };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("navigator", {
    userAgent: "synthetic iPhone",
    locks: {
      request: async (_name: string, _options: unknown, work: (lock: object) => Promise<unknown>) =>
        work({}),
    },
  });
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS", "");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db().delete();
  closeQueueDatabasesForTests();
});
async function capture(mode: "zero" | "editing" | "saved" = "saved") {
  const r = new V2Recorder(owner, survey);
  if (mode !== "zero")
    await r.receive(
      [
        new File(["exclusive synthetic bytes"], "private.jpg", {
          type: "image/jpeg",
          lastModified: 1,
        }),
      ],
      "capture_input",
      content,
    );
  if (mode !== "editing") await r.save(content);
  const draft = r.getSnapshot().draft!;
  if (mode !== "editing")
    await changeCapturedSync(owner, token(), draft.draft_id, (s) => {
      s.body_state = "synced";
      s.observation_server_id = crypto.randomUUID();
      s.body_confirmed_at = Date.now();
    });
  await allow(draft);
  return draft;
}
async function allow(draft: ObservationDraft) {
  const scope = readDiscardScope(owner);
  writeDiscardScope(owner, {
    ...scope,
    records: [
      ...scope.records,
      { draftId: draft.draft_id, observationId: draft.v2_capture!.observation_local_id },
    ],
  });
  const hash = await discardTargetHash(
    owner,
    draft.draft_id,
    draft.v2_capture!.observation_local_id,
  );
  vi.stubEnv(
    "NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS",
    [...(process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS ?? "").split(","), hash].join(
      ",",
    ),
  );
}
async function preview(mode: "zero" | "editing" | "saved" = "saved") {
  const d = await capture(mode);
  return { d, p: await controller().preview(d.draft_id) };
}
async function byteSnapshot() {
  return {
    drafts: await db().observation_drafts.toArray(),
    links: await db().draft_original_links.toArray(),
    originals: await db().local_originals.toArray(),
    sync: await db().captured_sync.toArray(),
    blob: await Promise.all(
      (await db().original_blobs.toArray()).map(async (b) => [b.id, await b.blob.text()]),
    ),
  };
}

async function finalizeSynthetic(draft: ObservationDraft) {
  const s = await getCapturedSync(owner, token(), draft.draft_id);
  await beginCapturedMedia(owner, token(), draft.draft_id, [s.links[0].link_operation_id]);
  await changeCapturedSync(owner, token(), draft.draft_id, (row) => {
    const media = row.media[0],
      intent = media.intent!;
    media.reservation = {
      id: crypto.randomUUID(),
      operation_id: intent.operationId,
      observation_id: intent.observationId,
      storage_bucket: "v2-media",
      storage_path: "synthetic-only",
      expected_mime_type: intent.mime,
      expected_size_bytes: intent.size,
      expected_sha256: intent.sha256,
      expires_at: new Date().toISOString(),
      state: "finalized",
    };
    media.receipt = {
      id: crypto.randomUUID(),
      reservation_id: media.reservation.id,
      operation_id: intent.operationId,
      media_asset_id: crypto.randomUUID(),
      verified_mime_type: intent.mime,
      verified_size_bytes: intent.size,
      verified_sha256: intent.sha256,
      finalized_at: new Date().toISOString(),
    };
    // Completed resume history is not an unresolved upload.
    media.resume_requests = [{ request_id: crypto.randomUUID() }];
    media.state = "finalized";
  });
}

it("matched finalized test copies are removed without resetting sync state, requiring export confirmation or re-reading server Media", async () => {
  const draft = await capture();
  await finalizeSynthetic(draft);
  const sync = (await getCapturedSync(owner, token(), draft.draft_id)).sync!;
  const original = (await db().local_originals.toArray())[0];
  await db().local_photo_state.put({
    ...owner,
    id: original.id,
    local_original_id: original.local_id,
    intent: "unreviewed",
    revision: 1,
    updated_at: 1,
    export_attempts: [
      {
        operation_id: crypto.randomUUID(),
        prepared_at: 1,
        handoff: "requested",
        user_confirmed_at: null,
      },
    ],
  });
  const p = await controller().preview(draft.draft_id);
  expect((await db().captured_sync.get(draft.id))!.media).toEqual(sync.media);
  await controller().discard(p, consent);
  expect(await db().original_blobs.count()).toBe(0);
  expect(await db().captured_sync.get(draft.id)).toBeUndefined();
  expect(await controller().reconcile(draft.draft_id, p.operationId)).toBe("committed");
});

it("one batch deletes only selected mixed-data records; mismatched receipts and unresolved uploads stop only their record", async () => {
  const good = await capture(),
    mismatch = await capture(),
    pending = await capture(),
    outside = await capture();
  await finalizeSynthetic(good);
  await finalizeSynthetic(mismatch);
  const bad = (await db().captured_sync.get(mismatch.id))!;
  bad.media[0].receipt!.operation_id = crypto.randomUUID();
  await db().captured_sync.put(bad);
  const unresolved = await getCapturedSync(owner, token(), pending.draft_id);
  await beginCapturedMedia(owner, token(), pending.draft_id, [
    unresolved.links[0].link_operation_id,
  ]);
  writeDiscardScope(owner, {
    ...readDiscardScope(owner),
    records: [good, mismatch, pending].map((d) => ({
      draftId: d.draft_id,
      observationId: d.v2_capture!.observation_local_id,
    })),
  });
  const before = await byteSnapshot();
  const targets = [good, mismatch, pending, outside].map((d) => ({
    draftId: d.draft_id,
    observationId: d.v2_capture!.observation_local_id,
  }));
  const rows = await controller().previewBatch(targets);
  expect(rows.map((r) => r.status)).toEqual(["ready", "stopped", "stopped", "stopped"]);
  expect((await controller().discardBatch(rows, consent)).map((r) => r.status)).toEqual([
    "deleted",
    "stopped",
    "stopped",
    "stopped",
  ]);
  for (const survivor of [mismatch, pending, outside]) {
    expect(await db().observation_drafts.get(survivor.id)).toEqual(survivor);
    expect(await db().captured_sync.get(survivor.id)).toEqual(
      before.sync.find((s) => s.id === survivor.id),
    );
  }
  closeQueueDatabasesForTests();
  activateTestNamespace(owner);
  expect(await controller().reconcile(good.draft_id, rows[0].preview!.operationId)).toBe(
    "committed",
  );
  const body = vi.fn(),
    media = vi.fn();
  const runner = new SplitSync(owner, {
    verify: async () => owner,
    body,
    media,
    lock: async (_name, work) => work(),
  });
  await expect(runner.syncBody(good.draft_id)).rejects.toThrow();
  await expect(runner.sendMedia(good.draft_id, ["synthetic"])).rejects.toThrow();
  expect(body).not.toHaveBeenCalled();
  expect(media).not.toHaveBeenCalled();
});

it("one owner/device admission supports persistent Survey, Session and environment scopes without new target hashes", async () => {
  const draft = await capture();
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_BINDINGS", await discardOwnerHash(owner));
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS", "");
  for (const kind of ["survey", "session", "environment"] as const) {
    const sessionId = crypto.randomUUID();
    // Editing content can change context without a saved capture proof.
    const editing = await capture("editing");
    await db().observation_drafts.update(editing.id, { session_id: sessionId });
    const scope = {
      version: 1 as const,
      environment: kind === "environment",
      surveys: kind === "survey" ? [survey] : [],
      sessions: kind === "session" ? [sessionId] : [],
      records: [],
    };
    await controller().designate(scope);
    expect(
      (await controller().candidates()).find((r) => r.draftId === editing.draft_id)?.designated,
    ).toBe(true);
    await controller().preview(editing.draft_id);
    expect(readDiscardScope(owner)).toEqual(scope);
  }
  writeDiscardScope(owner, {
    version: 1,
    environment: false,
    surveys: [],
    sessions: [],
    records: [],
  });
  expect(
    await discardTargetAllowed(owner, draft.draft_id, draft.v2_capture!.observation_local_id),
  ).toBe(false);
  await expect(controller().preview(draft.draft_id)).rejects.toThrow();
});

it("batch lost responses reconcile the same operation; unavailable reconciliation remains unknown without a second mutation", async () => {
  const d = await capture();
  const rows = await controller().previewBatch([
    { draftId: d.draft_id, observationId: d.v2_capture!.observation_local_id },
  ]);
  const c = controller(),
    realDiscard = c.discard.bind(c);
  const request = vi.spyOn(c, "discard").mockImplementation(async (...args) => {
    await realDiscard(...args);
    throw new Error("synthetic lost response");
  });
  const reconcile = vi.spyOn(c, "reconcile").mockRejectedValue(new Error("synthetic offline"));
  const result = await c.discardBatch(rows, consent);
  expect(result[0].status).toBe("unknown");
  expect(request).toHaveBeenCalledTimes(1);
  reconcile.mockRestore();
  expect(await c.reconcile(d.draft_id, rows[0].preview!.operationId)).toBe("committed");
  expect(request).toHaveBeenCalledTimes(1);
});

it("a mismatched original and another record's preservation journal stop only those records", async () => {
  const good = await capture(),
    bad = await capture(),
    held = await capture();
  const badOriginal = (await getCapturedSync(owner, token(), bad.draft_id)).originals[0];
  await db().local_originals.update(badOriginal.id, { binding_epoch: 999 });
  await db().custody_journals.add({
    ...owner,
    id: key(crypto.randomUUID()),
    draft_ids: [held.id],
    original_ids: [],
    queue_ids: [],
    phase: "prepared",
  } as never);
  const rows = await controller().previewBatch(
    [good, bad, held].map((d) => ({
      draftId: d.draft_id,
      observationId: d.v2_capture!.observation_local_id,
    })),
  );
  expect(rows.map((r) => r.status)).toEqual(["ready", "stopped", "stopped"]);
  expect((await controller().discardBatch(rows, consent)).map((r) => r.status)).toEqual([
    "deleted",
    "stopped",
    "stopped",
  ]);
  expect(await db().observation_drafts.get(bad.id)).toEqual(bad);
  expect(await db().observation_drafts.get(held.id)).toEqual(held);
  expect(await db().custody_journals.count()).toBe(1);
});

it.each(["absent", "pending"] as const)(
  "a local_saved copy with %s never-attempted body metadata is eligible",
  async (mode) => {
    const draft = await capture();
    if (mode === "absent") await db().captured_sync.delete(draft.id);
    else
      await db().captured_sync.update(draft.id, {
        body_state: "pending",
        body_attempted_at: null,
        observation_server_id: null,
        body_confirmed_at: null,
      });
    await controller().discard(await controller().preview(draft.draft_id), consent);
    expect(await db().original_blobs.count()).toBe(0);
  },
);

it("scope revoked after preview is refused at execution without removing any local copy", async () => {
  const { p } = await preview();
  const before = await byteSnapshot();
  await controller().designate({
    version: 1,
    environment: false,
    surveys: [],
    sessions: [],
    records: [],
  });
  await expect(controller().discard(p, consent)).rejects.toThrow();
  expect(await byteSnapshot()).toEqual(before);
  expect(await db().observation_discards.count()).toBe(0);
});

it.each(["zero", "editing", "saved"] as const)(
  "atomically discards %s with content-free provenance and stable operation reconciliation",
  async (mode) => {
    const { d, p } = await preview(mode);
    const other = await capture();
    const protectedBefore = await getCapturedSync(owner, token(), other.draft_id);
    const unrelated = await getLocalOriginal(owner, protectedBefore.originals[0].local_id);
    await expect(controller().discard(p, consent)).resolves.toBe("committed");
    await expect(controller().reconcile(d.draft_id, p.operationId)).resolves.toBe("committed");
    expect((await recoverLocalDrafts(owner)).drafts.map((r) => r.draft.id)).toEqual([other.id]);
    expect(await getCapturedSync(owner, token(), other.draft_id)).toEqual(protectedBefore);
    expect(
      await (await getLocalOriginal(owner, protectedBefore.originals[0].local_id))!.blob.text(),
    ).toBe(await unrelated!.blob.text());
    const terminal = (await db().observation_discards.toArray())[0];
    expect(terminal.originals).toHaveLength(mode === "zero" ? 0 : 1);
    expect(JSON.stringify(terminal)).not.toMatch(
      /private test note|private.jpg|synthetic plant|capture_json|form_values|payload/,
    );
    expect(
      (await inventoryCustody(owner, token(), async () => owner)).unresolved_draft_ids,
    ).toHaveLength(1);
    closeQueueDatabasesForTests();
    activateTestNamespace(owner);
    expect((await recoverLocalDrafts(owner)).drafts).toHaveLength(1);
    await expect(
      createV2CaptureDraft(owner, token(), d.draft_id, d.v2_capture!.observation_local_id, content),
    ).rejects.toThrow();
    const newDraftId = crypto.randomUUID();
    await expect(
      createV2CaptureDraft(owner, token(), newDraftId, d.v2_capture!.observation_local_id, content),
    ).rejects.toThrow();
    const body = vi.fn();
    const sync = new SplitSync(owner, {
      verify: async () => owner,
      body,
      media: () => {
        throw new Error();
      },
      lock: async (_name, work) => work(),
    });
    await expect(sync.syncBody(d.draft_id)).rejects.toThrow();
    expect(body).not.toHaveBeenCalled();
    await expect(controller().discard(p, consent)).resolves.toBe("committed");
  },
);

it("does not activate with only a global flag, another device, Account, binding or Android", async () => {
  const { d } = await preview();
  expect(
    await discardTargetAllowed(
      { ...owner, binding_epoch: 2 },
      d.draft_id,
      d.v2_capture!.observation_local_id,
    ),
  ).toBe(false);
  expect(
    await discardTargetAllowed(
      { ...owner, participant_id: crypto.randomUUID() },
      d.draft_id,
      d.v2_capture!.observation_local_id,
    ),
  ).toBe(false);
  expect(
    await discardTargetAllowed(
      { ...owner, installation_id: crypto.randomUUID() },
      d.draft_id,
      d.v2_capture!.observation_local_id,
    ),
  ).toBe(false);
  vi.stubGlobal("navigator", { userAgent: "Android", locks: {} });
  expect(await discardTargetAllowed(owner, d.draft_id, d.v2_capture!.observation_local_id)).toBe(
    false,
  );
});
it("OFF, missing allowlist, stale token and incomplete two-stage consent cannot mutate bytes", async () => {
  const { p } = await preview();
  const before = await byteSnapshot();
  await expect(
    controller().discard(p, { ...consent, irreversibleDelete: false } as unknown as typeof consent),
  ).rejects.toThrow();
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_TARGETS", "");
  await expect(controller().discard(p, consent)).rejects.toThrow();
  vi.stubEnv("NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_ENABLED", "false");
  await expect(controller().discard(p, consent)).rejects.toThrow();
  expect(await byteSnapshot()).toEqual(before);
  installationRuntime.invalidate(owner);
  await expect(controller().discard(p, consent)).rejects.toThrow();
});
it.each(["uncertain", "syncing", "pending", "refused"] as const)(
  "refuses local_saved body %s without changing anything",
  async (state) => {
    const d = await capture();
    await db().captured_sync.update(d.id, { body_state: state });
    const before = await byteSnapshot();
    await expect(controller().preview(d.draft_id)).rejects.toThrow();
    expect(await byteSnapshot()).toEqual(before);
  },
);
it("protects finalized Media, reservations, resume and unknown outcomes", async () => {
  const d = await capture();
  const s = await getCapturedSync(owner, token(), d.draft_id);
  await beginCapturedMedia(owner, token(), d.draft_id, [s.links[0].link_operation_id]);
  const before = await byteSnapshot();
  await expect(controller().preview(d.draft_id)).rejects.toThrow();
  expect(await byteSnapshot()).toEqual(before);
});
it.each(["shared", "receipt", "blob", "queue", "tus", "custody", "r3", "export"])(
  "rejects %s suspicion non-destructively",
  async (kind) => {
    const d = await capture();
    const s = await getCapturedSync(owner, token(), d.draft_id);
    const o = s.originals[0];
    if (kind === "shared") {
      const l = s.links[0];
      await db().draft_original_links.add({
        ...l,
        id: key(crypto.randomUUID()),
        draft_key: key(crypto.randomUUID()),
        active_original_key: undefined,
        active_order_key: undefined,
      });
    }
    if (kind === "receipt") await db().local_originals.update(o.id, { binding_epoch: 999 });
    if (kind === "blob")
      await db().original_blobs.update(o.id, {
        blob: new Blob(["corrupted same-ish bytes"], { type: "image/jpeg" }),
      });
    if (kind === "queue")
      await db().queue_items.add({
        ...owner,
        id: key(crypto.randomUUID()),
        local_id: d.v2_capture!.observation_local_id,
        kind: "observation",
        payload: {},
      } as never);
    if (kind === "tus")
      await db().tus_resume.add({
        ...owner,
        id: key(crypto.randomUUID()),
        local_id: o.local_id,
      } as never);
    if (kind === "custody")
      await db().custody_journals.add({
        ...owner,
        id: key(crypto.randomUUID()),
        draft_ids: [d.id],
        original_ids: [],
        queue_ids: [],
        phase: "prepared",
      } as never);
    if (kind === "r3")
      storage.setItem(
        `satoyama.observation-media.v1:${owner.installation_id}:${owner.auth_context_id}:${owner.participant_id}:${owner.binding_id}:${owner.binding_epoch}:${owner.auth_kind}:${survey}`,
        "bad journal",
      );
    if (kind === "export")
      await db().local_photo_state.put({
        ...owner,
        id: o.id,
        local_original_id: o.local_id,
        intent: "unreviewed",
        revision: 1,
        updated_at: 1,
        export_attempts: [
          {
            operation_id: crypto.randomUUID(),
            prepared_at: 1,
            handoff: "pending",
            user_confirmed_at: null,
          },
        ],
      });
    const before = await byteSnapshot();
    await expect(controller().preview(d.draft_id)).rejects.toThrow();
    expect(await byteSnapshot()).toEqual(before);
    expect(await db().observation_discards.count()).toBe(0);
  },
);
it("refuses changed preview and concrete Service Worker update ambiguity", async () => {
  const { p, d } = await preview();
  await db().observation_drafts.update(d.id, { updated_at: 100 });
  await expect(controller().discard(p, consent)).rejects.toThrow();
  const fresh = await controller().preview(d.draft_id);
  const before = await byteSnapshot();
  Object.assign(navigator, { serviceWorker: { getRegistration: async () => ({ waiting: {} }) } });
  await expect(controller().discard(fresh, consent)).rejects.toThrow();
  expect(await byteSnapshot()).toEqual(before);
  await expect(controller().reconcile(d.draft_id, fresh.operationId)).resolves.toBe("prepared");
});
it("aborts atomic purge on injected IDB failure and resumes only the same explicit operation", async () => {
  const { p, d } = await preview();
  const before = await byteSnapshot();
  let failDelete = true;
  // Dexie hooks apply to the controller's separate connection too.
  // A global native request failure after draft deletion verifies rollback of
  // the real multi-store transaction, not a simulated in-memory rollback.
  const nativeDelete = IDBObjectStore.prototype.delete;
  const deleteSpy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
    this: IDBObjectStore,
    key,
  ) {
    if (this.name === "original_blobs" && failDelete) {
      failDelete = false;
      throw new DOMException("synthetic", "UnknownError");
    }
    return nativeDelete.call(this, key);
  });
  await expect(controller().discard(p, consent)).rejects.toThrow();
  deleteSpy.mockRestore();
  expect(await byteSnapshot()).toEqual(before);
  await expect(controller().reconcile(d.draft_id, p.operationId)).resolves.toBe("prepared");
  await expect(
    controller().discard({ ...p, operationId: crypto.randomUUID() }, consent),
  ).rejects.toThrow();
  const resumed = await controller().preview(d.draft_id);
  expect(resumed.operationId).toBe(p.operationId);
  await expect(controller().discard(resumed, consent)).resolves.toBe("committed");
});
it("rejects a delayed original verification writer after purge, plus ID reuse and forged tombstones", async () => {
  const { p, d } = await preview();
  const s = await getCapturedSync(owner, token(), d.draft_id);
  const saved = await getLocalOriginal(owner, s.originals[0].local_id);
  let resume!: () => void;
  let reached!: () => void;
  const barrier = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    resume = r;
  });
  const sha = crypto.subtle.digest.bind(crypto.subtle);
  let delayed = true;
  const hashSpy = vi
    .spyOn(crypto.subtle, "digest")
    .mockImplementation(async (...args: Parameters<typeof crypto.subtle.digest>) => {
      if (delayed) {
        delayed = false;
        reached();
        await gate;
      }
      return sha(...args);
    });
  const verifying = verifyLocalOriginal(owner, s.originals[0].local_id);
  const rejected = expect(verifying).rejects.toThrow();
  await barrier;
  await controller().discard(p, consent);
  resume();
  await rejected;
  hashSpy.mockRestore();
  await expect(saveLocalOriginal(owner, saved!.original, saved!.blob)).rejects.toThrow();
  await expect(db().captured_sync.put(s.sync!)).rejects.toThrow();
  expect(await db().original_blobs.count()).toBe(0);
  const terminal = (await db().observation_discards.toArray())[0];
  await db().observation_discards.update(terminal.id, { operation_id: "broken" });
  await expect(recoverLocalDrafts(owner)).rejects.toThrow();
});
it("does not purge while the per-draft sync lock is owned", async () => {
  const { p } = await preview();
  const before = await byteSnapshot();
  vi.stubGlobal("navigator", {
    userAgent: "iPhone",
    locks: {
      request: async (_name: string, _opts: unknown, work: (lock: null) => Promise<unknown>) =>
        work(null),
    },
  });
  await expect(controller().discard(p, consent)).rejects.toThrow();
  expect(await byteSnapshot()).toEqual(before);
  expect(await db().observation_discards.count()).toBe(0);
});
it("does read-only same-operation resolution after a committed response is lost", async () => {
  const { p, d } = await preview("zero");
  const request = async (_p: DiscardPreview) => {
    await controller().discard(_p, consent);
    throw new Error("synthetic lost response");
  };
  await expect(request(p)).rejects.toThrow();
  const before = JSON.stringify(await db().observation_discards.toArray());
  await expect(controller().reconcile(d.draft_id, p.operationId)).resolves.toBe("committed");
  expect(JSON.stringify(await db().observation_discards.toArray())).toBe(before);
  await expect(controller().reconcile(d.draft_id, crypto.randomUUID())).rejects.toThrow();
});

it("a legacy raw-IDB resurrection is detected by Vault, recovery, bulk and custody; unrelated current writes still work", async () => {
  const { p, d } = await preview();
  const before = await getCapturedSync(owner, token(), d.draft_id);
  const saved = await getLocalOriginal(owner, before.originals[0].local_id);
  await controller().discard(p, consent);
  await db().queue_items.clear(); // Empty/unrelated range deletes remain usable.
  await capture("zero");
  // Deliberately bypass the current middleware, as old distributed code can.
  // This is detection of the accepted residual risk, not technical exclusion.
  await new Promise<void>((resolve, reject) => {
    const tx = db().backendDB().transaction(["local_originals", "original_blobs"], "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new Error("synthetic"));
    tx.objectStore("local_originals").put(saved!.original);
    tx.objectStore("original_blobs").put({
      ...owner,
      id: saved!.original.id,
      local_id: saved!.original.local_id,
      blob: saved!.blob,
    });
  });
  await expect(getLocalOriginal(owner, saved!.original.local_id)).rejects.toThrow();
  await expect(recoverLocalDrafts(owner)).rejects.toThrow();
  await expect(controller().operations()).rejects.toThrow();
  await expect(inventoryCustody(owner, token(), async () => owner)).rejects.toThrow();
});

it("foreign Account records with coincident local IDs neither disclose existence nor change eligibility", async () => {
  const { p, d } = await preview();
  const foreign = {
    ...owner,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  };
  const record = {
    ...foreign,
    id: namespacedRecordId(foreign, d.draft_id),
    draft_id: d.draft_id,
    observation_client_sync_id: d.v2_capture!.observation_local_id,
    media: [],
  };
  await db().draft_commits.add(record as never);
  await db().queue_items.add({
    ...foreign,
    id: namespacedRecordId(foreign, d.v2_capture!.observation_local_id),
    local_id: d.v2_capture!.observation_local_id,
  } as never);
  const fresh = await controller().preview(d.draft_id);
  expect(fresh.fingerprint).toBe(p.fingerprint);
  await controller().discard(fresh, consent);
  expect(await db().draft_commits.get(record.id)).toEqual(record);
  expect(await controller().operations()).toHaveLength(1);
});

function tusRecord(namespace: ActiveNamespace, localId: string): TusResumeRecord {
  const fingerprint = `synthetic-tus-${crypto.randomUUID()}`;
  return {
    ...namespaceColumns(namespace),
    id: namespacedRecordId(namespace, fingerprint),
    fingerprint,
    local_id: localId,
    upload: {
      size: 1,
      metadata: {},
      creationTime: new Date(0).toISOString(),
      uploadUrl: "https://example.invalid/synthetic-resume-handle",
      parallelUploadUrls: null,
    },
    created_at: 1,
    updated_at: 1,
  };
}
async function rawTusWrite(row: TusResumeRecord) {
  await db().open();
  // Bypass the current DBCore fence, as already distributed v6 code can.
  // No network or real resumable-upload URL is used by this fixture.
  await new Promise<void>((resolve, reject) => {
    const tx = db().backendDB().transaction("tus_resume", "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new Error("synthetic TUS write failed"));
    tx.objectStore("tus_resume").put(row);
  });
}
const terminalRead = () =>
  db().transaction("r", db().tables, () => validateDiscardTerminals(db(), owner));

it.each(["validator", "recovery", "bulk", "vault", "operation"] as const)(
  "TUS terminal: a fresh primary key referencing a discarded original stops %s",
  async (reader) => {
    const { d, p } = await preview();
    const survivor = await capture();
    const retained = await getCapturedSync(owner, token(), survivor.draft_id);
    await controller().discard(p, consent);
    const tus = tusRecord(owner, p.media[0].id);
    const terminal = (await db().observation_discards.toArray())[0];
    expect(terminal.blocked_keys).not.toContain(tus.id);
    await rawTusWrite(tus);
    expect(await db().tus_resume.get(tus.id)).toEqual(tus);
    const reads = {
      validator: terminalRead,
      recovery: () => recoverLocalDrafts(owner),
      bulk: () => listBulkRecords(owner, token()),
      vault: () => getLocalOriginal(owner, retained.originals[0].local_id),
      operation: () => controller().reconcile(d.draft_id, p.operationId),
    };
    if (reader === "validator")
      await expect(reads[reader]()).rejects.toThrow("local_observation_discard_integrity");
    else await expect(reads[reader]()).rejects.toThrow();
    // Detection never removes the suspect handle or rewrites the terminal.
    expect(await db().tus_resume.get(tus.id)).toEqual(tus);
    expect(await db().observation_discards.get(terminal.id)).toEqual(terminal);
  },
);

it("TUS terminal: individual resend and custody already refuse an orphan raw TUS reference", async () => {
  const { d, p } = await preview();
  const before = await getCapturedSync(owner, token(), d.draft_id);
  await controller().discard(p, consent);
  await rawTusWrite(tusRecord(owner, p.media[0].id));
  const body = vi.fn();
  const media = vi.fn();
  const sync = new SplitSync(owner, {
    verify: async () => owner,
    body,
    media,
    lock: async (_name, work) => work(),
  });
  await expect(sync.syncBody(d.draft_id)).rejects.toThrow();
  await expect(sync.sendMedia(d.draft_id, [before.links[0].link_operation_id])).rejects.toThrow();
  expect(body).not.toHaveBeenCalled();
  expect(media).not.toHaveBeenCalled();
  await expect(inventoryCustody(owner, token(), async () => owner)).rejects.toThrow();
});

it("TUS terminal: current transaction fence refuses a fresh-key TUS write after discard", async () => {
  const { p } = await preview();
  await controller().discard(p, consent);
  const before = await db().observation_discards.toArray();
  await expect(db().tus_resume.add(tusRecord(owner, p.media[0].id))).rejects.toThrow(
    "local_observation_discard_integrity",
  );
  expect(await db().tus_resume.count()).toBe(0);
  expect(await db().observation_discards.toArray()).toEqual(before);
  await expect(terminalRead()).resolves.toBeUndefined();
});

it.each(["binding", "account"] as const)(
  "TUS terminal: unrelated handles and another %s's coincident local ID remain unchanged",
  async (scope) => {
    const { p } = await preview();
    const survivor = await capture();
    const retained = await getCapturedSync(owner, token(), survivor.draft_id);
    const original = await getLocalOriginal(owner, retained.originals[0].local_id);
    const unrelated = tusRecord(owner, retained.originals[0].local_id);
    await db().tus_resume.add(unrelated);
    await controller().discard(p, consent);
    const sourceOwner = owner;
    const foreign = {
      ...owner,
      auth_context_id: crypto.randomUUID(),
      participant_id: scope === "account" ? crypto.randomUUID() : owner.participant_id,
      binding_id: crypto.randomUUID(),
    };
    const coincident = tusRecord(foreign, p.media[0].id);
    try {
      owner = foreign;
      activateTestNamespace(owner);
      vi.mocked(resolveActiveNamespace).mockResolvedValue(owner);
      const foreignDraft = await capture();
      await db().tus_resume.add(coincident);
      await expect(getCapturedSync(owner, token(), foreignDraft.draft_id)).resolves.toMatchObject({
        draft: foreignDraft,
      });
    } finally {
      owner = sourceOwner;
      activateTestNamespace(owner);
      vi.mocked(resolveActiveNamespace).mockResolvedValue(owner);
    }
    await expect(terminalRead()).resolves.toBeUndefined();
    expect((await recoverLocalDrafts(owner)).drafts.map((r) => r.draft.id)).toEqual([survivor.id]);
    expect((await listBulkRecords(owner, token())).map((r) => r.draftId)).toEqual([
      survivor.draft_id,
    ]);
    expect(await (await getLocalOriginal(owner, retained.originals[0].local_id))!.blob.text()).toBe(
      await original!.blob.text(),
    );
    expect(await db().tus_resume.bulkGet([unrelated.id, coincident.id])).toEqual([
      unrelated,
      coincident,
    ]);
  },
);
