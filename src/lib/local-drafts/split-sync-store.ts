"use client";

import { z } from "zod";
import {
  ownerPreviewEnabled,
  previewIntent,
  previewReceipt,
  matchesPreview,
} from "@/lib/media/owner-preview/contract";
import { installationRuntime, sameBinding, type ContextToken } from "@/lib/installation/runtime";
import { withVault, ensureCurrent, OriginalVaultError } from "@/lib/original-vault/vault";
import type { LocalOriginal } from "@/lib/original-vault/types";
import { assertCustodyWritable } from "@/lib/custody/protection";
import { type ActiveNamespace, type FieldQueueDb } from "@/lib/queue/db";
import {
  intentSchema,
  reservationSchema,
  receiptSchema,
  resumeRequestSchema,
} from "@/lib/media/native-v2/contract";
import { readDraftRecoverySnapshot } from "./commit";
import type { ObservationDraft, DraftOriginalLink } from "./types";
import type { CapturedSync, CapturedMediaSync } from "./split-sync-types";

function fail(): never {
  throw new OriginalVaultError("INTEGRITY");
}
export function captureProof(draft: ObservationDraft) {
  return JSON.stringify([
    draft.draft_id,
    draft.revision,
    draft.survey_id,
    draft.session_id,
    draft.v2_capture,
    draft.form_values,
  ]);
}
export function originalProof(original: LocalOriginal): CapturedMediaSync["original"] {
  if (!original.checksum_sha256 || !/^[a-f0-9]{64}$/.test(original.checksum_sha256)) fail();
  return {
    local_id: original.local_id,
    received_via: original.received_via,
    received_at: original.received_at,
    mime_type: original.mime_type,
    original_filename: original.original_filename,
    file_last_modified: original.file_last_modified,
    size_bytes: original.size_bytes,
    checksum_sha256: original.checksum_sha256,
  };
}
/** Also used by D's coordinated inventory. No authority is inferred from a sidecar. */
export function validateCapturedSync(
  row: CapturedSync,
  owner: ActiveNamespace,
  draft: ObservationDraft,
  links: DraftOriginalLink[],
  originals: LocalOriginal[],
) {
  if (
    !sameBinding(row, owner) ||
    row.version !== 1 ||
    row.id !== draft.id ||
    row.draft_id !== draft.draft_id ||
    draft.state !== "local_saved" ||
    !draft.v2_capture?.commit ||
    row.observation_local_id !== draft.v2_capture.observation_local_id ||
    row.capture_json !== captureProof(draft) ||
    !["pending", "syncing", "uncertain", "refused", "synced"].includes(row.body_state) ||
    !z.uuid().safeParse(row.runtime_id).success ||
    !Number.isSafeInteger(row.generation)
  )
    fail();
  if (row.observation_server_id !== null && !z.uuid().safeParse(row.observation_server_id).success)
    fail();
  if (
    row.body_state === "synced" &&
    (!row.observation_server_id || !Number.isSafeInteger(row.body_confirmed_at))
  )
    fail();
  const selected = links
    .filter((l) => l.detached_at === null)
    .sort((a, b) => a.display_order - b.display_order);
  if (!Array.isArray(row.media) || row.media.length !== selected.length) fail();
  const operations = new Set<string>();
  for (const [i, m] of row.media.entries()) {
    const link = selected[i],
      original = originals.find((o) => o.local_id === link.local_original_id);
    if (
      !original ||
      m.link_operation_id !== link.link_operation_id ||
      m.local_original_id !== link.local_original_id ||
      m.display_order !== link.display_order ||
      JSON.stringify(m.original) !== JSON.stringify(originalProof(original)) ||
      ![
        "unsent",
        "sending",
        "uncertain",
        "refused",
        "finalized",
        "deleted",
        "preview_unsent",
        "preview_sending",
        "preview_uncertain",
        "preview_finalized",
      ].includes(m.state)
    )
      fail();
    if (m.original_check != null && m.original_check !== "failed") fail();
    if (m.state.startsWith("preview_")) {
      if (m.intent || m.receipt || m.reservation || m.resume_requests || m.consented_at !== null)
        fail();
      if (m.state === "preview_unsent") {
        if (m.preview) fail();
      } else {
        const i = previewIntent.parse(m.preview?.intent);
        if (
          i.mediaId !== m.link_operation_id ||
          i.sourceId !== m.local_original_id ||
          i.observationId !== row.observation_server_id ||
          i.sourceSha !== original.checksum_sha256 ||
          i.sourceMime !== original.mime_type ||
          i.sourceSize !== original.size_bytes ||
          operations.has(i.operationId)
        )
          fail();
        operations.add(i.operationId);
        if (
          (m.state === "preview_finalized") !== !!m.preview?.receipt ||
          (m.preview?.receipt && !matchesPreview(previewReceipt.parse(m.preview.receipt), i))
        )
          fail();
      }
      continue;
    }
    if (m.preview) fail();
    if (m.resume_requests !== undefined) {
      const requests = z.array(resumeRequestSchema).safeParse(m.resume_requests);
      if (
        !requests.success ||
        !m.intent ||
        !m.reservation ||
        new Set(requests.data.map((r) => r.request_id)).size !== requests.data.length ||
        requests.data.some(
          (r) =>
            r.permit &&
            (r.permit.request_id !== r.request_id || r.permit.reservation_id !== m.reservation!.id),
        )
      )
        fail();
    }
    if (m.original_check === "failed" && m.receipt) fail();
    if (m.consented_at === null) {
      if (m.intent || m.reservation || m.receipt || m.state !== "unsent") fail();
      continue;
    }
    if (
      !Number.isSafeInteger(m.consented_at) ||
      !m.intent ||
      !intentSchema.safeParse(m.intent).success ||
      m.intent.observationId !== row.observation_server_id ||
      m.intent.mime !== original.mime_type ||
      m.intent.size !== original.size_bytes ||
      m.intent.sha256 !== original.checksum_sha256 ||
      operations.has(m.intent.operationId)
    )
      fail();
    operations.add(m.intent.operationId);
    if (
      m.reservation &&
      (!reservationSchema.safeParse(m.reservation).success ||
        m.reservation.operation_id !== m.intent.operationId ||
        m.reservation.observation_id !== m.intent.observationId ||
        m.reservation.expected_mime_type !== m.intent.mime ||
        m.reservation.expected_size_bytes !== m.intent.size ||
        m.reservation.expected_sha256 !== m.intent.sha256)
    )
      fail();
    if (
      m.receipt &&
      (!receiptSchema.safeParse(m.receipt).success ||
        m.receipt.reservation_id !== m.reservation?.id ||
        m.receipt.operation_id !== m.intent.operationId ||
        m.receipt.verified_sha256 !== m.intent.sha256 ||
        m.receipt.verified_mime_type !== m.intent.mime ||
        m.receipt.verified_size_bytes !== m.intent.size)
    )
      fail();
    if ((m.state === "finalized") !== !!m.receipt) fail();
  }
}

export async function withCapturedSync<T>(
  owner: ActiveNamespace,
  token: ContextToken,
  mode: "r" | "rw",
  action: (db: FieldQueueDb) => Promise<T>,
  boundDb?: FieldQueueDb,
) {
  ensureCurrent(owner, token);
  if (owner.auth_kind !== "permanent") throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  const transact = (db: FieldQueueDb) =>
    db.transaction(mode, db.tables, async (tx) => {
      ensureCurrent(owner, token);
      const unregister = installationRuntime.registerAbort(token, () => tx.abort());
      try {
        if (mode === "rw") await assertCustodyWritable(db, owner);
        const result = await action(db);
        ensureCurrent(owner, token);
        return result;
      } finally {
        unregister();
      }
    });
  return boundDb
    ? transact(boundDb)
    : withVault(owner, mode === "rw" ? "SAVE_FAILED" : "READ_FAILED", transact);
}
export async function readCapturedRecord(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  draftId: string,
  create = false,
) {
  const snapshot = await readDraftRecoverySnapshot(db, owner);
  const recovered = snapshot.drafts.find((d) => d.draft.draft_id === draftId);
  return readRecoveredCapture(db, owner, draftId, recovered, create);
}
async function readRecoveredCapture(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  draftId: string,
  recovered: Awaited<ReturnType<typeof readDraftRecoverySnapshot>>["drafts"][number] | undefined,
  create = false,
) {
  if (!recovered || recovered.draft.state !== "local_saved" || !recovered.draft.v2_capture?.commit)
    fail();
  const { draft, links } = recovered;
  const originals: LocalOriginal[] = [];
  for (const link of links.filter((l) => l.detached_at === null)) {
    const original = await db.local_originals.get(link.original_key);
    if (!original) fail();
    originals.push(original);
  }
  let sync = await db.captured_sync.get(draft.id);
  if (!sync && create) {
    sync = {
      ...owner,
      id: draft.id,
      version: 1,
      draft_id: draftId,
      observation_local_id: draft.v2_capture!.observation_local_id,
      capture_json: captureProof(draft),
      body_state: "pending",
      observation_server_id: null,
      body_attempted_at: null,
      body_confirmed_at: null,
      runtime_id: installationRuntime.runtimeSessionId,
      generation: installationRuntime.capture(owner)!.generation,
      media: links
        .filter((l) => l.detached_at === null)
        .sort((a, b) => a.display_order - b.display_order)
        .map((link) => ({
          link_operation_id: link.link_operation_id,
          local_original_id: link.local_original_id,
          display_order: link.display_order,
          original: originalProof(originals.find((o) => o.local_id === link.local_original_id)!),
          consented_at: null,
          state:
            draft.v2_capture?.media_custody === "owner_preview" || ownerPreviewEnabled()
              ? "preview_unsent"
              : "unsent",
          intent: null,
          reservation: null,
          receipt: null,
        })),
    };
    await db.captured_sync.add(sync);
  }
  if (sync) validateCapturedSync(sync, owner, draft, links, originals);
  return { draft, links, originals, sync: sync ?? null };
}
/** One coordinated read snapshot for a multi-observation UI; identical validation, no writes. */
export function getAllCapturedRecords(owner: ActiveNamespace, token: ContextToken) {
  return withCapturedSync(owner, token, "r", async (db) => {
    const snapshot = await readDraftRecoverySnapshot(db, owner);
    const rows = [];
    for (const recovered of snapshot.drafts) {
      if (recovered.draft.state !== "local_saved" || !recovered.draft.v2_capture?.commit) continue;
      const value = await readRecoveredCapture(db, owner, recovered.draft.draft_id, recovered);
      const purgedOriginalIds: string[] = [];
      for (const original of value.originals) {
        // The coordinated recovery snapshot has already verified each absent
        // binary against its receipt, link and finalized operation.
        if ((await db.original_cleanups.get(original.id))?.phase === "purged")
          purgedOriginalIds.push(original.local_id);
      }
      rows.push({ ...value, purgedOriginalIds });
    }
    return rows;
  });
}
export function getCapturedSync(
  owner: ActiveNamespace,
  token: ContextToken,
  draftId: string,
  boundDb?: FieldQueueDb,
) {
  return withCapturedSync(
    owner,
    token,
    "r",
    (db) => readCapturedRecord(db, owner, draftId),
    boundDb,
  );
}
export async function changeCapturedSync(
  owner: ActiveNamespace,
  token: ContextToken,
  draftId: string,
  change: (record: CapturedSync) => void,
  boundDb?: FieldQueueDb,
) {
  return withCapturedSync(
    owner,
    token,
    "rw",
    async (db) => {
      const value = await readCapturedRecord(db, owner, draftId, true);
      const record = value.sync!;
      change(record);
      validateCapturedSync(record, owner, value.draft, value.links, value.originals);
      await db.captured_sync.put(record);
      return record;
    },
    boundDb,
  );
}
export async function beginCapturedMedia(
  owner: ActiveNamespace,
  token: ContextToken,
  draftId: string,
  linkIds: string[],
  boundDb?: FieldQueueDb,
) {
  if (!linkIds.length || new Set(linkIds).size !== linkIds.length) fail();
  return changeCapturedSync(
    owner,
    token,
    draftId,
    (row) => {
      if (row.body_state !== "synced" || !row.observation_server_id) fail();
      for (const id of linkIds) {
        const media = row.media.find((m) => m.link_operation_id === id);
        if (!media || media.receipt || media.state.startsWith("preview_")) fail();
        media.consented_at ??= Date.now();
        media.intent ??= {
          operationId: crypto.randomUUID(),
          observationId: row.observation_server_id,
          size: media.original.size_bytes,
          mime: media.original.mime_type,
          sha256: media.original.checksum_sha256,
        };
        media.state = "sending";
      }
    },
    boundDb,
  );
}
export async function storeCapturedJournal(
  owner: ActiveNamespace,
  token: ContextToken,
  draftId: string,
  linkId: string,
  value: string | null,
  boundDb?: FieldQueueDb,
) {
  if (value === null) return; // Native R3 cleanup must never erase durable provenance.
  const journal = z
    .strictObject({
      intent: intentSchema,
      reservation: reservationSchema.optional(),
      resume_requests: z.array(resumeRequestSchema).optional(),
    })
    .parse(JSON.parse(value));
  await changeCapturedSync(
    owner,
    token,
    draftId,
    (row) => {
      const media = row.media.find((m) => m.link_operation_id === linkId);
      if (
        !media?.intent ||
        JSON.stringify(intentSchema.parse(media.intent)) !== JSON.stringify(journal.intent) ||
        (media.reservation &&
          JSON.stringify(reservationSchema.parse(media.reservation)) !==
            JSON.stringify(journal.reservation))
      )
        fail();
      const previous = media.resume_requests ?? [],
        next = journal.resume_requests ?? [];
      if (next.length < previous.length || next.length > previous.length + 1) fail();
      for (const [i, old] of previous.entries())
        if (
          next[i].request_id !== old.request_id ||
          (old.permit && JSON.stringify(next[i].permit) !== JSON.stringify(old.permit))
        )
          fail();
      media.reservation = journal.reservation ?? null;
      if (next.length) media.resume_requests = next;
    },
    boundDb,
  );
}
