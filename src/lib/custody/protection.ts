import type { ActiveNamespace, FieldQueueDb } from "@/lib/queue/db";
import { namespacedRecordId, sameNamespace } from "@/lib/queue/db";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import { z } from "zod";
import { OriginalVaultError } from "@/lib/original-vault/vault";

export async function assertBindingWritable(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  runtimeId = installationRuntime.runtimeSessionId,
) {
  for (const row of await db.custody_switch_seals.toArray()) {
    if (!sameNamespace(row, owner)) {
      if (row.id.startsWith(namespacedRecordId(owner, "")))
        throw new OriginalVaultError("INTEGRITY");
      continue;
    }
    if (
      !sameBinding(row, owner) ||
      row.id !== namespacedRecordId(owner, `switch:${bindingKey(owner)}`) ||
      !["completion_unknown", "completed"].includes(row.state) ||
      !z.uuid().safeParse(row.operation_id).success ||
      !Array.isArray(row.admitted_runtime_ids) ||
      !row.admitted_runtime_ids.every((id) => z.uuid().safeParse(id).success)
    )
      throw new OriginalVaultError("INTEGRITY");
    if (row.admitted_runtime_ids.includes(runtimeId)) continue;
    throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  }
}

/** Internal transaction helper; callers already hold installation coordination. */
export async function assertCustodyWritable(db: FieldQueueDb, owner: ActiveNamespace) {
  await assertBindingWritable(db, owner);
  for (const row of await db.custody_journals.toArray()) {
    if (!sameNamespace(row, owner)) continue;
    if (!sameBinding(row, owner)) throw new OriginalVaultError("INTEGRITY");
    // D resolves custody for a switch. Reopening its frozen/isolated generation
    // for B/C writes needs the later visible integration's explicit new workflow.
    if (row.phase !== "cancelled" && row.phase !== "purged")
      throw new OriginalVaultError("CONFLICT");
  }
}
