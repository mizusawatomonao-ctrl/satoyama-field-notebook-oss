"use client";

import { z } from "zod";
import { canonical } from "./inventory";
import type { recoverCustodyOperations } from "./protocol";
import { sameBinding } from "@/lib/installation/runtime";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import { OriginalVaultError } from "@/lib/original-vault/vault";
import type { ActiveNamespace } from "@/lib/queue/db";

export type RecoveredExport = Awaited<ReturnType<typeof recoverCustodyOperations>>[number];
const envelope = z.object({
  schema: z.literal("satoyama-field-custody-recovery"),
  schema_version: z.literal(1),
  operation_id: z.uuid(),
  source_binding: z
    .object({
      installation_id: z.uuid(),
      auth_context_id: z.uuid(),
      participant_id: z.uuid(),
      binding_id: z.uuid(),
      binding_epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      auth_kind: z.enum(["permanent", "anonymous"]),
    })
    .strict(),
  files: z.array(z.unknown()),
});

function requireMatch(value: unknown): asserts value {
  if (!value) throw new OriginalVaultError("INTEGRITY");
}

/** Read-only comparison against an authenticated D journal, never an importer or
 * destination confirmation. Hashes one selected file at a time; retains no bytes.
 * A missing original journal cannot establish this manifest's identity.
 */
export async function verifyExternalCustodyFiles(
  owner: ActiveNamespace,
  operation: RecoveredExport,
  manifestFile: File | null,
  selectedFiles: readonly File[],
  assertCurrent: () => void,
) {
  assertCurrent();
  requireMatch(operation.kind === "export");
  requireMatch(["prepared", "isolated", "cancelled"].includes(operation.phase));
  const descriptor = operation.files.find((file) => file.file_id === "manifest");
  requireMatch(descriptor?.kind === "manifest" && manifestFile);
  requireMatch(manifestFile.size === descriptor.size_bytes);
  const bytes = await manifestFile.arrayBuffer();
  assertCurrent();
  requireMatch((await sha256Hex(bytes)) === descriptor.checksum_sha256);
  assertCurrent();
  let parsed: z.infer<typeof envelope>;
  try {
    parsed = envelope.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    throw new OriginalVaultError("INVALID_INPUT");
  }
  requireMatch(sameBinding(parsed.source_binding, owner));
  requireMatch(parsed.operation_id === operation.operation_id);
  const files = operation.files.filter((file) => file.kind !== "manifest");
  requireMatch(
    canonical(parsed.files) ===
      canonical(
        files.map(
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
  requireMatch(selectedFiles.length === files.length);
  requireMatch(new Set(selectedFiles.map((file) => file.name)).size === selectedFiles.length);
  for (const file of files) {
    const selected = selectedFiles.find((candidate) => candidate.name === file.filename);
    requireMatch(selected && selected.size === file.size_bytes);
    const data = await selected.arrayBuffer();
    assertCurrent();
    requireMatch((await sha256Hex(data)) === file.checksum_sha256);
    assertCurrent();
  }
  assertCurrent();
  return { matched_files: files.length + 1 };
}
