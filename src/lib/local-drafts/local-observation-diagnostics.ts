"use client";

import { z } from "zod";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import { ObservationSaveStore } from "@/lib/media/native-v2/observation-save-store";
import { batchSchema } from "@/lib/media/native-v2/observation-save";
import { OriginalVaultError, ownsOriginal, withVault } from "@/lib/original-vault/vault";
import { readCleanup } from "@/lib/original-vault/cleanup-terminal";
import { namespacedRecordId, sameNamespace, type ActiveNamespace } from "@/lib/queue/db";

export interface LocalObservationDiagnostic {
  source: "vlf" | "draft" | "r3_active" | "r3_held";
  localId: string;
  draftId: string | null;
  surveyId: string | null;
  name: string | null;
  observedAt: string | null;
  localState: string;
  bodyState: string;
  serverId: string | null;
  media: {
    localId: string;
    state: string;
    blobPresent: boolean | null;
    history: boolean;
    localCopyPurged?: true;
  }[];
  queue: { localId: string; state: string; disposition: string; blobPresent: boolean }[];
  custodyPending: boolean;
}
export interface LocalObservationDiagnostics {
  records: LocalObservationDiagnostic[];
  sessionStorage: "read" | "unavailable";
  issues: ("local_record" | "r3_record")[];
}
type ReadStorage = Pick<Storage, "length" | "key" | "getItem">;
const safeId = (value: unknown) => (z.uuid().safeParse(value).success ? String(value) : null);
const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 4000) : null);
const state = (value: unknown, allowed: string[]) =>
  typeof value === "string" && allowed.includes(value) ? value : "unknown";

/** Screen-only descriptors. No writes, hashing, bytes, resume URLs or raw journals.
 * sessionStorage is tab-specific; absence here says nothing about other tabs. */
export async function readLocalObservationDiagnostics(
  owner: ActiveNamespace,
  storage: ReadStorage | null,
): Promise<LocalObservationDiagnostics> {
  const token = installationRuntime.capture(owner);
  const assertCurrent = () => {
    if (!token || owner.auth_kind !== "permanent" || !installationRuntime.isCurrent(token))
      throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  };
  assertCurrent();
  const result: LocalObservationDiagnostics = { records: [], sessionStorage: "read", issues: [] };
  const issue = (value: LocalObservationDiagnostics["issues"][number]) => {
    if (!result.issues.includes(value)) result.issues.push(value);
  };
  if (!storage) result.sessionStorage = "unavailable";
  else {
    try {
      const surveys = new Set<string>();
      const prefixes = [
        `satoyama.observation-media.v1:${bindingKey(owner)}:`,
        `satoyama.observation-media.holds.v1:${bindingKey(owner)}:`,
      ];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        const prefix = prefixes.find((p) => key?.startsWith(p));
        if (!key || !prefix) continue;
        const survey = safeId(key.slice(prefix.length));
        if (survey) surveys.add(survey);
        else issue("r3_record");
      }
      // Existing scope/held-ID validation; write methods are deliberately inaccessible.
      const readOnly = {
        getItem: (key: string) => storage.getItem(key),
        setItem: () => {
          throw new Error("read_only");
        },
        removeItem: () => {
          throw new Error("read_only");
        },
      };
      for (const survey of surveys) {
        try {
          const store = new ObservationSaveStore(
            readOnly,
            bindingKey(owner),
            survey,
            assertCurrent,
          );
          const held = store.list();
          const active = store.journal().read();
          const batches = [
            ...(active ? [{ source: "r3_active" as const, raw: active }] : []),
            ...held.map((h) => ({ source: "r3_held" as const, raw: h.batch })),
          ];
          for (const { source, raw } of batches) {
            const batch = batchSchema.parse(JSON.parse(raw));
            result.records.push({
              source,
              localId: batch.localId,
              draftId: null,
              surveyId: survey,
              name: null,
              observedAt: null,
              localState: source === "r3_held" ? "held" : "active",
              bodyState: "unverified",
              serverId: batch.observationId,
              media: batch.entries.map((entry) => ({
                localId: entry.id,
                state: "unverified",
                blobPresent: null,
                history: entry.journal !== null || !!entry.receipt,
              })),
              queue: [],
              custodyPending: false,
            });
          }
        } catch {
          issue("r3_record");
        }
      }
    } catch {
      result.sessionStorage = "unavailable";
    }
  }
  await withVault(owner, "READ_FAILED", (db) =>
    db.transaction("r", db.tables, async () => {
      assertCurrent();
      // Read metadata and binary KEYS only. Never read TUS records or Blob values.
      const drafts = (await db.observation_drafts.toArray()).filter((r) => sameBinding(r, owner));
      const links = (await db.draft_original_links.toArray()).filter((r) => sameBinding(r, owner));
      const originalMetadata = (await db.local_originals.toArray()).filter((r) =>
        ownsOriginal(r, owner),
      );
      const sync = (await db.captured_sync.toArray()).filter((r) => sameBinding(r, owner));
      const commits = (await db.draft_commits.toArray()).filter((r) => sameBinding(r, owner));
      const journals = (await db.custody_journals.toArray()).filter((r) => {
        if (!sameBinding(r, owner)) return false;
        if (![r.draft_ids, r.original_ids, r.queue_ids].every(Array.isArray)) {
          issue("local_record");
          return false;
        }
        return true;
      });
      const queue = (await db.queue_items.toArray()).filter((r) => sameNamespace(r, owner));
      const originals = new Set(await db.original_blobs.toCollection().primaryKeys());
      const legacyBlobs = new Set(await db.media_blobs.toCollection().primaryKeys());
      for (const draft of drafts) {
        try {
          if (draft.id !== namespacedRecordId(owner, draft.draft_id) || !safeId(draft.draft_id))
            throw new Error();
          const selected = links.filter((l) => l.draft_key === draft.id);
          const sidecar = sync.find((s) => s.id === draft.id);
          if (draft.v2_capture && !safeId(draft.v2_capture.observation_local_id)) throw new Error();
          if (
            sidecar &&
            (sidecar.draft_id !== draft.draft_id ||
              sidecar.observation_local_id !== draft.v2_capture?.observation_local_id)
          )
            throw new Error();
          result.records.push({
            source: draft.v2_capture ? "vlf" : "draft",
            localId: safeId(draft.v2_capture?.observation_local_id) ?? draft.draft_id,
            draftId: draft.draft_id,
            surveyId: safeId(draft.survey_id),
            name: text(draft.form_values.current_vernacular_name),
            observedAt: text(draft.form_values.observed_at),
            localState: state(draft.state, ["editing", "committing", "queued", "local_saved"]),
            bodyState: sidecar
              ? state(sidecar.body_state, ["pending", "syncing", "uncertain", "refused", "synced"])
              : "unverified",
            serverId: safeId(sidecar?.observation_server_id),
            media: await Promise.all(
              selected.map(async (link) => {
                const original = originalMetadata.find((r) => r.id === link.original_key);
                if (
                  !safeId(link.local_original_id) ||
                  link.original_key !== namespacedRecordId(owner, link.local_original_id) ||
                  !original ||
                  original.local_id !== link.local_original_id
                )
                  throw new Error();
                const media = sidecar?.media.find(
                  (m) => m.link_operation_id === link.link_operation_id,
                );
                return {
                  localId: link.local_original_id,
                  state: media
                    ? state(media.state, [
                        "unsent",
                        "sending",
                        "uncertain",
                        "refused",
                        "finalized",
                        "deleted",
                      ])
                    : "unverified",
                  blobPresent: originals.has(link.original_key),
                  ...(!originals.has(link.original_key) &&
                  (await readCleanup(db, owner, original))?.phase === "purged"
                    ? { localCopyPurged: true as const }
                    : {}),
                  history:
                    !!media &&
                    (media.consented_at !== null ||
                      !!media.intent ||
                      !!media.reservation ||
                      !!media.receipt ||
                      !!media.resume_requests?.length),
                };
              }),
            ),
            queue: [],
            custodyPending: journals.some(
              (j) =>
                !["cancelled", "purged"].includes(j.phase) &&
                (j.draft_ids.includes(draft.id) ||
                  selected.some((l) => j.original_ids.includes(l.original_key))),
            ),
          });
        } catch {
          issue("local_record");
        }
      }
      for (const record of result.records) {
        // Legacy Queue has only three namespace fields. Show rows ONLY when a full-
        // binding C commit or this tab's full-binding R3 journal anchors the ID.
        const commit = commits.find((c) => c.draft_id === record.draftId);
        const ids = new Set(commit?.operation_keys ?? []);
        if (record.source.startsWith("r3_")) {
          ids.add(namespacedRecordId(owner, record.localId));
          for (const row of queue) if (row.parent_local_id === record.localId) ids.add(row.id);
        }
        record.queue = queue
          .filter((q) => ids.has(q.id) && q.id === namespacedRecordId(owner, q.local_id))
          .map((q) => ({
            localId: safeId(q.local_id) ?? "unknown",
            state: state(q.state, ["pending", "syncing", "failed", "synced"]),
            disposition: state(q.disposition, ["active", "draft_held", "exported", "quarantined"]),
            blobPresent: legacyBlobs.has(q.id),
          }));
        record.custodyPending ||= journals.some(
          (j) =>
            !["cancelled", "purged"].includes(j.phase) && j.queue_ids.some((id) => ids.has(id)),
        );
      }
      assertCurrent();
      return true;
    }),
  );
  assertCurrent();
  return result;
}
