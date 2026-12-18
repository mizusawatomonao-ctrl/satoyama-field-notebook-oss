"use client";

import Dexie from "dexie";
import { canonical } from "@/lib/custody/inventory";
import { sameBinding, type ContextToken } from "@/lib/installation/runtime";
import { validateDraftOriginalLink } from "@/lib/local-drafts/commit";
import { validateDiscardTerminals } from "@/lib/local-drafts/discard-terminal";
import { validateCapturedSync, withCapturedSync } from "@/lib/local-drafts/split-sync-store";
import { readDraftLinks, requireDraftOriginal } from "@/lib/local-drafts/store";
import { validateV2Capture } from "@/lib/local-drafts/v2-contract";
import { receiptSchema } from "@/lib/media/native-v2/contract";
import { previewIntent, previewReceipt } from "@/lib/media/owner-preview/contract";
import { extensionFor } from "@/lib/media/validate";
import {
  namespacedRecordId,
  namespaceRange,
  sameNamespace,
  type ActiveNamespace,
  type FieldQueueDb,
} from "@/lib/queue/db";
import { ensureCurrent, getLocalOriginal, ownsOriginal } from "./vault";
import {
  parseLocalCustodyOriginal,
  parseLocalCustodySource,
  type LocalCustodyOriginal,
  type LocalCustodySource,
} from "./custody-manifest";
import type { LocalOriginal, LocalOriginalId } from "./types";
import { readCleanup } from "./cleanup-terminal";

export type LocalCustodyRow = {
  id: LocalOriginalId;
  size: number;
  name: string | null;
  surveys: string[];
  availability: "present" | "missing" | "inconsistent" | "purged";
  cleanup?: { operation: string; phase: "prepared" | "purged" };
  state: "finalized" | "unsent" | "uncertain" | "hold";
  receipts: ("original" | "preview")[];
  original: LocalCustodyOriginal | null;
  captured?: true;
  exportSource?: LocalCustodySource;
};

export function readLocalCustodyInventory(
  owner: ActiveNamespace,
  token: ContextToken,
  signal?: AbortSignal,
  homeExports = false,
  boundDb?: FieldQueueDb,
) {
  return withCapturedSync(
    owner,
    token,
    "r",
    async (db) => {
      signal?.throwIfAborted();
      await validateDiscardTerminals(db, owner);
      const lower = namespaceRange(owner, Dexie.minKey as unknown as IDBValidKey);
      const upper = namespaceRange(owner, Dexie.maxKey as unknown as IDBValidKey);
      const receipts = await db.local_originals
        .where("[installation_id+auth_context_id+participant_id+received_at]")
        .between(lower, upper, true, true)
        .toArray();
      const byKey = new Map<string, { receipt: LocalOriginal; row: LocalCustodyRow }>();
      for (const receipt of receipts) {
        signal?.throwIfAborted();
        if (
          !ownsOriginal(receipt, owner) ||
          receipt.id !== namespacedRecordId(owner, receipt.local_id)
        )
          continue;
        const binary = await db.original_blobs.get(receipt.id);
        const terminal = await readCleanup(db, owner, receipt, binary).catch(() => null);
        const availability =
          terminal === null
            ? "inconsistent"
            : !binary
              ? terminal?.phase === "purged"
                ? "purged"
                : "missing"
              : sameNamespace(binary, owner) &&
                  binary.local_id === receipt.local_id &&
                  binary.blob instanceof Blob &&
                  binary.blob.size === receipt.size_bytes &&
                  binary.blob.type === receipt.mime_type
                ? "present"
                : "inconsistent";
        byKey.set(receipt.id, {
          receipt,
          row: {
            id: receipt.local_id,
            size:
              Number.isSafeInteger(receipt.size_bytes) && receipt.size_bytes > 0
                ? receipt.size_bytes
                : 0,
            name: receipt.original_filename,
            surveys: [],
            availability,
            ...(terminal && {
              cleanup: { operation: terminal.operation_id, phase: terminal.phase },
            }),
            state: "hold",
            receipts: [],
            original: null,
          },
        });
      }
      const drafts = await db.observation_drafts
        .where("[installation_id+auth_context_id+participant_id+created_at]")
        .between(lower, upper, true, true)
        .toArray();
      const missing = new Map<string, LocalCustodyRow>();
      const associations = new Map<string, LocalCustodyOriginal["associations"]>();
      const holds = new Map<string, LocalCustodyRow["state"]>();
      const exportable = new Set<string>();
      const priority = { finalized: 0, unsent: 1, uncertain: 2, hold: 3 };
      const hold = (key: string, state: LocalCustodyRow["state"]) => {
        const earlier = holds.get(key);
        if (!earlier || priority[state] > priority[earlier]) holds.set(key, state);
      };
      for (const draft of drafts) {
        signal?.throwIfAborted();
        if (!sameBinding(draft, owner) || draft.id !== namespacedRecordId(owner, draft.draft_id))
          continue;
        // Classify only scoped references. A broken link or sidecar blocks its own
        // export, while an unrelated damaged record can still be rescued.
        const links = await readDraftLinks(db, owner, draft.draft_id).catch(() => null);
        if (!links) continue;
        const active = links.filter((item) => item.detached_at === null);
        const commit = draft.v2_capture?.commit;
        try {
          for (const link of links) validateDraftOriginalLink(link, owner, draft);
          for (const link of active) {
            const row = byKey.get(link.original_key)?.row ??
              missing.get(link.original_key) ?? {
                id: link.local_original_id,
                size: 0,
                name: null,
                surveys: [],
                availability: "missing" as const,
                state: "hold" as const,
                receipts: [],
                original: null,
              };
            if (!byKey.has(link.original_key)) missing.set(link.original_key, row);
            if (homeExports && commit && draft.state === "local_saved") row.captured = true;
            if (draft.survey_id && !row.surveys.includes(draft.survey_id))
              row.surveys.push(draft.survey_id);
          }
          validateV2Capture(draft, links);
          if (!draft.survey_id || !commit || draft.state !== "local_saved") throw new Error();
          if (homeExports) {
            for (const link of active) exportable.add(link.original_key);
          }
          const sync = await db.captured_sync.get(draft.id);
          const originals = active.flatMap((link) => byKey.get(link.original_key)?.receipt ?? []);
          if (sync) validateCapturedSync(sync, owner, draft, links, originals);
          const history = links
            .map((link) => ({
              id: link.link_operation_id,
              sourceId: link.local_original_id,
              order: link.display_order,
              source: link.provenance,
              selectedAt: link.selected_at,
              detachedAt: link.detached_at,
              detachOperation: link.detach_operation_id,
            }))
            .sort((a, b) => a.id.localeCompare(b.id));
          for (const link of active) {
            const media = sync?.media.find(
              (item) => item.link_operation_id === link.link_operation_id,
            );
            const originalReceipt =
              media?.state === "finalized" && media.receipt
                ? receiptSchema.parse(media.receipt)
                : null;
            const preview =
              media?.state === "preview_finalized" && media.preview?.receipt
                ? previewReceipt.parse(media.preview.receipt)
                : null;
            const confirmed = sync?.body_confirmed_at;
            if (
              sync?.body_state !== "synced" ||
              !sync.observation_server_id ||
              confirmed == null ||
              confirmed <= 0 ||
              (!originalReceipt && !preview)
            ) {
              hold(
                link.original_key,
                sync?.body_state === "syncing" ||
                  sync?.body_state === "uncertain" ||
                  media?.state.endsWith("sending") ||
                  media?.state.endsWith("uncertain")
                  ? "uncertain"
                  : sync?.body_state === "refused" ||
                      media?.state === "refused" ||
                      media?.state === "deleted" ||
                      media?.original_check === "failed"
                    ? "hold"
                    : "unsent",
              );
              continue;
            }
            const receipt = originalReceipt
              ? { kind: "original" as const, value: originalReceipt }
              : {
                  kind: "preview" as const,
                  value: preview!,
                  source: previewIntent.parse(media?.preview?.intent),
                };
            const entry = {
              survey: draft.survey_id,
              observation: sync.observation_server_id,
              observationClientId: sync.observation_local_id,
              media: originalReceipt?.media_asset_id ?? preview!.mediaId,
              draft: draft.draft_id,
              linkId: link.link_operation_id,
              links: history,
              commit: {
                id: commit.operation_id,
                at: commit.committed_at,
                linkIds: commit.link_operation_ids,
                revision: draft.revision,
              },
              bodyConfirmedAt: confirmed,
              bodyAtCapture: commit.payload,
              receipt,
            };
            const existing = associations.get(link.original_key) ?? [];
            existing.push(entry);
            associations.set(link.original_key, existing);
          }
        } catch {
          for (const link of active)
            hold(namespacedRecordId(owner, link.local_original_id), "hold");
        }
      }
      for (const [key, { receipt, row }] of byKey) {
        signal?.throwIfAborted();
        const related = associations.get(key);
        row.receipts = [...new Set(related?.map((entry) => entry.receipt.kind))];
        row.state = holds.get(key) ?? (related?.length === 1 ? "finalized" : "hold");
        const source = {
          id: receipt.local_id,
          sourceId: receipt.local_id,
          originalFilename: receipt.original_filename,
          exportName: `original-${receipt.local_id}.${extensionFor(receipt.mime_type)}`,
          mime: receipt.mime_type,
          size: receipt.size_bytes,
          digest: { algorithm: "SHA-256", value: receipt.checksum_sha256 },
          intake: {
            via: receipt.received_via,
            receivedAt: receipt.received_at,
            fileLastModified: receipt.file_last_modified,
          },
        };
        if (
          homeExports &&
          exportable.has(key) &&
          row.availability === "present" &&
          receipt.verification_state === "verified"
        ) {
          try {
            await requireDraftOriginal(db, owner, receipt.local_id);
            row.exportSource = parseLocalCustodySource(source);
          } catch {
            row.availability = "inconsistent";
          }
        }
        if (row.state !== "finalized" || !related) continue;
        // Detaching releases the active key but preserves the link under original_key.
        const otherDraft = await db.draft_original_links
          .where("original_key")
          .equals(key)
          .filter((link) => sameBinding(link, owner) && link.draft_id !== related[0].draft)
          .first();
        if (otherDraft) {
          row.state = "hold";
          continue;
        }
        if (row.availability !== "present") continue;
        try {
          if (receipt.verification_state === "failed") throw new Error();
          await requireDraftOriginal(db, owner, receipt.local_id);
          row.original = parseLocalCustodyOriginal({
            ...source,
            associations: related?.sort((a, b) => a.linkId.localeCompare(b.linkId)),
          });
        } catch {
          row.state = "hold";
          row.availability = "inconsistent";
        }
      }
      return [...[...byKey.values()].map(({ row }) => row), ...missing.values()];
    },
    boundDb,
  );
}

export async function openCustodyBlob(
  owner: ActiveNamespace,
  token: ContextToken,
  id: LocalOriginalId,
  original: LocalCustodySource,
  cleanupOperation?: string,
) {
  ensureCurrent(owner, token);
  const current = await getLocalOriginal(owner, id, { cleanupOperation });
  if (
    !current ||
    current.original.local_id !== original.sourceId ||
    current.original.verification_state === "failed" ||
    current.original.checksum_sha256 !== original.digest.value ||
    current.original.size_bytes !== original.size ||
    current.original.mime_type !== original.mime ||
    current.original.original_filename !== original.originalFilename ||
    canonical(original.intake) !==
      canonical({
        via: current.original.received_via,
        receivedAt: current.original.received_at,
        fileLastModified: current.original.file_last_modified,
      })
  )
    throw new Error("local_custody_original_changed");
  ensureCurrent(owner, token);
  return current.blob;
}

export function preservationReminder(endedAt: string | null, now: number) {
  const end = endedAt ? Date.parse(endedAt) : NaN;
  if (!Number.isFinite(end) || now < end) return null;
  const elapsed = (now - end) / 86400000;
  return elapsed >= 7 ? "priority" : elapsed >= 3 ? "recommended" : "ended";
}
