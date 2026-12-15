"use client";

import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { ALLOWED_MIME_TYPES } from "@/lib/media/validate";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { OriginalReceipt, OriginalReceiptRoute } from "./types";
import {
  createLocalOriginalId,
  ensureCurrent,
  OriginalVaultError,
  saveLocalOriginal,
  verifyLocalOriginal,
} from "./vault";

/** Bounded sequential intake, independent of R3's server upload ceiling.
 * Synthetic browser coverage is not an Android memory/durability guarantee. */
export const V2_VAULT_MAX_BYTES = 32 * 1024 * 1024;
export type V2IntakeReason =
  | "unsupported_mime"
  | "unknown_mime"
  | "too_large"
  | "empty"
  | "invalid_attributes"
  | "identity"
  | "uncertain";

export class V2IntakeError extends OriginalVaultError {
  constructor(readonly reason: V2IntakeReason) {
    super(reason === "identity" ? "NAMESPACE_UNAVAILABLE" : "INVALID_INPUT");
  }
}

export function intakeReason(error: unknown): V2IntakeReason {
  return error instanceof V2IntakeError
    ? error.reason
    : error instanceof OriginalVaultError && error.code === "NAMESPACE_UNAVAILABLE"
      ? "identity"
      : "uncertain";
}

export function intakeReasonMessage(reason: V2IntakeReason): string {
  return {
    unsupported_mime: "このファイルの形式は現在対応していません。",
    unknown_mime: "ファイルの形式を確認できません（MIMEが空または不明）。",
    too_large: "1件32MiBの上限を超えています。",
    empty: "受け取ったファイルは0バイトで、原本データを確認できません。",
    invalid_attributes: "ファイルの属性が不正で、安全に受け取れません。",
    identity: "本人情報が確認できないため受け取れません。本人確認後に選び直してください。",
    uncertain: "受入れ結果を確認できません。保存済みとは扱っていません。",
  }[reason];
}
export interface V2OriginalHandle {
  readonly file: File;
  readonly receipt: OriginalReceipt;
}
const handles = new WeakMap<V2OriginalHandle, ContextToken>();

export function receiveV2Original(
  owner: ActiveNamespace,
  file: File,
  route: OriginalReceiptRoute,
): V2OriginalHandle {
  const token = installationRuntime.captureLocal(owner);
  if (!token || owner.auth_kind !== "permanent") throw new V2IntakeError("identity");
  if (
    !(file instanceof File) ||
    typeof file.name !== "string" ||
    typeof file.type !== "string" ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    !Number.isSafeInteger(file.lastModified) ||
    file.lastModified < 0 ||
    !["capture_input", "file_picker"].includes(route)
  )
    throw new V2IntakeError("invalid_attributes");
  if (!file.type.trim() || file.type === "application/octet-stream")
    throw new V2IntakeError("unknown_mime");
  if (!ALLOWED_MIME_TYPES.includes(file.type)) throw new V2IntakeError("unsupported_mime");
  if (file.size === 0) throw new V2IntakeError("empty");
  if (file.size > V2_VAULT_MAX_BYTES) throw new V2IntakeError("too_large");
  const handle = Object.freeze({
    file,
    receipt: Object.freeze({
      local_id: createLocalOriginalId(),
      received_via: route,
      received_at: Date.now(),
      mime_type: file.type,
      original_filename: file.name,
      file_last_modified: file.lastModified,
    }),
  });
  handles.set(handle, token);
  return handle;
}

export async function saveV2Original(handle: V2OriginalHandle) {
  const token = handles.get(handle);
  if (!token) throw new OriginalVaultError("INVALID_INPUT");
  ensureCurrent(token.namespace, token);
  // First attempt commits immutable receipt + File Blob before any full read,
  // hash, metadata extraction, decoding or server request.
  await saveLocalOriginal(token.namespace, handle.receipt, handle.file);
  ensureCurrent(token.namespace, token);
  const verified = await verifyLocalOriginal(token.namespace, handle.receipt.local_id);
  ensureCurrent(token.namespace, token);
  if (verified?.verification_state !== "verified") throw new OriginalVaultError("VERIFY_FAILED");
  return verified;
}
