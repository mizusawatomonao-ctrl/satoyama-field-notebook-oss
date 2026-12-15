"use client";

import { readCustodyInventory } from "@/lib/custody/inventory";
import { assertBindingWritable } from "@/lib/custody/protection";

import {
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  queueItemsForNamespace,
  sameNamespace,
  type ActiveNamespace,
  type QueueItem,
  type SwitchJournal,
} from "@/lib/queue/db";

export interface NamespaceUnresolvedState {
  pending: number;
  failed: number;
  syncing: number;
  total: number;
}

/** Legacy format cannot represent Vault/draft custody. No fallback to its handoff semantics. */
async function requireLegacyCompatible(namespace: ActiveNamespace): Promise<void> {
  const db = getQueueDb(namespace);
  await db.transaction("r", db.tables, async () => {
    await assertBindingWritable(db, namespace);
    if (
      (await queueItemsForNamespace(db, namespace)).some((row) => row.disposition === "draft_held")
    )
      throw new Error("vault_custody_resolution_required");
    let modern = false;
    for (const table of [
      db.local_originals,
      db.observation_drafts,
      db.draft_original_links,
      db.local_photo_state,
      db.draft_commits,
      db.custody_journals,
      db.observation_discards,
    ])
      if ((await table.toArray()).some((row) => sameNamespace(row, namespace))) modern = true;
    if (
      (await db.original_blobs.toCollection().primaryKeys()).some((id) =>
        id.startsWith(namespacedRecordId(namespace, "")),
      )
    )
      modern = true;
    if (!modern) return;
    const inventory = await readCustodyInventory(db, namespace);
    if (
      inventory.unresolvedDraftIds.length ||
      inventory.unresolvedOriginalIds.length ||
      inventory.pendingJournalIds.length
    )
      throw new Error("vault_custody_resolution_required");
  });
}

export async function unresolvedNamespaceState(
  namespace: ActiveNamespace,
): Promise<NamespaceUnresolvedState> {
  const items = (await queueItemsForNamespace(getQueueDb(namespace), namespace)).filter(
    (item) => item.disposition === "active" && item.state !== "synced",
  );
  return {
    pending: items.filter((item) => item.state === "pending").length,
    failed: items.filter((item) => item.state === "failed").length,
    syncing: items.filter((item) => item.state === "syncing").length,
    total: items.length,
  };
}

export interface QueueExportArtifact {
  schema: "satoyama-field-queue-export";
  schema_version: 1;
  exported_at: string;
  source_namespace: ActiveNamespace;
  queue_items: QueueItem[];
  media: { local_id: string; mime: string; size: number; base64: string }[];
}

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/** Export contains user payload/bytes but never tokens or TUS bearer resume handles. */
export async function exportAndIsolateNamespace(
  namespace: ActiveNamespace,
): Promise<{ artifact: Blob; filename: string }> {
  await requireLegacyCompatible(namespace);
  const db = getQueueDb(namespace);
  const items = (await queueItemsForNamespace(db, namespace)).filter(
    (item) => item.disposition === "active" && item.state !== "synced",
  );
  if (items.some((item) => item.state === "syncing")) {
    throw new Error("ambiguous_in_flight_operation");
  }
  const blobs = await db.media_blobs.bulkGet(items.map((item) => item.id));
  const media = await Promise.all(
    blobs
      .filter((value): value is NonNullable<typeof value> => Boolean(value))
      .map(async (value) => ({
        local_id: value.local_id,
        mime: value.mime,
        size: value.size,
        base64: await blobBase64(value.blob),
      })),
  );
  const artifact: QueueExportArtifact = {
    schema: "satoyama-field-queue-export",
    schema_version: 1,
    exported_at: new Date().toISOString(),
    source_namespace: namespace,
    queue_items: items,
    media,
  };
  const migrationId = crypto.randomUUID();
  const now = Date.now();
  const journal: SwitchJournal = {
    ...namespaceColumns(namespace),
    migration_id: migrationId,
    source_namespace: namespace,
    target_namespace: null,
    operation_kind: "export",
    schema_version: 1,
    expected_queue_ids: items.map((item) => item.local_id),
    phase: "committed",
    server_claim_receipt: null,
    created_at: now,
    updated_at: now,
  };
  await db.transaction("rw", db.queue_items, db.tus_resume, db.switch_journals, async () => {
    const fresh = await db.queue_items.bulkGet(items.map((item) => item.id));
    if (fresh.some((item) => item?.state === "syncing")) {
      throw new Error("ambiguous_in_flight_operation");
    }
    await db.queue_items.bulkPut(
      fresh
        .filter((item): item is QueueItem => Boolean(item))
        .map((item) => ({ ...item, disposition: "exported", updated_at: now })),
    );
    const tus = await db.tus_resume
      .where("[installation_id+auth_context_id+participant_id+local_id]")
      .anyOf(
        items.map((item) => [
          namespace.installation_id,
          namespace.auth_context_id,
          namespace.participant_id,
          item.local_id,
        ]),
      )
      .primaryKeys();
    await db.tus_resume.bulkDelete(tus);
    await db.switch_journals.add(journal);
  });
  return {
    artifact: new Blob([JSON.stringify(artifact)], { type: "application/json" }),
    filename: `satoyama-field-export-${new Date().toISOString().replaceAll(":", "-")}.json`,
  };
}

export async function discardNamespaceUnresolved(namespace: ActiveNamespace): Promise<number> {
  await requireLegacyCompatible(namespace);
  const db = getQueueDb(namespace);
  const items = (await queueItemsForNamespace(db, namespace)).filter(
    (item) => item.disposition === "active" && item.state !== "synced",
  );
  if (items.some((item) => item.state === "syncing")) {
    throw new Error("ambiguous_in_flight_operation");
  }
  const now = Date.now();
  const journal: SwitchJournal = {
    ...namespaceColumns(namespace),
    migration_id: crypto.randomUUID(),
    source_namespace: namespace,
    target_namespace: null,
    operation_kind: "discard",
    schema_version: 1,
    expected_queue_ids: items.map((item) => item.local_id),
    phase: "committed",
    server_claim_receipt: null,
    created_at: now,
    updated_at: now,
  };
  await db.transaction(
    "rw",
    db.queue_items,
    db.media_blobs,
    db.tus_resume,
    db.switch_journals,
    async () => {
      const fresh = await db.queue_items.bulkGet(items.map((item) => item.id));
      if (fresh.some((item) => item?.state === "syncing")) {
        throw new Error("ambiguous_in_flight_operation");
      }
      await db.switch_journals.add(journal);
      await db.queue_items.bulkDelete(items.map((item) => item.id));
      await db.media_blobs.bulkDelete(items.map((item) => item.id));
      const tus = (await db.tus_resume.toArray())
        .filter(
          (record) =>
            sameNamespace(record, namespace) &&
            items.some((item) => item.local_id === record.local_id),
        )
        .map((record) => record.id);
      await db.tus_resume.bulkDelete(tus);
    },
  );
  return items.length;
}

export async function prepareClaimRekeyJournal(
  source: ActiveNamespace,
  target: ActiveNamespace,
  serverClaimReceipt: string,
): Promise<string> {
  if (!serverClaimReceipt.trim()) throw new Error("server_claim_receipt_required");
  if (source.installation_id !== target.installation_id) {
    throw new Error("cross_installation_rekey_forbidden");
  }
  const db = getQueueDb(source);
  const eligible = (await queueItemsForNamespace(db, source)).filter(
    (item) => item.disposition === "active",
  );
  const now = Date.now();
  const migrationId = crypto.randomUUID();
  await db.switch_journals.add({
    ...namespaceColumns(source),
    migration_id: migrationId,
    source_namespace: source,
    target_namespace: target,
    operation_kind: "claim_rekey",
    schema_version: 1,
    expected_queue_ids: eligible.map((item) => item.local_id),
    phase: "prepared",
    server_claim_receipt: serverClaimReceipt,
    created_at: now,
    updated_at: now,
  });
  return migrationId;
}
