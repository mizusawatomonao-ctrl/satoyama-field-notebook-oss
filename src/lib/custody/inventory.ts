"use client";

import { z } from "zod";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import { readDraftRecoverySnapshot } from "@/lib/local-drafts/commit";
import { validateCapturedSync } from "@/lib/local-drafts/split-sync-store";
import { ownsOriginal, OriginalVaultError } from "@/lib/original-vault/vault";
import { readCleanup, type OriginalCleanup } from "@/lib/original-vault/cleanup-terminal";
import {
  namespacedRecordId,
  sameNamespace,
  type ActiveNamespace,
  type FieldQueueDb,
  type NamespaceColumns,
} from "@/lib/queue/db";
import type { CustodyJournal } from "./types";

export function integrity(value: unknown): asserts value {
  if (!value) throw new OriginalVaultError("INTEGRITY");
}

/** Stable metadata comparison, never a public export or diagnostic. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

function scoped<T extends NamespaceColumns & { id: string }>(
  rows: T[],
  owner: ActiveNamespace,
): T[] {
  const prefix = namespacedRecordId(owner, "");
  for (const row of rows) {
    if (row.id.startsWith(prefix)) integrity(sameNamespace(row, owner));
    if (sameNamespace(row, owner)) integrity(row.id.startsWith(prefix));
  }
  return rows.filter((row) => sameNamespace(row, owner)).sort((a, b) => a.id.localeCompare(b.id));
}

export function validateJournal(row: CustodyJournal, owner: ActiveNamespace) {
  integrity(sameBinding(row, owner) && row.schema_version === 1);
  integrity(z.uuid().safeParse(row.operation_id).success);
  integrity(row.id === namespacedRecordId(owner, row.operation_id));
  integrity(["export", "discard"].includes(row.kind));
  integrity(["prepared", "trash_marked", "isolated", "purged", "cancelled"].includes(row.phase));
  integrity(Number.isSafeInteger(row.created_at) && Number.isSafeInteger(row.updated_at));
  for (const ids of [row.queue_ids, row.draft_ids, row.original_ids]) {
    integrity(Array.isArray(ids) && new Set(ids).size === ids.length);
    integrity(
      ids.every((id) => typeof id === "string" && id.startsWith(namespacedRecordId(owner, ""))),
    );
  }
  integrity(typeof row.frozen_inventory === "string" && Array.isArray(row.files));
  integrity(new Set(row.files.map((file) => file.file_id)).size === row.files.length);
  for (const file of row.files) {
    integrity(["manifest", "original", "legacy_media"].includes(file.kind));
    integrity(typeof file.filename === "string" && typeof file.file_id === "string");
    integrity(typeof file.mime_type === "string");
    if (file.kind === "manifest") integrity(file.record_id === null);
    else
      integrity(
        typeof file.record_id === "string" &&
          file.record_id.startsWith(namespacedRecordId(owner, "")),
      );
    integrity(Number.isSafeInteger(file.size_bytes) && file.size_bytes > 0);
    integrity(/^[a-f0-9]{64}$/.test(file.checksum_sha256));
    integrity(["not_requested", "unknown", "requested", "failed"].includes(file.handoff));
    integrity(Number.isSafeInteger(file.attempts) && file.attempts >= 0);
    integrity(file.attempt_id === null || z.uuid().safeParse(file.attempt_id).success);
  }
  if (row.kind === "export") {
    integrity(row.phase !== "purged" && row.phase !== "trash_marked");
    integrity(typeof row.manifest_json === "string");
    let manifest: {
      schema: string;
      schema_version: number;
      operation_id: string;
      source_binding: ActiveNamespace;
      files: unknown[];
    };
    try {
      manifest = JSON.parse(row.manifest_json);
    } catch {
      throw new OriginalVaultError("INTEGRITY");
    }
    integrity(
      manifest.schema === "satoyama-field-custody-recovery" &&
        manifest.schema_version === 1 &&
        manifest.operation_id === row.operation_id &&
        sameBinding(manifest.source_binding, owner),
    );
    integrity(
      canonical(manifest.files) ===
        canonical(
          row.files
            .filter((f) => f.kind !== "manifest")
            .map(
              ({ file_id, kind, record_id, filename, mime_type, size_bytes, checksum_sha256 }) => ({
                file_id,
                kind,
                record_id,
                filename,
                mime_type,
                size_bytes,
                checksum_sha256,
              }),
            ),
        ),
    );
    integrity(
      row.original_ids.every((id) =>
        row.files.some((f) => f.kind === "original" && f.record_id === id),
      ),
    );
    integrity(
      row.files.filter((f) => f.kind === "manifest" && f.file_id === "manifest").length === 1,
    );
    if (row.phase === "isolated") {
      integrity(row.confirmation === "USER-CONFIRMED" && Number.isSafeInteger(row.confirmed_at));
      integrity(row.files.every((f) => f.handoff === "requested"));
    } else integrity(row.confirmation === null && row.confirmed_at === null);
  } else {
    integrity(row.original_ids.length > 0);
    integrity(row.files.length === 0 && row.manifest_json === null);
    integrity(row.phase !== "isolated" && row.queue_ids.length === 0 && row.draft_ids.length === 0);
    if (row.phase === "trash_marked" || row.phase === "purged")
      integrity(Number.isSafeInteger(row.loss_acknowledged_at));
    if (row.phase === "purged")
      integrity(row.confirmation === "USER-CONFIRMED" && Number.isSafeInteger(row.confirmed_at));
  }
}

/** Internal: one IDB transaction and a verified installation lock are mandatory. */
export async function readCustodyInventory(db: FieldQueueDb, owner: ActiveNamespace) {
  const seals = scoped(await db.custody_switch_seals.toArray(), owner);
  for (const seal of seals) {
    integrity(sameBinding(seal, owner) && z.uuid().safeParse(seal.operation_id).success);
    integrity(
      seal.id === namespacedRecordId(owner, `switch:${bindingKey(owner)}`) &&
        Number.isSafeInteger(seal.created_at),
    );
    integrity(["completion_unknown", "completed"].includes(seal.state));
    integrity(
      Array.isArray(seal.admitted_runtime_ids) &&
        seal.admitted_runtime_ids.every((id) => z.uuid().safeParse(id).success),
    );
  }
  const journals = scoped(await db.custody_journals.toArray(), owner);
  for (const row of journals) validateJournal(row, owner);
  const isolated = journals.filter((row) => row.phase === "isolated");
  const isolatedQueueIds = new Set(isolated.flatMap((row) => row.queue_ids));
  const isolatedDraftIds = new Set(isolated.flatMap((row) => row.draft_ids));
  const isolatedOriginalIds = new Set(isolated.flatMap((row) => row.original_ids));
  const originals = scoped(await db.local_originals.toArray(), owner);
  for (const row of originals) {
    integrity(ownsOriginal(row, owner));
    integrity(row.verification_state === "pending" || row.verification_state === "verified");
    integrity(row.verification_error === null);
    if (row.verification_state === "verified")
      integrity(
        typeof row.checksum_sha256 === "string" &&
          /^[a-f0-9]{64}$/.test(row.checksum_sha256) &&
          Number.isSafeInteger(row.verified_at),
      );
    else integrity(row.checksum_sha256 === null && row.verified_at === null);
  }
  const queue = scoped(await db.queue_items.toArray(), owner);
  const tus = scoped(await db.tus_resume.toArray(), owner);
  const photos = scoped(await db.local_photo_state.toArray(), owner);
  const draftRows = scoped(await db.observation_drafts.toArray(), owner);
  const links = scoped(await db.draft_original_links.toArray(), owner);
  const commits = scoped(await db.draft_commits.toArray(), owner);
  for (const row of [...photos, ...draftRows, ...links, ...commits])
    integrity(sameBinding(row, owner));
  const recovery = await readDraftRecoverySnapshot(db, owner, {
    isolatedQueueIds,
    allowSynced: true,
  });
  const originalCleanups: OriginalCleanup[] = [];
  for (const terminal of scoped(await db.original_cleanups.toArray(), owner)) {
    const source = originals.find((row) => row.id === terminal.id);
    integrity(source);
    const validated = await readCleanup(db, owner, source, await db.original_blobs.get(source.id));
    integrity(validated);
    originalCleanups.push(validated);
  }
  const captured = scoped(await db.captured_sync.toArray(), owner);
  for (const row of captured) {
    const source = recovery.drafts.find((d) => d.draft.id === row.id);
    integrity(source);
    validateCapturedSync(row, owner, source.draft, source.links, originals);
  }
  const binaries: { id: string; local_id: string; size: number; mime: string }[] = [];
  // Read keys first, then one Blob at a time. Never enumerate foreign binaries.
  for (const id of await db.original_blobs.toCollection().primaryKeys()) {
    if (!id.startsWith(namespacedRecordId(owner, ""))) continue;
    integrity(originals.some((row) => row.id === id));
    const binary = await db.original_blobs.get(id);
    integrity(binary && sameNamespace(binary, owner));
    binaries.push({
      id,
      local_id: binary.local_id,
      size: binary.blob.size,
      mime: binary.blob.type,
    });
  }
  const legacyBinaries = [];
  for (const id of await db.media_blobs.toCollection().primaryKeys()) {
    if (!id.startsWith(namespacedRecordId(owner, ""))) continue;
    const binary = await db.media_blobs.get(id);
    integrity(
      binary &&
        sameNamespace(binary, owner) &&
        binary.id === namespacedRecordId(owner, binary.local_id),
    );
    integrity(
      binary.blob instanceof Blob &&
        binary.size === binary.blob.size &&
        binary.mime === binary.blob.type,
    );
    integrity(queue.some((row) => row.id === id && row.kind === "media"));
    legacyBinaries.push({ id, local_id: binary.local_id, size: binary.size, mime: binary.mime });
  }
  for (const row of queue) {
    integrity(row.id === namespacedRecordId(owner, row.local_id));
    integrity(["pending", "failed", "syncing", "synced"].includes(row.state));
    integrity(["active", "draft_held", "exported", "quarantined"].includes(row.disposition));
    integrity(["observation", "media"].includes(row.kind));
    if (row.disposition === "draft_held") {
      integrity(row.state === "pending" && row.server_id === null);
      integrity(
        commits.some(
          (record) => record.phase === "committed" && record.operation_keys.includes(row.id),
        ),
      );
    }
    if (row.state === "synced") {
      integrity(
        row.disposition === "active" &&
          typeof row.server_id === "string" &&
          row.server_id.length > 0,
      );
    }
    if (row.parent_local_id && !row.observation_server_id)
      integrity(
        queue.some(
          (parent) => parent.local_id === row.parent_local_id && parent.kind === "observation",
        ),
      );
    if (row.kind === "media" && row.disposition === "active" && row.state !== "synced")
      integrity(legacyBinaries.some((binary) => binary.id === row.id));
  }
  for (const row of tus) integrity(queue.some((item) => item.local_id === row.local_id));
  const switchJournals = (await db.switch_journals.toArray()).filter((row) =>
    sameNamespace(row, owner),
  );
  for (const row of switchJournals) {
    integrity(sameBinding(row.source_namespace, owner));
    integrity(["prepared", "committed", "failed"].includes(row.phase));
    integrity(["export", "discard", "claim_rekey"].includes(row.operation_kind));
    integrity(Array.isArray(row.expected_queue_ids));
    if (row.phase !== "committed")
      integrity(row.expected_queue_ids.every((id) => queue.some((item) => item.local_id === id)));
  }
  for (const row of isolated) {
    integrity(
      row.queue_ids.every((id) =>
        queue.some(
          (item) => item.id === id && item.disposition === "exported" && item.state !== "synced",
        ),
      ),
    );
    integrity(row.draft_ids.every((id) => draftRows.some((draft) => draft.id === id)));
    integrity(row.original_ids.every((id) => originals.some((original) => original.id === id)));
  }
  for (const row of journals.filter((journal) => journal.phase === "purged")) {
    integrity(
      row.original_ids.every(
        (id) =>
          !originals.some((original) => original.id === id) &&
          !binaries.some((binary) => binary.id === id),
      ),
    );
  }
  const syncedDraftIds = new Set(
    recovery.drafts
      .filter(
        ({ commit }) =>
          commit?.phase === "committed" &&
          commit.operation_keys.every((id) =>
            queue.some(
              (item) =>
                item.id === id &&
                item.disposition === "active" &&
                item.state === "synced" &&
                item.server_id,
            ),
          ),
      )
      .map(({ draft }) => draft.id),
  );
  for (const row of captured)
    if (row.body_state === "synced" && row.media.every((m) => m.state === "finalized" && m.receipt))
      syncedDraftIds.add(row.id);
  const retentionOriginalIds = originals
    .filter((original) => {
      const selected = links.filter(
        (link) => link.original_key === original.id && link.detached_at === null,
      );
      return selected.length > 0 && selected.every((link) => syncedDraftIds.has(link.draft_key));
    })
    .map((original) => original.id);
  const unresolvedQueueIds = queue
    .filter(
      (row) =>
        !isolatedQueueIds.has(row.id) &&
        (row.disposition === "draft_held" ||
          (row.disposition === "active" && row.state !== "synced")),
    )
    .map((row) => row.id);
  const unresolvedDraftIds = draftRows
    .filter((row) => !isolatedDraftIds.has(row.id) && !syncedDraftIds.has(row.id))
    .map((row) => row.id);
  const unresolvedOriginalIds = originals
    .filter((row) => !isolatedOriginalIds.has(row.id) && !retentionOriginalIds.includes(row.id))
    .map((row) => row.id);
  const pendingJournalIds = [
    ...journals
      .filter((row) => row.phase === "prepared" || row.phase === "trash_marked")
      .map((row) => row.id),
    ...originalCleanups.filter((row) => row.phase === "prepared").map((row) => row.id),
  ];
  const unresolvedSwitchIds = switchJournals
    .filter((row) => row.phase !== "committed")
    .map((row) => row.migration_id);
  const total =
    unresolvedQueueIds.length +
    unresolvedDraftIds.length +
    unresolvedOriginalIds.length +
    pendingJournalIds.length +
    unresolvedSwitchIds.length +
    tus.length +
    seals.filter(
      (row) =>
        row.state === "completion_unknown" &&
        !row.admitted_runtime_ids.includes(installationRuntime.runtimeSessionId),
    ).length;
  // Resume handles/credentials are omitted even from the private fingerprint.
  // TUS IDs/revisions/presence participate in the same coordinated snapshot.
  const fingerprint = canonical({
    ...(captured.length ? { captured } : {}),
    queue,
    originals,
    ...(originalCleanups.length ? { originalCleanups } : {}),
    photos,
    draftRows,
    links,
    commits,
    binaries,
    legacyBinaries,
    tus: tus.map((t) => ({
      id: t.id,
      local_id: t.local_id,
      created_at: t.created_at,
      updated_at: t.updated_at,
      has_resume_handle: Boolean(t.upload.uploadUrl || t.upload.parallelUploadUrls?.length),
    })),
    switchJournals,
    seals,
  });
  return {
    captured,
    queue,
    originals,
    originalCleanups,
    photos,
    recovery,
    journals,
    seals,
    legacyBinaries,
    fingerprint,
    unresolvedQueueIds,
    unresolvedDraftIds,
    unresolvedOriginalIds,
    retentionOriginalIds,
    pendingJournalIds,
    unresolvedSwitchIds,
    total,
    tusCount: tus.length,
    syncing: queue.some((row) => row.state === "syncing"),
  };
}

export type CustodyInventory = Awaited<ReturnType<typeof readCustodyInventory>>;
