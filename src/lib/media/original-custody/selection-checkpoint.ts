"use client";

import { z } from "zod";
import type { CustodyRow } from "./contract";

const key = "satoyama.server-original-backup.v1";
const selection = z.object({
  scope: z.string(),
  location: z.string().max(80),
  targets: z.array(
    z.object({
      identity: z.string(),
      transfer: z.enum(["download_requested", "shared", "unknown"]).optional(),
      matchedAtLocation: z.string().max(80).optional(),
    }),
  ),
});
type Selection = z.infer<typeof selection>;

export function backupIdentity(row: CustodyRow) {
  return JSON.stringify([
    row.id,
    row.survey,
    row.observation,
    row.lineage,
    row.mime,
    row.size,
    row.sha256,
    row.availability,
  ]);
}

export function readBackupSelection(scope: string) {
  try {
    const saved = selection.parse(JSON.parse(sessionStorage.getItem(key) ?? "null"));
    if (saved.scope === scope) return saved;
  } catch {
    // Missing, malformed or unavailable browser storage.
  }
}

/** Selection and progress hints only. Never restore current byte proof from browser storage. */
export function storeBackupSelection(scope: string, value?: Omit<Selection, "scope">) {
  try {
    if (value?.targets.length) sessionStorage.setItem(key, JSON.stringify({ ...value, scope }));
    else if (readBackupSelection(scope)) sessionStorage.removeItem(key);
  } catch {
    // In-memory continuity still works when browser storage is unavailable.
  }
}
