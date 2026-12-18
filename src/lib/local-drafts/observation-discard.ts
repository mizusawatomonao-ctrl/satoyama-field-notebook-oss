"use client";

import { z } from "zod";
import Dexie from "dexie";
import type { LocalOriginal, OriginalBlob } from "@/lib/original-vault/types";
import { readCleanup } from "@/lib/original-vault/cleanup-terminal";
import {
  bindingKey,
  installationRuntime,
  sameBinding,
  type ContextToken,
} from "@/lib/installation/runtime";
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { ensureCurrent, OriginalVaultError, withVault } from "@/lib/original-vault/vault";
import { originalDigest } from "@/lib/media/native-v2/operation";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import {
  namespacedRecordId,
  sameNamespace,
  type ActiveNamespace,
  type FieldQueueDb,
} from "@/lib/queue/db";
import { assertBindingWritable } from "@/lib/custody/protection";
import { readDiscardCandidate } from "./commit";
import { validateCapturedSync } from "./split-sync-store";
import { readLocalObservationDiagnostics } from "./local-observation-diagnostics";
import {
  discardOwnerAllowed,
  readDiscardScope,
  writeDiscardScope,
  scopeIncludes,
  type DiscardScope,
  type DiscardTarget,
} from "./discard-scope";
export { discardTargetHash, discardOwnerHash } from "./discard-scope";
import {
  permitDiscardDeletes,
  validateDiscard,
  validateDiscardTerminals,
  type ObservationDiscard,
} from "./discard-terminal";

const refuse = (): never => {
  throw new OriginalVaultError("CONFLICT");
};
const digest = (value: unknown) =>
  sha256Hex(new TextEncoder().encode(JSON.stringify(value)).buffer);

/** Owner/device admission and explicit local test scope are separate checks. */
export async function discardTargetAllowed(
  owner: ActiveNamespace,
  draftId: string,
  observationId: string,
) {
  if (
    !z.uuid().safeParse(draftId).success ||
    !z.uuid().safeParse(observationId).success ||
    !(await discardOwnerAllowed(owner))
  )
    return false;
  return withVault(owner, "READ_FAILED", async (db) => {
    const draft = await db.observation_drafts.get(namespacedRecordId(owner, draftId));
    if (
      draft &&
      (!sameBinding(draft, owner) || draft.v2_capture?.observation_local_id !== observationId)
    )
      return false;
    return scopeIncludes(readDiscardScope(owner), { draftId, observationId }, draft);
  });
}

export interface DiscardDependencies {
  verify(signal: AbortSignal): Promise<ActiveNamespace | null>;
  lock<T>(name: string, action: () => Promise<T>): Promise<T>;
}
const browserDependencies: DiscardDependencies = {
  verify: resolveActiveNamespace,
  lock: async <T>(name: string, action: () => Promise<T>) =>
    (await navigator.locks.request(name, { mode: "exclusive", ifAvailable: true }, (lock) =>
      lock ? action() : Promise.reject(new OriginalVaultError("CONFLICT")),
    )) as T,
};
export interface DiscardPreview {
  draftId: string;
  observationId: string;
  operationId: string;
  fingerprint: string;
  name: string;
  observedAt: string;
  notes: string;
  state: "editing" | "local_saved";
  bodyState: "unverified" | "pending" | "synced";
  serverState: "unverified";
  media: { id: string; mime: string; size: number; blob: Blob }[];
}
export interface DiscardConsent {
  closedOldScreensAndUpdated: true;
  reviewedTargetAndLoss: true;
  irreversibleDelete: true;
}
export interface DiscardBatchRow extends DiscardTarget {
  status: "ready" | "stopped" | "deleted" | "unknown";
  preview?: DiscardPreview;
}

/** Current-tab R3 evidence is a refusal, never proof about other tabs. */
async function checkR3(owner: ActiveNamespace, storage: Storage, ids: string[]) {
  const diagnostic = await readLocalObservationDiagnostics(owner, storage);
  if (
    diagnostic.sessionStorage !== "read" ||
    diagnostic.issues.includes("r3_record") ||
    diagnostic.records.some(
      (r) =>
        r.source.startsWith("r3_") &&
        (ids.includes(r.localId) || r.media.some((m) => ids.includes(m.localId))),
    )
  )
    refuse();
}
function current(owner: ActiveNamespace, token: ContextToken) {
  ensureCurrent(owner, token);
  if (!installationRuntime.isCurrent(token) || owner.auth_kind !== "permanent") refuse();
}

async function snapshot(db: FieldQueueDb, owner: ActiveNamespace, draftId: string) {
  const recovered = await readDiscardCandidate(db, owner, draftId);
  if (!recovered?.draft.v2_capture || recovered.commit) return refuse();
  const { draft, links } = recovered;
  if (draft.v2_capture?.media_custody === "owner_preview" && links.length > 0) return refuse();
  const observationId = draft.v2_capture!.observation_local_id;
  const ids = new Set([draftId, observationId, ...links.map((l) => l.local_original_id)]);
  // Include detached history; any past reference by another Observation protects bytes.
  const otherLinks = await db.draft_original_links.toArray();
  if (
    otherLinks.some(
      (l) => links.some((x) => x.original_key === l.original_key) && l.draft_key !== draft.id,
    )
  )
    refuse();
  const originals: LocalOriginal[] = [];
  const binaries: OriginalBlob[] = [];
  for (const key of new Set(links.map((l) => l.original_key))) {
    const original = await db.local_originals.get(key);
    const binary = await db.original_blobs.get(key);
    // Whole-observation discard cannot consume a receipt reserved or retained by L3.
    if (original && (await readCleanup(db, owner, original, binary))) return refuse();
    if (
      !original ||
      !binary ||
      original.verification_state !== "verified" ||
      original.verification_error !== null ||
      !original.checksum_sha256 ||
      binary.blob.size !== original.size_bytes ||
      binary.blob.type !== original.mime_type
    )
      return refuse();
    originals.push(original);
    binaries.push(binary);
  }
  for (const c of await db.draft_commits.toArray()) {
    if (
      (sameNamespace(c, owner) &&
        (c.draft_id === draftId || c.observation_client_sync_id === observationId)) ||
      c.media.some(
        (m) =>
          (sameNamespace(c, owner) && ids.has(m.local_original_id)) ||
          originals.some((o) => o.id === m.original_key),
      )
    )
      refuse();
  }
  const sync = await db.captured_sync.get(draft.id);
  if (draft.state === "editing") {
    if (draft.v2_capture!.commit !== null || sync) refuse();
  } else if (draft.state === "local_saved") {
    if (sync) validateCapturedSync(sync, owner, draft, links, originals);
    if (
      sync &&
      (!(
        sync.body_state === "synced" ||
        (sync.body_state === "pending" &&
          sync.body_attempted_at === null &&
          sync.observation_server_id === null &&
          sync.body_confirmed_at === null)
      ) ||
        sync.media.some(
          (m) =>
            m.original_check === "failed" ||
            !(
              (m.state === "unsent" &&
                m.consented_at === null &&
                !m.intent &&
                !m.reservation &&
                !m.receipt &&
                !m.resume_requests?.length) ||
              (sync.body_state === "synced" && m.state === "finalized" && !!m.receipt)
            ),
        ))
    )
      refuse();
  } else return refuse();
  // Cross-table associations are inspected internally, with one fixed refusal.
  for (const s of await db.captured_sync.toArray()) {
    if (
      s.id !== draft.id &&
      sameNamespace(s, owner) &&
      (s.observation_local_id === observationId ||
        s.media.some((m) => ids.has(m.local_original_id)))
    )
      refuse();
  }
  for (const q of await db.queue_items.toArray()) {
    if (!sameNamespace(q, owner)) continue;
    if (
      ids.has(q.local_id) ||
      (q.parent_local_id && ids.has(q.parent_local_id)) ||
      ("source_local_id" in q.payload &&
        q.payload.source_local_id &&
        ids.has(q.payload.source_local_id))
    )
      refuse();
  }
  for (const t of await db.tus_resume.toArray())
    if (sameNamespace(t, owner) && ids.has(t.local_id)) refuse();
  for (const b of await db.media_blobs.toArray())
    if (sameNamespace(b, owner) && ids.has(b.local_id)) refuse();
  const keys = [
    draft.id,
    namespacedRecordId(owner, observationId),
    ...links.map((l) => l.id),
    ...originals.map((o) => o.id),
  ];
  for (const j of await db.custody_journals.toArray()) {
    if (["cancelled", "purged"].includes(j.phase)) continue;
    if ([...j.draft_ids, ...j.original_ids, ...j.queue_ids].some((id) => keys.includes(id)))
      refuse();
  }
  const photos = await db.local_photo_state.bulkGet(originals.map((o) => o.id));
  for (const [i, photo] of photos.entries()) {
    if (
      photo &&
      (photo.preview_attachment ||
        !sameBinding(photo, owner) ||
        photo.id !== originals[i].id ||
        photo.local_original_id !== originals[i].local_id ||
        !["unreviewed", "photo_only"].includes(photo.intent) ||
        !Number.isSafeInteger(photo.revision) ||
        photo.revision < 0 ||
        !Number.isSafeInteger(photo.updated_at))
    )
      refuse();
  }
  // An active handoff blocks this record; an unchecked save destination alone
  // is not a preservation obligation under the test-copy cleanup contract.
  if (photos.some((p) => p?.export_attempts?.some((a) => a.handoff === "pending"))) refuse();
  return { draft, links, originals, binaries, sync, keys, photos, ids: [...ids] };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
const fingerprint = (s: Snapshot) => digest([s.draft, s.links, s.originals, s.sync, s.photos]);
async function verifyBytes(s: Snapshot) {
  for (const [i, b] of s.binaries.entries()) {
    if ((await originalDigest(b.blob)) !== s.originals[i].checksum_sha256) refuse();
  }
}

export class ObservationDiscardController {
  constructor(
    readonly owner: ActiveNamespace,
    private storage: Storage,
    private deps = browserDependencies,
  ) {}

  /** Persist the owner's test designation once, bound to this exact Account,
   * installation and binding. IDs are selected on-screen, never inferred by time/name. */
  async designate(scope: DiscardScope) {
    const token = this.token();
    if (!(await discardOwnerAllowed(this.owner))) refuse();
    const verified = await this.deps.verify(new AbortController().signal);
    current(this.owner, token);
    if (!verified || !sameBinding(verified, this.owner)) refuse();
    writeDiscardScope(this.owner, scope);
  }

  async candidates() {
    const token = this.token();
    if (!(await discardOwnerAllowed(this.owner))) return [];
    return this.access(token, async (db, transaction) =>
      transaction("r", async () => {
        const scope = readDiscardScope(this.owner);
        return (await db.observation_drafts.toArray())
          .filter(
            (d) =>
              sameBinding(d, this.owner) &&
              d.id === namespacedRecordId(this.owner, d.draft_id) &&
              d.v2_capture &&
              ["editing", "local_saved"].includes(d.state),
          )
          .map((d) => ({
            draftId: d.draft_id,
            observationId: d.v2_capture!.observation_local_id,
            name: d.form_values.current_vernacular_name || "名称不明",
            observedAt: d.form_values.observed_at || "",
            surveyId: d.survey_id,
            sessionId: d.session_id,
            designated: scopeIncludes(
              scope,
              { draftId: d.draft_id, observationId: d.v2_capture!.observation_local_id },
              d,
            ),
          }));
      }),
    );
  }

  async previewBatch(targets: DiscardTarget[]) {
    const rows: DiscardBatchRow[] = [];
    for (const target of targets) {
      if (rows.some((r) => r.draftId === target.draftId)) continue;
      try {
        const preview = await this.preview(target.draftId);
        if (preview.observationId !== target.observationId) refuse();
        rows.push({ ...target, status: "ready", preview });
      } catch {
        rows.push({ ...target, status: "stopped" });
      }
    }
    return rows;
  }

  /** One explicit confirmation, separate atomic commits; never retry an unknown mutation. */
  async discardBatch(rows: DiscardBatchRow[], consent: DiscardConsent) {
    const results: DiscardBatchRow[] = [];
    for (const row of rows) {
      if (row.status !== "ready" || !row.preview) {
        results.push(row);
        continue;
      }
      if (row.draftId !== row.preview.draftId || row.observationId !== row.preview.observationId) {
        results.push({ ...row, status: "stopped" });
        continue;
      }
      try {
        await this.discard(row.preview, consent);
        results.push({ ...row, status: "deleted" });
      } catch {
        // A lost response may follow COMMIT. Only the exact operation is read.
        try {
          const phase = await this.reconcile(row.draftId, row.preview.operationId);
          results.push({ ...row, status: phase === "committed" ? "deleted" : "stopped" });
        } catch {
          results.push({ ...row, status: "unknown" });
        }
      }
    }
    return results;
  }

  private async authorize(token: ContextToken, draftId: string, observationId: string) {
    current(this.owner, token);
    if (!(await discardTargetAllowed(this.owner, draftId, observationId))) refuse();
    const verified = await this.deps.verify(new AbortController().signal);
    current(this.owner, token);
    if (!verified || !sameBinding(verified, this.owner)) refuse();
  }
  private async access<T>(
    token: ContextToken,
    work: (
      db: FieldQueueDb,
      transaction: <R>(mode: "r" | "rw", action: () => Promise<R>) => Promise<R>,
    ) => Promise<T>,
  ) {
    // Binding/switch protection is global; preservation references are checked
    // for the target in every snapshot. An unrelated D export must stay intact
    // without blocking all selected test records.
    return withVault(this.owner, "READ_FAILED", (db) =>
      work(db, (mode, action) =>
        db.transaction(mode, db.tables, async (tx) => {
          current(this.owner, token);
          const stop = installationRuntime.registerAbort(token, () => tx.abort());
          try {
            if (mode === "rw") await assertBindingWritable(db, this.owner);
            const result = await action();
            current(this.owner, token);
            return result;
          } finally {
            stop();
          }
        }),
      ),
    );
  }
  private token() {
    const t = installationRuntime.capture(this.owner);
    if (!t) return refuse();
    return t;
  }

  /** Restart recovery exposes only explicitly allowlisted operations in this
   * complete binding. It cannot turn a pending operation into a success. */
  async operations() {
    if (
      process.env.NEXT_PUBLIC_OWNER_OBSERVATION_DISCARD_ENABLED !== "true" ||
      typeof navigator === "undefined" ||
      !/iPhone/.test(navigator.userAgent)
    )
      return [];
    const token = this.token();
    return this.access(token, async (db, transaction) => {
      const own = (await db.observation_discards.toArray()).filter((r) =>
        sameBinding(r, this.owner),
      );
      const result = [];
      for (const row of own) {
        if (!(await discardTargetAllowed(this.owner, row.draft_id, row.observation_local_id)))
          continue;
        validateDiscard(row);
        await this.authorize(token, row.draft_id, row.observation_local_id);
        await transaction("r", () => validateDiscardTerminals(db, this.owner));
        result.push({ draftId: row.draft_id, operationId: row.operation_id, phase: row.phase });
      }
      current(this.owner, token);
      return result;
    });
  }

  async preview(draftId: string): Promise<DiscardPreview> {
    const token = this.token();
    return this.access(token, async (db, transaction) => {
      const s = await transaction("r", () => snapshot(db, this.owner, draftId));
      await this.authorize(token, draftId, s.draft.v2_capture!.observation_local_id);
      await checkR3(this.owner, this.storage, s.ids);
      await verifyBytes(s);
      const previous = await db.observation_discards.get(s.draft.id);
      if (previous) validateDiscard(previous);
      const fp = await fingerprint(s);
      if (previous && (previous.phase !== "prepared" || previous.snapshot_sha256 !== fp)) refuse();
      current(this.owner, token);
      return {
        draftId,
        observationId: s.draft.v2_capture!.observation_local_id,
        operationId: previous?.operation_id ?? crypto.randomUUID(),
        fingerprint: fp,
        name: s.draft.form_values.current_vernacular_name || "名称不明",
        observedAt: s.draft.form_values.observed_at || "",
        notes: s.draft.form_values.notes || "",
        state: s.draft.state as "editing" | "local_saved",
        bodyState: s.sync?.body_state === "synced" ? "synced" : s.sync ? "pending" : "unverified",
        serverState: "unverified",
        media: s.binaries.map((b, i) => ({
          id: b.local_id,
          mime: s.originals[i].mime_type,
          size: b.blob.size,
          blob: b.blob,
        })),
      };
    });
  }

  /** Read-only resolution after lost response. Never retries a destructive request. */
  async reconcile(draftId: string, operationId: string) {
    const token = this.token();
    return this.access(token, async (db, transaction) => {
      const row = await db.observation_discards.get(namespacedRecordId(this.owner, draftId));
      if (!row) return "not_prepared" as const;
      validateDiscard(row);
      await this.authorize(token, draftId, row.observation_local_id);
      if (!sameBinding(row, this.owner) || row.operation_id !== operationId) refuse();
      await transaction("r", () => validateDiscardTerminals(db, this.owner));
      return row.phase;
    });
  }

  async discard(preview: DiscardPreview, consent: DiscardConsent) {
    if (
      consent.closedOldScreensAndUpdated !== true ||
      consent.reviewedTargetAndLoss !== true ||
      consent.irreversibleDelete !== true ||
      !z.uuid().safeParse(preview.operationId).success
    )
      refuse();
    const token = this.token();
    await this.authorize(token, preview.draftId, preview.observationId);
    // Remember this exact identity for read-only reconciliation after its draft
    // disappears, including records admitted by a whole Survey/Session rule.
    const scope = readDiscardScope(this.owner);
    if (
      !scope.records.some(
        (r) => r.draftId === preview.draftId && r.observationId === preview.observationId,
      )
    ) {
      writeDiscardScope(this.owner, {
        ...scope,
        records: [
          ...scope.records,
          { draftId: preview.draftId, observationId: preview.observationId },
        ],
      });
    }
    // Same order as SplitSync: per-draft lock, then installation shared lock.
    return this.deps.lock(`satoyama-vlf-sync:${bindingKey(this.owner)}:${preview.draftId}`, () =>
      this.access(token, async (db, transaction) => {
        const already = await db.observation_discards.get(
          namespacedRecordId(this.owner, preview.draftId),
        );
        if (already) {
          validateDiscard(already);
          if (
            !sameBinding(already, this.owner) ||
            already.operation_id !== preview.operationId ||
            already.snapshot_sha256 !== preview.fingerprint
          )
            refuse();
          if (already.phase === "committed") {
            await transaction("r", () => validateDiscardTerminals(db, this.owner));
            return "committed" as const;
          }
        }
        await checkR3(this.owner, this.storage, [
          preview.draftId,
          preview.observationId,
          ...preview.media.map((m) => m.id),
        ]);
        const s = await transaction("r", () => snapshot(db, this.owner, preview.draftId));
        if (
          (await fingerprint(s)) !== preview.fingerprint ||
          s.draft.v2_capture!.observation_local_id !== preview.observationId
        )
          refuse();
        const record: ObservationDiscard = already ?? {
          ...this.owner,
          id: s.draft.id,
          version: 1,
          operation_id: preview.operationId,
          draft_id: preview.draftId,
          observation_local_id: preview.observationId,
          phase: "prepared",
          snapshot_sha256: preview.fingerprint,
          blocked_keys: s.keys,
          links: s.links.map((l) => ({
            id: l.id,
            original_key: l.original_key,
            selected_at: l.selected_at,
            detached_at: l.detached_at,
          })),
          originals: s.originals.map((o) => ({
            id: o.id,
            sha256: o.checksum_sha256!,
            size: o.size_bytes,
            mime: o.mime_type,
            received_at: o.received_at,
            received_via: o.received_via,
          })),
          capture_operation_id: s.draft.v2_capture!.commit?.operation_id ?? null,
          capture_committed_at: s.draft.v2_capture!.commit?.committed_at ?? null,
          intent: "owner-explicit-irreversible-discard-v01",
          prepared_at: Date.now(),
          committed_at: null,
        };
        validateDiscard(record);
        // Prepare the persistent fence before hashing. Recheck the exact snapshot
        // in this transaction; current writers cannot change these IDs afterward.
        await transaction("rw", async () => {
          const fresh = await snapshot(db, this.owner, preview.draftId);
          if (
            !scopeIncludes(
              readDiscardScope(this.owner),
              { draftId: preview.draftId, observationId: preview.observationId },
              fresh.draft,
            )
          )
            refuse();
          if (
            JSON.stringify([
              fresh.draft,
              fresh.links,
              fresh.originals,
              fresh.sync,
              fresh.photos,
            ]) !== JSON.stringify([s.draft, s.links, s.originals, s.sync, s.photos])
          )
            refuse();
          const existing = await db.observation_discards.get(record.id);
          if (existing && JSON.stringify(existing) !== JSON.stringify(record)) refuse();
          if (!existing) await db.observation_discards.add(record);
        });
        const fenced = await transaction("r", () => snapshot(db, this.owner, preview.draftId));
        await verifyBytes(fenced);
        await this.authorize(token, preview.draftId, preview.observationId);
        await checkR3(this.owner, this.storage, s.ids);
        // Concrete update ambiguity is a STOP. Old-v6 exclusion remains an
        // explicitly accepted operational residual risk, never a test PASS.
        if (typeof navigator !== "undefined" && navigator.serviceWorker) {
          const registration = await navigator.serviceWorker.getRegistration();
          if (registration?.waiting || registration?.installing) refuse();
        }
        await transaction("rw", async () => {
          const fresh = await snapshot(db, this.owner, preview.draftId);
          if (
            !scopeIncludes(
              readDiscardScope(this.owner),
              { draftId: preview.draftId, observationId: preview.observationId },
              fresh.draft,
            )
          )
            refuse();
          if (
            JSON.stringify([
              fresh.draft,
              fresh.links,
              fresh.originals,
              fresh.sync,
              fresh.photos,
            ]) !== JSON.stringify([s.draft, s.links, s.originals, s.sync, s.photos])
          )
            refuse();
          const existing = await db.observation_discards.get(record.id);
          if (JSON.stringify(existing) !== JSON.stringify(record)) refuse();
          // Native IDB transaction, not an unrelated connection or an external await.
          const tx = Dexie.currentTransaction;
          if (!tx?.idbtrans) return refuse();
          permitDiscardDeletes(tx.idbtrans, record.blocked_keys);
          await db.observation_drafts.delete(record.id);
          await db.captured_sync.delete(record.id);
          await db.draft_original_links.bulkDelete(s.links.map((l) => l.id));
          await db.local_photo_state.bulkDelete(s.originals.map((o) => o.id));
          await db.original_blobs.bulkDelete(s.originals.map((o) => o.id));
          await db.local_originals.bulkDelete(s.originals.map((o) => o.id));
          await db.observation_discards.put({
            ...record,
            phase: "committed",
            committed_at: Date.now(),
          });
          await validateDiscardTerminals(db, this.owner);
        });
        return "committed" as const;
      }),
    );
  }
}
