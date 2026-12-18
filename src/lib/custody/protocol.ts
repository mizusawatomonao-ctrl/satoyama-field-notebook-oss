"use client";

import { z } from "zod";
import {
  installationRuntime,
  bindingKey,
  sameBinding,
  type ContextToken,
  type IdentitySwitchContext,
} from "@/lib/installation/runtime";
import {
  readCustodyInventory,
  canonical,
  integrity,
  type CustodyInventory,
  validateJournal,
} from "./inventory";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import { OriginalVaultError } from "@/lib/original-vault/vault";
import { normalizedObservationFieldsSchema } from "@/lib/field/schemas";
import { extensionFor } from "@/lib/media/validate";
import {
  FieldQueueDb,
  getQueueDb,
  namespacedRecordId,
  sameNamespace,
  type ActiveNamespace,
  type MediaPayload,
} from "@/lib/queue/db";
import type { CustodyJournal, ExportFile } from "./types";

export type VerifyBinding = (signal: AbortSignal) => Promise<ActiveNamespace | null>;
export const EXPORT_PRIVACY_WARNING =
  "書き出す原本と記録には、希少種の位置情報・GPS・EXIFなどの機密情報が含まれる場合があります。原本は加工せず書き出します。保存先の公開範囲を確認してください。";
export const DISCARD_LOSS_WARNING =
  "この原本が唯一のコピーかもしれません。完全削除すると、このアプリ管理コピーは復元できません。他の写真アプリのコピーは削除しません。";

function uuid(id: string) {
  if (!z.uuid().safeParse(id).success) throw new OriginalVaultError("INVALID_INPUT");
}
function tokenCurrent(owner: ActiveNamespace, token: ContextToken | null) {
  if (
    !z
      .object({
        installation_id: z.uuid(),
        auth_context_id: z.uuid(),
        participant_id: z.uuid(),
        binding_id: z.uuid(),
        binding_epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        auth_kind: z.enum(["permanent", "anonymous"]),
      })
      .strict()
      .safeParse(owner).success
  )
    throw new OriginalVaultError("INVALID_INPUT");
  if (!token || !sameBinding(token.namespace, owner) || !installationRuntime.isCurrent(token))
    throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
}

async function exclusive<T>(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  action: (db: FieldQueueDb, context: IdentitySwitchContext) => Promise<T>,
): Promise<T> {
  tokenCurrent(owner, token);
  try {
    return await installationRuntime.withIdentitySwitchLock(
      owner,
      async (context) => {
        const db = new FieldQueueDb(getQueueDb(owner).name);
        let blocked = false;
        db.on("blocked", () => {
          blocked = true;
          db.close();
        });
        try {
          await db.open();
          context.assertCurrent();
          const result = await action(db, context);
          context.assertCurrent();
          return result;
        } catch (error) {
          if (blocked) throw new OriginalVaultError("UPGRADE_BLOCKED");
          throw error;
        } finally {
          db.close();
        }
      },
      verify,
    );
  } catch (error) {
    if (error instanceof OriginalVaultError) throw error;
    throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  } finally {
    installationRuntime.unfreeze(owner);
  }
}

/** All stores participate in snapshot/validation/commit rollback. No external awaits in IDB. */
async function transaction<T>(
  db: FieldQueueDb,
  context: IdentitySwitchContext,
  mode: "r" | "rw",
  action: () => Promise<T>,
) {
  context.assertCurrent();
  return db.transaction(mode, db.tables, async (tx) => {
    const unsubscribe = installationRuntime.subscribe(() => {
      try {
        context.assertCurrent();
      } catch {
        tx.abort();
      }
    });
    try {
      context.assertCurrent();
      const result = await action();
      context.assertCurrent();
      return result;
    } finally {
      unsubscribe();
    }
  });
}

function summary(inventory: CustodyInventory) {
  return {
    unresolved_queue_ids: inventory.unresolvedQueueIds,
    unresolved_draft_ids: inventory.unresolvedDraftIds,
    unresolved_original_ids: inventory.unresolvedOriginalIds,
    retention_only_original_ids: inventory.retentionOriginalIds,
    pending_operation_ids: inventory.pendingJournalIds,
    unresolved_legacy_journal_ids: inventory.unresolvedSwitchIds,
    tus_count: inventory.tusCount,
    in_flight_or_unknown: inventory.syncing,
    total: inventory.total,
    switch_completion_unknown: inventory.seals.some((row) => row.state === "completion_unknown"),
  };
}

export async function inventoryCustody(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
) {
  return exclusive(owner, token, verify, (db, context) =>
    transaction(db, context, "r", async () => summary(await readCustodyInventory(db, owner))),
  );
}

/** Narrow production compatibility gate. Invoke only inside existing exclusive switch. */
export async function assertLegacyCustodySafe(
  owner: ActiveNamespace,
  context: IdentitySwitchContext,
) {
  const db = getQueueDb(owner);
  const inventory = await transaction(db, context, "r", () => readCustodyInventory(db, owner));
  if (
    inventory.unresolvedDraftIds.length ||
    inventory.unresolvedOriginalIds.length ||
    inventory.pendingJournalIds.length ||
    inventory.unresolvedSwitchIds.length ||
    inventory.queue.some((row) => row.disposition === "draft_held")
  )
    throw new OriginalVaultError("CONFLICT");
  context.assertCurrent();
}

/** Persist BEFORE sign-out; upgraded Queue/Vault/draft writers check the seal. */
export async function sealCustodySwitch(owner: ActiveNamespace, context: IdentitySwitchContext) {
  const db = getQueueDb(owner);
  await transaction(db, context, "rw", async () => {
    await readCustodyInventory(db, owner);
    const id = namespacedRecordId(owner, `switch:${bindingKey(owner)}`);
    const existing = await db.custody_switch_seals.get(id);
    if (existing) integrity(sameBinding(existing, owner));
    await db.custody_switch_seals.put({
      ...owner,
      id,
      operation_id:
        existing?.state === "completion_unknown" ? existing.operation_id : crypto.randomUUID(),
      state: "completion_unknown",
      created_at: Date.now(),
      admitted_runtime_ids: [],
    });
  });
}

/** Same-full-binding recovery for a freshly loaded, canonically verified document.
 * A previously running tab cannot obtain this admission through token refresh,
 * delayed unfreeze or a callback: the runtime grants bootstrap only once.
 */
export async function bootstrapCustodyRuntime(owner: ActiveNamespace, verify: VerifyBinding) {
  if (!installationRuntime.claimInitialBootstrap()) return;
  try {
    // Normal startup with no switch seal preserves the verified generation and
    // makes no additional RPC. Only same-binding sealed recovery needs admission.
    const found = await installationRuntime.withDispatchLock(owner, async (token) => {
      const db = new FieldQueueDb(getQueueDb(owner).name);
      let blocked = false;
      db.on("blocked", () => {
        blocked = true;
        db.close();
      });
      try {
        await db.open();
        const rows = (await db.custody_switch_seals.toArray()).filter(
          (row) =>
            row.installation_id === owner.installation_id &&
            row.auth_context_id === owner.auth_context_id &&
            row.participant_id === owner.participant_id,
        );
        if (!installationRuntime.isCurrent(token))
          throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
        return rows;
      } catch (error) {
        if (blocked) throw new OriginalVaultError("UPGRADE_BLOCKED");
        throw error;
      } finally {
        db.close();
      }
    });
    if (!found) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
    if (!found.length) return;
    await exclusive(owner, installationRuntime.capture(owner), verify, (db, context) =>
      transaction(db, context, "rw", async () => {
        for (const row of await db.custody_switch_seals.toArray()) {
          if (
            row.installation_id !== owner.installation_id ||
            row.auth_context_id !== owner.auth_context_id ||
            row.participant_id !== owner.participant_id
          )
            continue;
          integrity(sameBinding(row, owner));
          await db.custody_switch_seals.put({
            ...row,
            admitted_runtime_ids: [
              ...new Set([...row.admitted_runtime_ids, installationRuntime.runtimeSessionId]),
            ],
          });
        }
      }),
    );
  } catch (error) {
    installationRuntime.retryInitialBootstrap();
    throw error;
  }
}

function safeMediaPayload(p: MediaPayload) {
  // Explicit allowlist: unknown SDK/error/credential fields cannot enter a manifest.
  return {
    mime_type: p.mime_type,
    size_bytes: p.size_bytes,
    original_filename: p.original_filename,
    device_file_time: p.device_file_time,
    display_order: p.display_order,
    media_role: p.media_role,
    evidence_kind: p.evidence_kind,
    source_local_id: p.source_local_id,
    captured_at: p.captured_at,
    captured_at_source: p.captured_at_source,
    width: p.width,
    height: p.height,
    duration_ms: p.duration_ms,
  };
}
function manifest(
  owner: ActiveNamespace,
  operationId: string,
  inventory: CustodyInventory,
  files: ExportFile[],
) {
  return JSON.stringify(
    {
      schema: "satoyama-field-custody-recovery",
      schema_version: 1,
      operation_id: operationId,
      source_binding: owner,
      created_at: new Date().toISOString(),
      custody_status: "DESTINATION-UNCONFIRMED",
      scientific_acceptance: "NOT-ASSERTED",
      warning: EXPORT_PRIVACY_WARNING,
      files: files.map(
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
      originals: inventory.originals.map((o) => ({
        local_original_id: o.local_id,
        record_id: o.id,
        received_via: o.received_via,
        received_at: o.received_at,
        mime_type: o.mime_type,
        size_bytes: o.size_bytes,
        original_filename: o.original_filename,
        file_last_modified: o.file_last_modified,
        verification_state: o.verification_state,
        checksum_sha256: o.checksum_sha256,
        retention_only: inventory.retentionOriginalIds.includes(o.id),
        ...(inventory.originalCleanups.some(
          (entry) => entry.id === o.id && entry.phase === "purged",
        )
          ? { local_binary: "purged_after_external_custody" }
          : {}),
      })),
      ...(inventory.originalCleanups.length
        ? {
            original_cleanup_evidence: inventory.originalCleanups
              .filter((entry) => entry.phase === "purged")
              .map(({ id, operation_id, manifest_sha256, purged_at }) => ({
                record_id: id,
                operation_id,
                manifest_sha256,
                purged_at,
                reason: "purged_after_external_custody",
              })),
          }
        : {}),
      ...(inventory.captured.length ? { captured_sync: inventory.captured } : {}),
      drafts: inventory.recovery.drafts.map(({ draft, links, commit }) => ({
        draft_id: draft.draft_id,
        revision: draft.revision,
        state: draft.state,
        survey_id: draft.survey_id,
        session_id: draft.session_id,
        form_values: draft.form_values,
        creation_input: draft.creation_input,
        ...(draft.v2_capture ? { v2_capture: draft.v2_capture } : {}),
        created_at: draft.created_at,
        updated_at: draft.updated_at,
        associations: links.map((l) => ({
          link_operation_id: l.link_operation_id,
          local_original_id: l.local_original_id,
          display_order: l.display_order,
          provenance: l.provenance,
          selected_at: l.selected_at,
          detached_at: l.detached_at,
          detach_operation_id: l.detach_operation_id,
        })),
        operation: commit
          ? {
              phase: commit.phase,
              prepared_at: commit.prepared_at,
              committed_at: commit.committed_at,
              observation_client_sync_id: commit.observation_client_sync_id,
              normalized_payload: normalizedObservationFieldsSchema
                .extend({ survey_id: z.uuid() })
                .strict()
                .parse(commit.input.payload),
              media: commit.media.map((m) => ({
                media_client_sync_id: m.media_client_sync_id,
                local_original_id: m.local_original_id,
                link_operation_id: m.link_operation_id,
                payload: safeMediaPayload(m.payload),
              })),
            }
          : null,
      })),
      photo_intents: inventory.photos.map((p) => ({
        local_original_id: p.local_original_id,
        intent: p.intent,
        revision: p.revision,
      })),
      queue: inventory.queue.map((q) => ({
        local_id: q.local_id,
        kind: q.kind,
        parent_local_id: q.parent_local_id,
        survey_id: q.survey_id,
        server_id: q.server_id,
        observation_server_id: q.observation_server_id,
        state: q.state,
        disposition: q.disposition,
        payload:
          q.kind === "media"
            ? safeMediaPayload(q.payload as MediaPayload)
            : normalizedObservationFieldsSchema
                .extend({ survey_id: z.uuid() })
                .strip()
                .parse(q.payload),
      })),
      prior_resolutions: inventory.journals.map((j) => ({
        operation_id: j.operation_id,
        kind: j.kind,
        phase: j.phase,
        confirmation: j.confirmation,
        queue_ids: j.queue_ids,
        draft_ids: j.draft_ids,
        original_ids: j.original_ids,
      })),
      legacy_operations: inventory.unresolvedSwitchIds,
      tus_state_present: inventory.tusCount > 0,
    },
    null,
    2,
  );
}

async function journal(db: FieldQueueDb, owner: ActiveNamespace, operationId: string) {
  uuid(operationId);
  const row = await db.custody_journals.get(namespacedRecordId(owner, operationId));
  integrity(row);
  validateJournal(row, owner);
  return row;
}

function pendingConflict(inventory: CustodyInventory, except?: string) {
  if (
    inventory.pendingJournalIds.some((id) => id !== except) ||
    inventory.unresolvedSwitchIds.length ||
    inventory.seals.some(
      (row) =>
        row.state === "completion_unknown" &&
        !row.admitted_runtime_ids.includes(installationRuntime.runtimeSessionId),
    ) ||
    inventory.syncing
  )
    throw new OriginalVaultError("CONFLICT");
}

/** A restart reuses the caller's operation ID. The durable set precedes ANY handoff. */
export async function prepareCustodyExport(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
) {
  uuid(operationId);
  return exclusive(owner, token, verify, async (db, context) => {
    const existing = await transaction(db, context, "r", () =>
      db.custody_journals.get(namespacedRecordId(owner, operationId)),
    );
    if (existing) {
      validateJournal(existing, owner);
      if (existing.kind !== "export" || existing.phase === "cancelled")
        throw new OriginalVaultError("CONFLICT");
      await transaction(db, context, "r", () => readCustodyInventory(db, owner));
      return existing.files;
    }
    const inventory = await transaction(db, context, "r", () => readCustodyInventory(db, owner));
    pendingConflict(inventory);
    const files: ExportFile[] = [];
    const addFile = async (
      kind: "original" | "legacy_media",
      id: string,
      localId: string,
      blob: Blob,
      canonicalChecksum: string | null = null,
    ) => {
      const digest = await sha256Hex(await blob.arrayBuffer());
      integrity(canonicalChecksum === null || digest === canonicalChecksum);
      context.assertCurrent();
      files.push({
        file_id: `${kind}:${localId}`,
        kind,
        record_id: id,
        filename: `${kind}-${localId}.${extensionFor(blob.type)}`,
        mime_type: blob.type,
        size_bytes: blob.size,
        checksum_sha256: digest,
        attempts: 0,
        attempt_id: null,
        handoff: "not_requested",
      });
    };
    // One persisted original at a time, exact bytes, no decode/re-encode/base64 bundle.
    const purged = new Set(
      inventory.originalCleanups
        .filter((entry) => entry.phase === "purged")
        .map((entry) => entry.id),
    );
    for (const original of inventory.originals) {
      if (purged.has(original.id)) continue;
      const binary = await db.original_blobs.get(original.id);
      integrity(binary);
      await addFile(
        "original",
        original.id,
        original.local_id,
        binary.blob,
        original.checksum_sha256,
      );
    }
    for (const original of inventory.legacyBinaries.filter((b) =>
      inventory.unresolvedQueueIds.includes(b.id),
    )) {
      const binary = await db.media_blobs.get(original.id);
      integrity(binary);
      await addFile("legacy_media", original.id, original.local_id, binary.blob);
    }
    const manifestJson = manifest(owner, operationId, inventory, files);
    const manifestBlob = new Blob([manifestJson], { type: "application/json" });
    const manifestFile: ExportFile = {
      file_id: "manifest",
      kind: "manifest",
      record_id: null,
      filename: `satoyama-custody-${operationId}.json`,
      mime_type: manifestBlob.type,
      size_bytes: manifestBlob.size,
      checksum_sha256: await sha256Hex(await manifestBlob.arrayBuffer()),
      attempts: 0,
      attempt_id: null,
      handoff: "not_requested",
    };
    await context.revalidate();
    await transaction(db, context, "rw", async () => {
      const fresh = await readCustodyInventory(db, owner);
      integrity(fresh.fingerprint === inventory.fingerprint);
      pendingConflict(fresh);
      const now = Date.now();
      await db.custody_journals.add({
        ...owner,
        id: namespacedRecordId(owner, operationId),
        operation_id: operationId,
        schema_version: 1,
        kind: "export",
        phase: "prepared",
        frozen_inventory: inventory.fingerprint,
        queue_ids: inventory.unresolvedQueueIds,
        draft_ids: inventory.unresolvedDraftIds,
        original_ids: inventory.unresolvedOriginalIds,
        files: [manifestFile, ...files],
        manifest_json: manifestJson,
        confirmation: null,
        confirmed_at: null,
        loss_acknowledged_at: null,
        created_at: now,
        updated_at: now,
      });
    });
    return [manifestFile, ...files];
  });
}

async function fileBlob(db: FieldQueueDb, row: CustodyJournal, file: ExportFile) {
  let blob: Blob | undefined;
  if (file.kind === "manifest") blob = new Blob([row.manifest_json!], { type: "application/json" });
  else {
    integrity(file.record_id?.startsWith(namespacedRecordId(row, "")));
    const binary =
      file.kind === "original"
        ? await db.original_blobs.get(file.record_id!)
        : await db.media_blobs.get(file.record_id!);
    integrity(binary && sameNamespace(binary, row));
    blob = binary.blob;
  }
  integrity(blob && blob.size === file.size_bytes && blob.type === file.mime_type);
  integrity((await sha256Hex(await blob.arrayBuffer())) === file.checksum_sha256);
  return blob;
}

/** Blob creation marks an UNKNOWN attempt, never successful storage or isolation. */
export async function readCustodyExportFile(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
  fileId: string,
) {
  const result = await exclusive(owner, token, verify, async (db, context) => {
    const row = await transaction(db, context, "r", () => journal(db, owner, operationId));
    if (row.kind !== "export" || row.phase !== "prepared") throw new OriginalVaultError("CONFLICT");
    const file = row.files.find((f) => f.file_id === fileId);
    if (!file) throw new OriginalVaultError("INVALID_INPUT");
    const blob = await fileBlob(db, row, file);
    const attemptId = crypto.randomUUID();
    await transaction(db, context, "rw", async () => {
      const fresh = await journal(db, owner, operationId);
      integrity(canonical(fresh) === canonical(row));
      const inventory = await readCustodyInventory(db, owner);
      integrity(inventory.fingerprint === row.frozen_inventory);
      await db.custody_journals.put({
        ...row,
        updated_at: Date.now(),
        files: row.files.map((f) =>
          f.file_id === fileId
            ? { ...f, attempts: f.attempts + 1, attempt_id: attemptId, handoff: "unknown" }
            : f,
        ),
      });
    });
    return { blob, filename: file.filename, attempt_id: attemptId };
  });
  const handoffToken = installationRuntime.capture(owner);
  if (!handoffToken) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  return { ...result, handoff_token: handoffToken };
}

export async function recordCustodyExportHandoff(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
  fileId: string,
  attemptId: string,
  outcome: "requested" | "unknown" | "failed",
) {
  uuid(attemptId);
  if (!["requested", "unknown", "failed"].includes(outcome))
    throw new OriginalVaultError("INVALID_INPUT");
  return exclusive(owner, token, verify, (db, context) =>
    transaction(db, context, "rw", async () => {
      const row = await journal(db, owner, operationId);
      if (row.phase !== "prepared" || row.kind !== "export")
        throw new OriginalVaultError("CONFLICT");
      const file = row.files.find((f) => f.file_id === fileId);
      if (!file || file.attempt_id !== attemptId) throw new OriginalVaultError("CONFLICT");
      await db.custody_journals.put({
        ...row,
        updated_at: Date.now(),
        files: row.files.map((f) => (f.file_id === fileId ? { ...f, handoff: outcome } : f)),
      });
    }),
  );
}

/** Only a separately explicit destination check can atomically resolve custody. */
export async function confirmCustodyExport(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
  confirmation: { action: "I_CHECKED_DESTINATION_FILES"; received_file_ids: string[] },
) {
  if (confirmation.action !== "I_CHECKED_DESTINATION_FILES")
    throw new OriginalVaultError("INVALID_INPUT");
  return exclusive(owner, token, verify, async (db, context) => {
    const row = await transaction(db, context, "r", () => journal(db, owner, operationId));
    if (row.kind !== "export" || !["prepared", "isolated"].includes(row.phase))
      throw new OriginalVaultError("CONFLICT");
    integrity(
      new Set(confirmation.received_file_ids).size === confirmation.received_file_ids.length,
    );
    if (
      canonical([...confirmation.received_file_ids].sort()) !==
        canonical(row.files.map((f) => f.file_id).sort()) ||
      row.files.some((f) => f.handoff !== "requested")
    )
      throw new OriginalVaultError("CONFLICT");
    if (row.phase === "isolated") {
      await transaction(db, context, "r", () => readCustodyInventory(db, owner));
      return { confirmation: "USER-CONFIRMED" as const, phase: "isolated" as const };
    }
    for (const file of row.files) {
      await fileBlob(db, row, file);
      context.assertCurrent();
    }
    await context.revalidate();
    await transaction(db, context, "rw", async () => {
      const fresh = await journal(db, owner, operationId);
      integrity(canonical(fresh) === canonical(row));
      const inventory = await readCustodyInventory(db, owner);
      pendingConflict(inventory, row.id);
      integrity(inventory.fingerprint === row.frozen_inventory);
      const now = Date.now();
      for (const id of row.queue_ids) {
        const item = await db.queue_items.get(id);
        integrity(item && item.state !== "synced" && item.state !== "syncing");
        await db.queue_items.put({ ...item, disposition: "exported", updated_at: now });
      }
      const tusIds = (await db.tus_resume.toArray())
        .filter((t) => row.queue_ids.includes(namespacedRecordId(owner, t.local_id)))
        .map((t) => t.id);
      await db.tus_resume.bulkDelete(tusIds);
      await db.custody_journals.put({
        ...row,
        phase: "isolated",
        confirmation: "USER-CONFIRMED",
        confirmed_at: now,
        updated_at: now,
      });
    });
    return { confirmation: "USER-CONFIRMED" as const, phase: "isolated" as const };
  });
}

export async function cancelCustodyOperation(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
) {
  return exclusive(owner, token, verify, (db, context) =>
    transaction(db, context, "rw", async () => {
      const row = await journal(db, owner, operationId);
      if (!["prepared", "trash_marked", "cancelled"].includes(row.phase))
        throw new OriginalVaultError("CONFLICT");
      await db.custody_journals.put({ ...row, phase: "cancelled", updated_at: Date.now() });
    }),
  );
}

function discardEligible(inventory: CustodyInventory, ids: string[], except?: string) {
  pendingConflict(inventory, except);
  for (const id of ids) {
    integrity(inventory.originals.some((o) => o.id === id));
    // A synced record can outlive its server original. Keep its Vault copy
    // out of this discard flow regardless of the historical sync receipt.
    if (inventory.retentionOriginalIds.includes(id)) throw new OriginalVaultError("CONFLICT");
    // Historical selection is conservatively protected too. No later scientific
    // retention authority is invented by D, export, abandoned drafts or sync.
    if (
      inventory.recovery.drafts.some(
        ({ links, commit }) =>
          links.some((l) => l.original_key === id) ||
          commit?.media.some((m) => m.original_key === id),
      ) ||
      inventory.journals.some(
        (j) =>
          j.id !== except &&
          j.phase !== "cancelled" &&
          j.phase !== "purged" &&
          (j.original_ids.includes(id) || j.files.some((f) => f.record_id === id)),
      )
    )
      throw new OriginalVaultError("CONFLICT");
    const localId = inventory.originals.find((o) => o.id === id)!.local_id;
    if (
      inventory.queue.some(
        (q) =>
          q.local_id === localId ||
          (q.kind === "media" && (q.payload as MediaPayload).source_local_id === localId),
      )
    )
      throw new OriginalVaultError("CONFLICT");
  }
}

/** Durable intent only: neither confirmation nor byte deletion. Exact target IDs. */
export async function prepareCustodyDiscard(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
  originalIds: string[],
) {
  uuid(operationId);
  if (!originalIds.length || new Set(originalIds).size !== originalIds.length)
    throw new OriginalVaultError("INVALID_INPUT");
  originalIds.forEach(uuid);
  const ids = originalIds.map((id) => namespacedRecordId(owner, id)).sort();
  return exclusive(owner, token, verify, (db, context) =>
    transaction(db, context, "rw", async () => {
      const existing = await db.custody_journals.get(namespacedRecordId(owner, operationId));
      if (existing) {
        validateJournal(existing, owner);
        if (existing.kind !== "discard" || canonical(existing.original_ids) !== canonical(ids))
          throw new OriginalVaultError("CONFLICT");
        return existing.phase;
      }
      const inventory = await readCustodyInventory(db, owner);
      discardEligible(inventory, ids);
      const now = Date.now();
      await db.custody_journals.add({
        ...owner,
        id: namespacedRecordId(owner, operationId),
        operation_id: operationId,
        schema_version: 1,
        kind: "discard",
        phase: "prepared",
        frozen_inventory: inventory.fingerprint,
        queue_ids: [],
        draft_ids: [],
        original_ids: ids,
        files: [],
        manifest_json: null,
        confirmation: null,
        confirmed_at: null,
        loss_acknowledged_at: null,
        created_at: now,
        updated_at: now,
      });
      return "prepared" as const;
    }),
  );
}

/** First meaningful confirmation, reversible trash. It frees NO byte capacity. */
export async function confirmCustodyDiscardIntent(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
  action: "THESE_ORIGINALS_ARE_UNWANTED_AND_MAY_BE_THE_ONLY_COPY",
) {
  if (action !== "THESE_ORIGINALS_ARE_UNWANTED_AND_MAY_BE_THE_ONLY_COPY")
    throw new OriginalVaultError("INVALID_INPUT");
  return exclusive(owner, token, verify, (db, context) =>
    transaction(db, context, "rw", async () => {
      const row = await journal(db, owner, operationId);
      if (row.kind !== "discard" || !["prepared", "trash_marked"].includes(row.phase))
        throw new OriginalVaultError("CONFLICT");
      const inventory = await readCustodyInventory(db, owner);
      discardEligible(inventory, row.original_ids, row.id);
      integrity(inventory.fingerprint === row.frozen_inventory);
      const now = Date.now();
      await db.custody_journals.put({
        ...row,
        phase: "trash_marked",
        loss_acknowledged_at: row.loss_acknowledged_at ?? now,
        updated_at: now,
      });
      return "trash_marked" as const;
    }),
  );
}

/** Separate irreversible action. Atomic deletion + tombstone; no automatic retry. */
export async function purgeCustodyDiscard(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  operationId: string,
  action: "PERMANENTLY_DELETE_THESE_APP_COPIES",
) {
  if (action !== "PERMANENTLY_DELETE_THESE_APP_COPIES")
    throw new OriginalVaultError("INVALID_INPUT");
  return exclusive(owner, token, verify, async (db, context) => {
    await context.revalidate();
    return transaction(db, context, "rw", async () => {
      const row = await journal(db, owner, operationId);
      if (row.kind !== "discard") throw new OriginalVaultError("CONFLICT");
      const inventory = await readCustodyInventory(db, owner);
      if (row.phase === "purged") return "purged" as const; // Receipt, no repeat deletion.
      if (row.phase !== "trash_marked" || row.loss_acknowledged_at === null)
        throw new OriginalVaultError("CONFLICT");
      discardEligible(inventory, row.original_ids, row.id);
      integrity(inventory.fingerprint === row.frozen_inventory);
      await db.original_blobs.bulkDelete(row.original_ids);
      await db.local_originals.bulkDelete(row.original_ids);
      await db.local_photo_state.bulkDelete(row.original_ids);
      const now = Date.now();
      // Minimized tombstone: no filenames, bytes, EXIF or private metadata snapshot.
      await db.custody_journals.put({
        ...row,
        phase: "purged",
        frozen_inventory: "",
        confirmation: "USER-CONFIRMED",
        confirmed_at: now,
        updated_at: now,
      });
      return "purged" as const;
    });
  });
}

/** Read only recovery. No share/download/confirmation/deletion is repeated. */
export async function recoverCustodyOperations(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
) {
  return exclusive(owner, token, verify, (db, context) =>
    transaction(db, context, "r", async () => {
      const inventory = await readCustodyInventory(db, owner);
      return inventory.journals.map((row) => ({
        operation_id: row.operation_id,
        kind: row.kind,
        phase: row.phase,
        confirmation: row.confirmation,
        original_ids: row.original_ids,
        targets: inventory.originals
          .filter((original) => row.original_ids.includes(original.id))
          .map((original) => ({
            local_original_id: original.local_id,
            filename: original.original_filename,
            size_bytes: original.size_bytes,
            mime_type: original.mime_type,
          })),
        files: row.files,
        inventory_changed:
          row.phase === "prepared" || row.phase === "trash_marked"
            ? inventory.fingerprint !== row.frozen_inventory
            : false,
        next_action:
          row.phase === "prepared" && row.kind === "export"
            ? ("CHECK_DESTINATION_OR_EXPLICITLY_RETRY" as const)
            : row.phase === "trash_marked"
              ? ("RESTORE_OR_SEPARATELY_CONFIRM_PURGE" as const)
              : row.phase === "prepared"
                ? ("CONFIRM_UNWANTED_OR_CANCEL" as const)
                : ("REVIEW_RECEIPT" as const),
      }));
    }),
  );
}

/** Recheck and complete sign-out while still holding exclusive installation lock. */
export async function completeCustodySwitch(
  owner: ActiveNamespace,
  token: ContextToken | null,
  verify: VerifyBinding,
  finish: () => Promise<void>,
) {
  await exclusive(owner, token, verify, async (db, context) => {
    const inventory = await transaction(db, context, "r", () => readCustodyInventory(db, owner));
    const unknownSwitches = inventory.seals.filter(
      (row) =>
        row.state === "completion_unknown" &&
        !row.admitted_runtime_ids.includes(installationRuntime.runtimeSessionId),
    ).length;
    if (inventory.total !== unknownSwitches) throw new OriginalVaultError("CONFLICT");
    await context.revalidate();
    await transaction(db, context, "r", async () => {
      const fresh = await readCustodyInventory(db, owner);
      integrity(fresh.total === unknownSwitches && fresh.fingerprint === inventory.fingerprint);
    });
    await sealCustodySwitch(owner, context);
    context.assertCurrent();
    await finish();
    await transaction(db, context, "rw", async () => {
      for (const row of (await readCustodyInventory(db, owner)).seals)
        await db.custody_switch_seals.put({ ...row, state: "completed" });
    });
  });
  installationRuntime.invalidate(owner);
}
