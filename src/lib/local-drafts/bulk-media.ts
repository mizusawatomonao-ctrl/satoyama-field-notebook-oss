"use client";

import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  getLocalOriginal,
  getPurgedOriginal,
  OriginalVaultError,
} from "@/lib/original-vault/vault";
import { originalDigest } from "@/lib/media/native-v2/operation";
import { V2_VAULT_MAX_BYTES } from "@/lib/original-vault/v2-intake";
import {
  captureProof,
  getCapturedSync,
  getAllCapturedRecords,
  originalProof,
} from "./split-sync-store";
import { SplitSync } from "./split-sync";
import type { CapturedMediaSync, CapturedSync } from "./split-sync-types";

export interface BulkRecord {
  draftId: string;
  observationLocalId: string;
  capture: string;
  name: string;
  observedAt: string;
  bodyState: CapturedSync["body_state"];
  media: CapturedMediaSync[];
  purgedOriginalIds?: string[];
}
export interface BulkTarget {
  record: BulkRecord;
  media: CapturedMediaSync;
}
export function assertBulkCurrent(owner: ActiveNamespace, token: ContextToken, stopped = false) {
  if (
    stopped ||
    owner.auth_kind !== "permanent" ||
    !installationRuntime.isCurrent(token) ||
    !installationRuntime.isActiveBinding(owner)
  )
    throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
}
/** Metadata only. No consent, verification updates, new operation or network request. */
export async function listBulkRecords(
  owner: ActiveNamespace,
  token: ContextToken,
): Promise<BulkRecord[]> {
  assertBulkCurrent(owner, token);
  const snapshot = await getAllCapturedRecords(owner, token);
  const rows: BulkRecord[] = [];
  for (const value of snapshot) {
    const { draft } = value;
    assertBulkCurrent(owner, token);
    if (draft.state !== "local_saved" || !draft.v2_capture?.commit) continue;
    rows.push({
      draftId: draft.draft_id,
      observationLocalId: draft.v2_capture.observation_local_id,
      capture: captureProof(value.draft),
      name: draft.form_values.current_vernacular_name || "名前未入力の観察",
      observedAt: draft.form_values.observed_at || "",
      bodyState: value.sync?.body_state ?? "pending",
      ...(value.purgedOriginalIds.length && { purgedOriginalIds: value.purgedOriginalIds }),
      media: value.links
        .filter((l) => l.detached_at === null)
        .sort((a, b) => a.display_order - b.display_order)
        .map(
          (link) =>
            value.sync?.media.find((m) => m.link_operation_id === link.link_operation_id) ?? {
              link_operation_id: link.link_operation_id,
              local_original_id: link.local_original_id,
              display_order: link.display_order,
              original: originalProof(
                value.originals.find((o) => o.local_id === link.local_original_id)!,
              ),
              consented_at: null,
              state: "unsent",
              intent: null,
              reservation: null,
              receipt: null,
            },
        ),
    });
  }
  assertBulkCurrent(owner, token);
  return rows;
}
export function canBulkSend(record: BulkRecord, media: CapturedMediaSync) {
  return (
    record.bodyState === "synced" &&
    media.state !== "finalized" &&
    media.state !== "deleted" &&
    media.state !== "preview_finalized" &&
    media.original_check !== "failed"
  );
}
/** Fresh sends and existing unknown operations require separate explicit choices. */
export function canBulkSendUnsent(record: BulkRecord, media: CapturedMediaSync) {
  return (
    canBulkSend(record, media) &&
    ["unsent", "preview_unsent"].includes(media.state) &&
    media.consented_at === null
  );
}
async function currentTarget(owner: ActiveNamespace, token: ContextToken, target: BulkTarget) {
  assertBulkCurrent(owner, token);
  const value = await getCapturedSync(owner, token, target.record.draftId);
  const link = value.links.find(
    (l) => l.link_operation_id === target.media.link_operation_id && l.detached_at === null,
  );
  const original = value.originals.find((o) => o.local_id === target.media.local_original_id);
  if (
    captureProof(value.draft) !== target.record.capture ||
    value.draft.v2_capture?.observation_local_id !== target.record.observationLocalId ||
    !link ||
    link.local_original_id !== target.media.local_original_id ||
    link.display_order !== target.media.display_order ||
    !original ||
    JSON.stringify(originalProof(original)) !== JSON.stringify(target.media.original)
  )
    throw new OriginalVaultError("INTEGRITY");
  return value;
}
export async function readBulkOriginal(
  owner: ActiveNamespace,
  token: ContextToken,
  target: BulkTarget,
) {
  if (target.media.original.size_bytes < 1 || target.media.original.size_bytes > V2_VAULT_MAX_BYTES)
    throw new OriginalVaultError("INTEGRITY");
  await currentTarget(owner, token, target);
  const saved = await getLocalOriginal(owner, target.media.local_original_id, {});
  if (
    !saved ||
    saved.original.verification_state !== "verified" ||
    JSON.stringify(originalProof(saved.original)) !== JSON.stringify(target.media.original) ||
    (await originalDigest(saved.blob)) !== target.media.original.checksum_sha256
  )
    throw new OriginalVaultError("INTEGRITY");
  assertBulkCurrent(owner, token);
  return saved.blob;
}
/** One confirmed selection; single-original calls stop the entire batch at the first unknown result. */
export async function sendBulkMedia(
  owner: ActiveNamespace,
  token: ContextToken,
  targets: BulkTarget[],
  signal: AbortSignal,
  progress: (completed: number, deleted: number) => void,
  engine: Pick<SplitSync, "sendMedia" | "dispose"> = new SplitSync(owner),
  resumeExpired = false,
) {
  const abort = () => engine.dispose();
  signal.addEventListener("abort", abort);
  let completed = 0;
  let deleted = 0;
  try {
    for (const target of targets) {
      assertBulkCurrent(owner, token, signal.aborted);
      const fresh = await currentTarget(owner, token, target);
      const media = fresh.sync?.media.find(
        (m) => m.link_operation_id === target.media.link_operation_id,
      );
      if (fresh.sync?.body_state !== "synced" || !media || media.original_check === "failed")
        throw new OriginalVaultError("CONFLICT");
      let finalState = media.state;
      if (!["finalized", "preview_finalized", "deleted"].includes(media.state)) {
        await engine.sendMedia(target.record.draftId, [media.link_operation_id], resumeExpired);
        assertBulkCurrent(owner, token, signal.aborted);
        const result = await currentTarget(owner, token, target);
        finalState = result.sync!.media.find(
          (m) => m.link_operation_id === media.link_operation_id,
        )!.state;
        if (!["finalized", "preview_finalized", "deleted"].includes(finalState)) return false;
      }
      assertBulkCurrent(owner, token, signal.aborted);
      if (finalState === "deleted") deleted++;
      progress(++completed, deleted);
    }
    return true;
  } finally {
    signal.removeEventListener("abort", abort);
    engine.dispose();
  }
}

const extensions: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "video/mp4": "mp4",
  "video/webm": "webm",
};
export interface ExportManifest {
  omitted?: { local_original_id: string; reason: "external_custody" }[];
  version: 1;
  batch_id: string;
  created_at: string;
  external_preservation: "not_confirmed";
  entries: {
    observation_local_id: string;
    draft_id: string;
    link_operation_id: string;
    local_original_id: string;
    display_order: number;
    filename: string;
    receipt: CapturedMediaSync["original"];
    state: "not_confirmed" | "write_closed";
  }[];
}
/** The external manifest is a progress record, never an OS backup or D custody receipt. */
export async function exportBulkOriginals(
  owner: ActiveNamespace,
  token: ContextToken,
  targets: BulkTarget[],
  signal: AbortSignal,
  write: (name: string, blob: Blob, check: () => void) => Promise<void>,
  progress: (completed: number) => void,
): Promise<ExportManifest> {
  const check = () => assertBulkCurrent(owner, token, signal.aborted);
  check();
  const present = [];
  const omitted = [];
  for (const target of targets) {
    check();
    if (await getPurgedOriginal(owner, target.media.local_original_id)) {
      await currentTarget(owner, token, target);
      omitted.push({
        local_original_id: target.media.local_original_id,
        reason: "external_custody" as const,
      });
    } else {
      present.push(target);
    }
  }
  const manifest: ExportManifest = {
    version: 1,
    batch_id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    external_preservation: "not_confirmed",
    ...(omitted.length && { omitted }),
    entries: present.map(({ record, media }) => ({
      observation_local_id: record.observationLocalId,
      draft_id: record.draftId,
      link_operation_id: media.link_operation_id,
      local_original_id: media.local_original_id,
      display_order: media.display_order,
      filename: `${record.observationLocalId}_${media.display_order + 1}_${media.local_original_id}.${extensions[media.original.mime_type] ?? "bin"}`,
      receipt: media.original,
      state: "not_confirmed",
    })),
  };
  if (new Set(manifest.entries.map((e) => e.filename)).size !== present.length)
    throw new OriginalVaultError("INTEGRITY");
  const checkpoint = () =>
    write(
      "manifest.json",
      new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" }),
      check,
    );
  await checkpoint();
  for (const [i, target] of present.entries()) {
    check();
    // Only this original's full hash buffer is allocated, then handed off as a Blob.
    const blob = await readBulkOriginal(owner, token, target);
    check();
    await write(manifest.entries[i].filename, blob, check);
    check();
    manifest.entries[i].state = "write_closed";
    await checkpoint();
    check();
    progress(i + 1);
  }
  return manifest;
}
