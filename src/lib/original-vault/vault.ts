"use client";

import Dexie from "dexie";
import { validateDiscardTerminals } from "@/lib/local-drafts/discard-terminal";
import { assertBindingWritable, assertCustodyWritable } from "@/lib/custody/protection";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import {
  FieldQueueDb,
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  namespaceRange,
  sameNamespace,
  type ActiveNamespace,
} from "@/lib/queue/db";
import type { OriginalBlob, LocalOriginal, LocalOriginalId, OriginalReceipt } from "./types";
import { readCleanup } from "./cleanup-terminal";

export type OriginalVaultErrorCode =
  | "INVALID_INPUT"
  | "NAMESPACE_UNAVAILABLE"
  | "UPGRADE_BLOCKED"
  | "CAPACITY"
  | "SAVE_FAILED"
  | "READ_FAILED"
  | "VERIFY_FAILED"
  | "CONFLICT"
  | "INTEGRITY";

/** Fixed diagnostics only: never expose file names, bytes, URLs or underlying errors. */
export class OriginalVaultError extends Error {
  constructor(readonly code: OriginalVaultErrorCode) {
    super(`original_vault:${code}`);
    this.name = "OriginalVaultError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseLocalOriginalId(value: string): LocalOriginalId {
  if (!UUID.test(value)) throw new OriginalVaultError("INVALID_INPUT");
  return value as LocalOriginalId;
}

/** Generate once at receipt; reuse this ID and the immutable receipt on every retry. */
export function createLocalOriginalId(): LocalOriginalId {
  return parseLocalOriginalId(crypto.randomUUID());
}

/** Local storage guard only. Network callers also require runtime.isCurrent and fresh authorization. */
export function ensureCurrent(namespace: ActiveNamespace, token: ContextToken): void {
  if (
    !installationRuntime.isLocalCurrent(token) ||
    !installationRuntime.isLocalActiveBinding(namespace) ||
    !sameNamespace(namespace, token.namespace) ||
    namespace.binding_id !== token.namespace.binding_id ||
    namespace.binding_epoch !== token.namespace.binding_epoch ||
    namespace.auth_kind !== token.namespace.auth_kind
  ) {
    throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  }
}

export function ownsOriginal(record: LocalOriginal, namespace: ActiveNamespace): boolean {
  // v2 has no auth_kind: exact context ID + binding ID/epoch refer to one
  // immutable server snapshot (0013_installation_auth_context.sql). The caller
  // must also pass ensureCurrent against the server-verified runtime. Never
  // infer identity from participant/installation alone or backfill old rows.
  return (
    sameNamespace(record, namespace) &&
    record.binding_id === namespace.binding_id &&
    record.binding_epoch === namespace.binding_epoch &&
    (record.auth_kind === undefined || record.auth_kind === namespace.auth_kind)
  );
}

function capacityError(error: unknown): boolean {
  // Dexie may wrap a DOMException in inner. Do not retain or print its message.
  for (let depth = 0; depth < 3 && typeof error === "object" && error !== null; depth++) {
    if ("name" in error && error.name === "QuotaExceededError") return true;
    error = "inner" in error ? error.inner : null;
  }
  return false;
}

export async function withVault<T>(
  suppliedNamespace: ActiveNamespace,
  failure: "SAVE_FAILED" | "READ_FAILED" | "VERIFY_FAILED",
  operation: (db: FieldQueueDb, namespace: ActiveNamespace, token: ContextToken) => Promise<T>,
): Promise<T> {
  // Only canonical identity fields can enter new metadata snapshots.
  const namespace = Object.freeze({
    installation_id: suppliedNamespace.installation_id,
    auth_context_id: suppliedNamespace.auth_context_id,
    participant_id: suppliedNamespace.participant_id,
    binding_id: suppliedNamespace.binding_id,
    binding_epoch: suppliedNamespace.binding_epoch,
    auth_kind: suppliedNamespace.auth_kind,
  });
  if (
    ![
      namespace.installation_id,
      namespace.auth_context_id,
      namespace.participant_id,
      namespace.binding_id,
    ].every((id) => UUID.test(id)) ||
    !Number.isSafeInteger(namespace.binding_epoch) ||
    namespace.binding_epoch < 1 ||
    !["permanent", "anonymous"].includes(namespace.auth_kind)
  )
    throw new OriginalVaultError("INVALID_INPUT");

  try {
    const result = await installationRuntime.withLocalLock(namespace, async (token) => {
      ensureCurrent(namespace, token);
      // Own connection, same installation database. Cancelling a blocked open must
      // not close a Queue connection or force reload a form containing an unsaved File.
      const db = new FieldQueueDb(getQueueDb(namespace).name);
      let blocked = false;
      db.on("blocked", () => {
        blocked = true;
        db.close();
      });
      try {
        await db.open();
        ensureCurrent(namespace, token);
        await assertBindingWritable(db, namespace);
        if (failure === "SAVE_FAILED") await assertCustodyWritable(db, namespace);
        const value = await operation(db, namespace, token);
        ensureCurrent(namespace, token);
        return value;
      } catch (error) {
        if (blocked) throw new OriginalVaultError("UPGRADE_BLOCKED");
        throw error;
      } finally {
        db.close();
      }
    });
    if (result === undefined) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
    return result;
  } catch (error) {
    if (error instanceof OriginalVaultError) throw error;
    throw new OriginalVaultError(capacityError(error) ? "CAPACITY" : failure);
  }
}

function validateReceipt(receipt: OriginalReceipt, blob: Blob): void {
  parseLocalOriginalId(receipt.local_id);
  if (
    !(blob instanceof Blob) ||
    blob.size === 0 ||
    receipt.mime_type !== blob.type ||
    !["capture_input", "file_picker"].includes(receipt.received_via) ||
    !Number.isSafeInteger(receipt.received_at) ||
    receipt.received_at < 0 ||
    (receipt.file_last_modified !== null &&
      (!Number.isSafeInteger(receipt.file_last_modified) || receipt.file_last_modified < 0)) ||
    (receipt.original_filename !== null && typeof receipt.original_filename !== "string")
  )
    throw new OriginalVaultError("INVALID_INPUT");
}

function sameReceipt(record: LocalOriginal, receipt: OriginalReceipt, blob: Blob): boolean {
  return (
    record.received_via === receipt.received_via &&
    record.received_at === receipt.received_at &&
    record.mime_type === receipt.mime_type &&
    record.original_filename === receipt.original_filename &&
    record.file_last_modified === receipt.file_last_modified &&
    record.size_bytes === blob.size
  );
}

async function identicalBytes(a: Blob, b: Blob): Promise<boolean> {
  // Only duplicate submissions wait for comparison. First persistence never hashes
  // or reads the entire File before committing; foreign awaits stay outside IDB transactions.
  const [left, right] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const x = new Uint8Array(left),
    y = new Uint8Array(right);
  return x.length === y.length && x.every((byte, index) => byte === y[index]);
}

export async function saveLocalOriginal(
  namespace: ActiveNamespace,
  suppliedReceipt: OriginalReceipt,
  blob: Blob,
): Promise<{ original: LocalOriginal; created: boolean }> {
  // Select only receipt fields: a deserialized object must not override ownership
  // columns or inject unrelated payload into the persisted record via spread.
  const receipt: OriginalReceipt = Object.freeze({
    local_id: suppliedReceipt.local_id,
    received_via: suppliedReceipt.received_via,
    received_at: suppliedReceipt.received_at,
    mime_type: suppliedReceipt.mime_type,
    original_filename: suppliedReceipt.original_filename,
    file_last_modified: suppliedReceipt.file_last_modified,
  });
  validateReceipt(receipt, blob);
  return withVault(namespace, "SAVE_FAILED", async (db, owner, token) => {
    const id = namespacedRecordId(owner, receipt.local_id);
    // A purged stable ID is a tombstone, never a new receipt or implicit recovery.
    if (
      (await db.custody_journals.toArray()).some(
        (row) => row.phase === "purged" && row.original_ids.includes(id),
      )
    )
      throw new OriginalVaultError("CONFLICT");
    const result = await db.transaction("rw", db.local_originals, db.original_blobs, async () => {
      ensureCurrent(owner, token);
      const existing = await db.local_originals.get(id);
      const binary = await db.original_blobs.get(id);
      if (existing || binary) {
        if (
          !existing ||
          !binary ||
          !ownsOriginal(existing, owner) ||
          !sameNamespace(binary, owner)
        ) {
          throw new OriginalVaultError("INTEGRITY");
        }
        if (!sameReceipt(existing, receipt, blob)) throw new OriginalVaultError("CONFLICT");
        return { original: existing, existingBlob: binary.blob, created: false };
      }
      const original: LocalOriginal = {
        ...namespaceColumns(owner),
        ...receipt,
        id,
        binding_id: owner.binding_id,
        binding_epoch: owner.binding_epoch,
        auth_kind: owner.auth_kind,
        size_bytes: blob.size,
        storage_state: "saved",
        checksum_sha256: null,
        verification_state: "pending",
        verification_error: null,
        verified_at: null,
        verification_attempted_at: null,
      };
      await db.local_originals.add(original);
      await db.original_blobs.add({
        ...namespaceColumns(owner),
        id,
        local_id: receipt.local_id,
        blob,
      });
      return { original, existingBlob: null, created: true };
    });
    if (result.existingBlob && !(await identicalBytes(result.existingBlob, blob))) {
      throw new OriginalVaultError("CONFLICT");
    }
    return { original: result.original, created: result.created };
  });
}

export async function getLocalOriginal(
  namespace: ActiveNamespace,
  localId: LocalOriginalId,
  custody?: { cleanupOperation?: string },
): Promise<{ original: LocalOriginal; blob: Blob; thumbnail?: OriginalBlob["thumbnail"] } | null> {
  parseLocalOriginalId(localId);
  return withVault(namespace, "READ_FAILED", async (db, owner) => {
    const id = namespacedRecordId(owner, localId);
    return db.transaction("r", db.tables, async () => {
      await validateDiscardTerminals(db, owner);
      const original = await db.local_originals.get(id);
      const binary = await db.original_blobs.get(id);
      if (!original && !binary) {
        if (await db.original_cleanups.get(id)) throw new OriginalVaultError("INTEGRITY");
        return null;
      }
      if (original && ownsOriginal(original, owner)) {
        const terminal = await readCleanup(db, owner, original, binary);
        if (terminal?.phase === "purged") return null;
        if (
          custody &&
          terminal?.phase === "prepared" &&
          custody.cleanupOperation !== terminal.operation_id
        )
          throw new OriginalVaultError("CONFLICT");
      }
      if (
        !original ||
        !binary ||
        !ownsOriginal(original, owner) ||
        !sameNamespace(binary, owner) ||
        binary.blob.size !== original.size_bytes ||
        binary.blob.type !== original.mime_type
      ) {
        throw new OriginalVaultError("INTEGRITY");
      }
      return {
        original,
        blob: binary.blob,
        ...(binary.thumbnail && { thumbnail: binary.thumbnail }),
      };
    });
  });
}

/** Historical receipt for a verified intentional absence. Other missing
 * binaries retain the existing integrity error in getLocalOriginal. */
export async function getPurgedOriginal(namespace: ActiveNamespace, localId: LocalOriginalId) {
  return withVault(namespace, "READ_FAILED", (db, owner) =>
    db.transaction("r", db.tables, async () => {
      const id = namespacedRecordId(owner, localId);
      const receipt = await db.local_originals.get(id);
      if (!receipt || !ownsOriginal(receipt, owner)) return null;
      const terminal = await readCleanup(db, owner, receipt, await db.original_blobs.get(id));
      return terminal?.phase === "purged" ? receipt : null;
    }),
  );
}

/** Metadata only, always scoped to the current binding. Does not decode or hash photos. */
export async function listLocalOriginals(namespace: ActiveNamespace): Promise<LocalOriginal[]> {
  return withVault(namespace, "READ_FAILED", (db, owner) =>
    db.transaction("r", db.tables, async () => {
      await validateDiscardTerminals(db, owner);
      const rows = await db.local_originals
        .where("[installation_id+auth_context_id+participant_id+received_at]")
        .between(
          namespaceRange(owner, Dexie.minKey as unknown as IDBValidKey),
          namespaceRange(owner, Dexie.maxKey as unknown as IDBValidKey),
          true,
          true,
        )
        .toArray();
      if (rows.some((row) => !ownsOriginal(row, owner))) throw new OriginalVaultError("INTEGRITY");
      return rows;
    }),
  );
}

/** Explicit, restartable verification of the persisted binary. Never deletes/replaces it. */
export async function verifyLocalOriginal(
  namespace: ActiveNamespace,
  localId: LocalOriginalId,
): Promise<LocalOriginal | null> {
  parseLocalOriginalId(localId);
  return withVault(namespace, "VERIFY_FAILED", async (db, owner, token) => {
    const id = namespacedRecordId(owner, localId);
    const snapshot = await db.transaction("r", db.tables, async () => {
      await validateDiscardTerminals(db, owner);
      return {
        original: await db.local_originals.get(id),
        binary: await db.original_blobs.get(id),
      };
    });
    if (!snapshot.original && !snapshot.binary) return null;
    if (
      !snapshot.original ||
      !ownsOriginal(snapshot.original, owner) ||
      (snapshot.binary && !sameNamespace(snapshot.binary, owner))
    ) {
      throw new OriginalVaultError("INTEGRITY");
    }
    let checksum: string | null = null;
    let error: LocalOriginal["verification_error"] = null;
    let bytes: ArrayBuffer | null = null;
    try {
      if (
        !snapshot.binary ||
        snapshot.binary.blob.size !== snapshot.original.size_bytes ||
        snapshot.binary.blob.type !== snapshot.original.mime_type
      )
        throw new Error();
      bytes = await snapshot.binary.blob.arrayBuffer();
      if (bytes.byteLength !== snapshot.original.size_bytes) throw new Error();
    } catch {
      error = "BLOB_READ_FAILED";
    }
    if (bytes) {
      try {
        checksum = await sha256Hex(bytes);
      } catch {
        error = "HASH_FAILED";
      }
    }
    ensureCurrent(owner, token);
    return db.transaction("rw", db.local_originals, async () => {
      ensureCurrent(owner, token);
      const fresh = await db.local_originals.get(id);
      if (!fresh || !ownsOriginal(fresh, owner)) throw new OriginalVaultError("INTEGRITY");
      if (checksum && fresh.checksum_sha256 && checksum !== fresh.checksum_sha256) {
        error = "CHECKSUM_MISMATCH";
      }
      // A transient hash failure after a successful read cannot downgrade a
      // concurrent verified result. Missing/unreadable bytes must still flag failure.
      if (error === "HASH_FAILED" && fresh.verification_state === "verified") return fresh;
      const now = Date.now();
      const next: LocalOriginal = {
        ...fresh,
        checksum_sha256: fresh.checksum_sha256 ?? checksum,
        verification_state: error ? "failed" : "verified",
        verification_error: error,
        verified_at: error ? null : now,
        verification_attempted_at: now,
      };
      await db.local_originals.put(next);
      return next;
    });
  });
}
