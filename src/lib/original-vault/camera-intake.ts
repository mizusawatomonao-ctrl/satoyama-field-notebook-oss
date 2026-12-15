"use client";

import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { IMAGE_MIME_TYPES } from "@/lib/media/validate";
import type { ActiveNamespace } from "@/lib/queue/db";
import type { OriginalReceipt } from "./types";
import {
  createLocalOriginalId,
  ensureCurrent,
  OriginalVaultError,
  saveLocalOriginal,
} from "./vault";

export interface CameraFileHandle {
  readonly file: File;
  readonly receipt: OriginalReceipt;
}

const received = new WeakMap<CameraFileHandle, ContextToken>();

/** Internal only: no UI imports this foundation until the later acceptance gates. */
export function receiveCameraFile(namespace: ActiveNamespace, file: File): CameraFileHandle {
  if (
    !(file instanceof File) ||
    !(IMAGE_MIME_TYPES as readonly string[]).includes(file.type) ||
    !Number.isSafeInteger(file.size) ||
    file.size <= 0 ||
    !Number.isSafeInteger(file.lastModified) ||
    file.lastModified < 0
  )
    throw new OriginalVaultError("INVALID_INPUT");
  const token = installationRuntime.capture(namespace);
  if (!token) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  const handle = Object.freeze({
    file,
    receipt: Object.freeze({
      local_id: createLocalOriginalId(),
      received_via: "capture_input" as const,
      received_at: Date.now(),
      mime_type: file.type,
      original_filename: file.name,
      file_last_modified: file.lastModified,
    }),
  });
  received.set(handle, token);
  return handle;
}

/** Retain the same handle after failures. Success means receipt + Blob committed. */
export async function saveCameraFile(handle: CameraFileHandle) {
  const token = received.get(handle);
  if (!token) throw new OriginalVaultError("INVALID_INPUT");
  ensureCurrent(token.namespace, token);
  const result = await saveLocalOriginal(token.namespace, handle.receipt, handle.file);
  ensureCurrent(token.namespace, token);
  return result;
}
