"use client";

import { assertBulkCurrent } from "@/lib/local-drafts/bulk-media";
import type { ContextToken } from "@/lib/installation/runtime";
import { checkedLocalExport, individualLimit } from "@/lib/media/original-custody/browser";
import { custodyHistoryIdentity } from "@/lib/media/original-custody/history";
import { custodyJob, sameTarget } from "@/lib/media/original-custody/workspace";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  openCustodyBlob,
  readLocalCustodyInventory,
  type LocalCustodyRow,
} from "./custody-inventory";
import type { LocalCustodySource } from "./custody-manifest";

export const mobileVaultBatchBytes = 16 * 1024 * 1024;
export const mobileVaultBatchCount = 20;

export const vaultHistoryKey = (source: LocalCustodySource) =>
  custodyHistoryIdentity(source.id, source.digest.value, source.size);

export function homeVaultJob(
  owner: ActiveNamespace,
  token: ContextToken,
  signal: AbortSignal,
  account?: string,
) {
  const check = () => assertBulkCurrent(owner, token, signal.aborted);
  async function inventory() {
    check();
    const rows = await readLocalCustodyInventory(owner, token, signal, true);
    check();
    return rows.filter((row) => row.captured);
  }
  async function sourceFile(row: LocalCustodyRow) {
    const source = row.exportSource;
    if (!source) throw new Error("vault_source_unavailable");
    check();
    const blob = await openCustodyBlob(owner, token, row.id, source);
    const checked = await checkedLocalExport(blob, source.size, source.digest.value, check);
    check();
    return new File([checked], source.exportName, { type: source.mime });
  }
  async function currentL2(rows: LocalCustodyRow[]) {
    if (!account) return [];
    const job = custodyJob(token, signal, account);
    const current = new Map((await inventory()).map((row) => [row.id, row]));
    const originals = [];
    for (const row of rows) {
      const fresh = current.get(row.id);
      if (
        !row.original ||
        !fresh?.original ||
        !sameTarget({ source: "device", row }, { source: "device", row: fresh })
      )
        continue;
      try {
        await job.confirmLocal(fresh.original);
        check();
        originals.push(fresh.original);
      } catch {
        check();
      }
    }
    check();
    return originals;
  }
  return { check, inventory, sourceFile, currentL2 };
}

/** At most one bounded batch is retained for the next explicit device save. */
export function nextMobileVaultBatch(rows: LocalCustodyRow[]) {
  const batch: LocalCustodyRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (!row.exportSource || row.size > individualLimit) continue;
    if (!batch.length && row.size > mobileVaultBatchBytes) return [row];
    if (bytes + row.size > mobileVaultBatchBytes || batch.length === mobileVaultBatchCount) break;
    batch.push(row);
    bytes += row.size;
  }
  return batch;
}

/** This archive is only transport. Verification uses its extracted File entries. */
export async function makeMobileVaultArchive(files: File[], check: () => void) {
  if (
    !files.length ||
    files.length > mobileVaultBatchCount ||
    files.reduce((sum, file) => sum + file.size, 0) > mobileVaultBatchBytes ||
    new Set(files.map((file) => file.name)).size !== files.length
  )
    throw new Error("vault_batch_size");
  const { Zip, ZipPassThrough } = await import("fflate");
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const archive = new Zip((error, chunk) => {
    if (error) throw error;
    parts.push(new Uint8Array(chunk));
  });
  for (const file of files) {
    check();
    const entry = new ZipPassThrough(file.name);
    archive.add(entry);
    const reader = file.stream().getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        check();
        if (done) break;
        entry.push(value);
      }
      entry.push(new Uint8Array(0), true);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  archive.end();
  check();
  return new File(parts, `satoyama-originals-${crypto.randomUUID()}.zip`, {
    type: "application/zip",
  });
}
