"use client";

import {
  bindingKey,
  installationRuntime,
  sameBinding,
  type ContextToken,
} from "@/lib/installation/runtime";
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { NativeMediaContext } from "@/lib/media/native-v2/browser";
import { ownerPreviewEnabled } from "@/lib/media/owner-preview/contract";
import { dispatchOwnerPreview, generateOwnerPreview } from "@/lib/media/owner-preview/browser";
import {
  NativeMediaOperation,
  originalDigest,
  type OperationDependencies,
} from "@/lib/media/native-v2/operation";
import { syncVlfObservation } from "@/lib/field/vlf-sync-actions";
import { ensureCurrent, OriginalVaultError, withVault } from "@/lib/original-vault/vault";
import { namespacedRecordId, type ActiveNamespace, type FieldQueueDb } from "@/lib/queue/db";
import {
  beginCapturedMedia,
  changeCapturedSync,
  getCapturedSync,
  originalProof,
  storeCapturedJournal,
} from "./split-sync-store";
import type { CapturedMediaSync } from "./split-sync-types";
import { recoverLocalDrafts } from "./commit";

export interface SplitSyncDependencies {
  verify(signal: AbortSignal): Promise<ActiveNamespace | null>;
  body(input: unknown): ReturnType<typeof syncVlfObservation>;
  media(token: ContextToken, signal: AbortSignal): OperationDependencies;
  lock<T>(name: string, work: () => Promise<T>): Promise<T>;
}
const browserDependencies: SplitSyncDependencies = {
  verify: resolveActiveNamespace,
  body: syncVlfObservation,
  media: (token, signal) => new NativeMediaContext(token, signal),
  lock: <T>(name: string, work: () => Promise<T>) =>
    navigator.locks.request(name, { mode: "exclusive" }, work) as unknown as Promise<T>,
};
/** A foreground controller. Body is automatic; only sendMedia can enter R3. */
export class SplitSync {
  private token: ContextToken;
  private abort = new AbortController();
  constructor(
    readonly owner: ActiveNamespace,
    private deps: SplitSyncDependencies = browserDependencies,
  ) {
    const token = installationRuntime.capture(owner);
    if (!token || owner.auth_kind !== "permanent")
      throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
    this.token = token;
  }
  dispose() {
    this.abort.abort();
  }
  private assert() {
    ensureCurrent(this.owner, this.token);
    if (this.abort.signal.aborted || !installationRuntime.isCurrent(this.token))
      throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  }
  private async work<T>(
    draftId: string,
    action: (db: FieldQueueDb, signal: AbortSignal) => Promise<T>,
  ) {
    this.assert();
    const result = await this.deps.lock(
      `satoyama-vlf-sync:${bindingKey(this.owner)}:${draftId}`,
      () =>
        withVault(this.owner, "SAVE_FAILED", async (db) => {
          this.assert();
          const controller = new AbortController();
          const unregister = installationRuntime.registerAbort(this.token, () =>
            controller.abort(),
          );
          try {
            return {
              value: await action(db, AbortSignal.any([this.abort.signal, controller.signal])),
            };
          } finally {
            unregister();
          }
        }),
    );
    return result.value;
  }
  private async verify(signal: AbortSignal) {
    const namespace = await this.deps.verify(signal);
    this.assert();
    if (!namespace || !sameBinding(namespace, this.owner))
      throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
  }
  /** All current-binding official captures, including Sessions not on screen. */
  async syncPendingBodies(retryRefused = false) {
    this.assert();
    const snapshot = await recoverLocalDrafts(this.owner);
    for (const { draft } of snapshot.drafts) {
      this.assert();
      if (draft.state !== "local_saved" || !draft.v2_capture?.commit) continue;
      try {
        const current = await getCapturedSync(this.owner, this.token, draft.draft_id);
        if (
          current.sync?.body_state === "synced" ||
          (!retryRefused && current.sync?.body_state === "refused")
        )
          continue;
        await this.syncBody(draft.draft_id);
      } catch {
        this.assert(); // One refused Session does not abandon another eligible body.
      }
    }
  }
  async syncBody(draftId: string) {
    return this.work(draftId, async (db, signal) => {
      const current = await getCapturedSync(this.owner, this.token, draftId, db);
      if (current.sync?.body_state === "synced") return;
      await changeCapturedSync(
        this.owner,
        this.token,
        draftId,
        (row) => {
          row.body_state = "syncing";
          row.body_attempted_at = Date.now();
          row.runtime_id = installationRuntime.runtimeSessionId;
          row.generation = this.token.generation;
        },
        db,
      );
      try {
        await this.verify(signal);
        const capture = current.draft.v2_capture!;
        const result = await this.deps.body({
          owner: this.owner,
          payload: { ...capture.commit!.payload, client_sync_id: capture.observation_local_id },
          server_id: current.sync?.observation_server_id ?? null,
          inspect_only: false,
        });
        this.assert();
        await this.verify(signal);
        await changeCapturedSync(
          this.owner,
          this.token,
          draftId,
          (row) => {
            if (!result.ok) {
              row.body_state = result.reason === "CONFLICT" ? "refused" : "uncertain";
              return;
            }
            if (row.observation_server_id && row.observation_server_id !== result.id)
              throw new OriginalVaultError("INTEGRITY");
            row.observation_server_id = result.id;
            row.body_state = "synced";
            row.body_confirmed_at = Date.now();
          },
          db,
        );
      } catch (error) {
        this.assert();
        await changeCapturedSync(
          this.owner,
          this.token,
          draftId,
          (row) => {
            row.body_state = "uncertain";
          },
          db,
        );
        throw error;
      }
    });
  }
  /** This method is invoked only by the confirmation button, never by timers. */
  async sendMedia(draftId: string, linkIds: string[], resumeExpired = false) {
    return this.work(draftId, async (db, signal) => {
      await this.verify(signal);
      const current = await getCapturedSync(this.owner, this.token, draftId, db);
      if (current.sync?.body_state !== "synced" || !current.sync.observation_server_id)
        throw new OriginalVaultError("CONFLICT");
      const authorized = await this.deps.body({
        owner: this.owner,
        payload: {
          ...current.draft.v2_capture!.commit!.payload,
          client_sync_id: current.sync.observation_local_id,
        },
        server_id: current.sync.observation_server_id,
        inspect_only: true,
      });
      this.assert();
      if (!authorized.ok || authorized.id !== current.sync.observation_server_id)
        throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
      if (!linkIds.length || new Set(linkIds).size !== linkIds.length)
        throw new OriginalVaultError("CONFLICT");
      // Validate the whole selection before starting. A receipt is terminal;
      // a stale UI selection must not re-send or overwrite it.
      for (const id of linkIds)
        if (!current.sync.media.some((m) => m.link_operation_id === id))
          throw new OriginalVaultError("CONFLICT");
      for (const linkId of linkIds) {
        const before = await getCapturedSync(this.owner, this.token, draftId, db);
        const existing = before.sync!.media.find((m) => m.link_operation_id === linkId)!;
        if (
          existing.receipt ||
          existing.state === "deleted" ||
          existing.state === "preview_finalized"
        )
          continue;
        if (existing.state.startsWith("preview_") || (ownerPreviewEnabled() && !existing.intent)) {
          if (!ownerPreviewEnabled()) throw new OriginalVaultError("CONFLICT");
          const observation = current.sync.observation_server_id;
          const saved = before.originals.find((o) => o.local_id === existing.local_original_id);
          const binary = await db.original_blobs.get(
            namespacedRecordId(this.owner, existing.local_original_id),
          );
          if (
            !saved ||
            !binary ||
            saved.verification_state !== "verified" ||
            JSON.stringify(originalProof(saved)) !== JSON.stringify(existing.original)
          )
            throw new OriginalVaultError("INTEGRITY");
          const context = new NativeMediaContext(this.token, signal);
          const previous = existing.preview?.intent;
          let receipt = previous
            ? await dispatchOwnerPreview(context, previous).catch(() => null)
            : null;
          try {
            if (!receipt) {
              const generated = await generateOwnerPreview(
                binary.blob,
                existing.original,
                observation,
                linkId,
                previous?.operationId ?? crypto.randomUUID(),
              );
              if (previous && JSON.stringify(previous) !== JSON.stringify(generated.intent))
                throw new OriginalVaultError("INTEGRITY");
              await changeCapturedSync(
                this.owner,
                this.token,
                draftId,
                (row) => {
                  const m = row.media.find((item) => item.link_operation_id === linkId)!;
                  m.preview = { intent: generated.intent, receipt: null };
                  m.state = "preview_sending";
                },
                db,
              );
              receipt = await dispatchOwnerPreview(context, generated.intent, generated.blob);
            }
            const confirmed = receipt;
            await changeCapturedSync(
              this.owner,
              this.token,
              draftId,
              (row) => {
                const m = row.media.find((item) => item.link_operation_id === linkId)!;
                m.preview!.receipt = confirmed;
                m.state = "preview_finalized";
              },
              db,
            );
          } catch (error) {
            await changeCapturedSync(
              this.owner,
              this.token,
              draftId,
              (row) => {
                const m = row.media.find((item) => item.link_operation_id === linkId)!;
                m.state = m.preview ? "preview_uncertain" : "preview_unsent";
              },
              db,
            );
            throw error;
          }
          continue;
        }
        // Only the item actually starting receives consent/intent/sending.
        // A stopped batch leaves every later original untouched.
        const consent = await beginCapturedMedia(this.owner, this.token, draftId, [linkId], db);
        const media = consent.media.find((m) => m.link_operation_id === linkId)!;
        try {
          await this.verify(signal);
          const fresh = await getCapturedSync(this.owner, this.token, draftId, db);
          const selected = fresh.sync!.media.find((m) => m.link_operation_id === linkId)!;
          const binary = await db.original_blobs.get(
            namespacedRecordId(this.owner, media.local_original_id),
          );
          const original = fresh.originals.find((o) => o.local_id === media.local_original_id)!;
          if (
            !binary ||
            original.verification_state !== "verified" ||
            JSON.stringify(originalProof(original)) !== JSON.stringify(selected.original) ||
            binary.blob.type !== media.original.mime_type ||
            binary.blob.size !== media.original.size_bytes ||
            (await originalDigest(binary.blob).catch(() => null)) !== media.original.checksum_sha256
          )
            throw new OriginalVaultError("INTEGRITY");
          this.assert();
          if (selected.original_check === "failed")
            await changeCapturedSync(
              this.owner,
              this.token,
              draftId,
              (row) => {
                row.media.find((m) => m.link_operation_id === linkId)!.original_check = null;
              },
              db,
            );
          // File construction wraps the exact persisted Blob without re-encoding.
          const file = new File([binary.blob], media.original.original_filename ?? "original", {
            type: media.original.mime_type,
            lastModified: media.original.file_last_modified ?? 0,
          });
          const journal = JSON.stringify({
            intent: selected.intent,
            ...(selected.reservation ? { reservation: selected.reservation } : {}),
            ...(selected.resume_requests?.length
              ? { resume_requests: selected.resume_requests }
              : {}),
          });
          const operation = new NativeMediaOperation(consent.observation_server_id!, () => {}, {
            read: () => journal,
            write: (value) =>
              storeCapturedJournal(this.owner, this.token, draftId, linkId, value, db),
          });
          const native = this.deps.media(this.token, signal);
          const deps: OperationDependencies = {
            ...native,
            storage: native.storage,
            assertCurrent: () => {
              this.assert();
              native.assertCurrent();
            },
            call: (input) => native.call(input),
          };
          // Persisted identity, not the new File object's name, proves the source.
          if (
            !ownerPreviewEnabled() &&
            !(await operation.select(file, deps.assertCurrent, {
              size: media.original.size_bytes,
              mime: media.original.mime_type,
              sha256: media.original.checksum_sha256,
            }))
          )
            throw new OriginalVaultError("INTEGRITY");
          await operation.run(deps, { resumeExpired });
          this.assert();
          await changeCapturedSync(
            this.owner,
            this.token,
            draftId,
            (row) => {
              const target = row.media.find((m) => m.link_operation_id === linkId)!;
              if (operation.state.phase === "finalized" && operation.state.receipt) {
                target.receipt = operation.state.receipt;
                target.state = "finalized";
              } else if (operation.state.phase === "deleted") target.state = "deleted";
              else target.state = operation.state.phase === "unavailable" ? "refused" : "uncertain";
            },
            db,
          );
          operation.dispose();
        } catch (error) {
          this.assert();
          await changeCapturedSync(
            this.owner,
            this.token,
            draftId,
            (row) => {
              const target = row.media.find((m) => m.link_operation_id === linkId)!;
              if (error instanceof OriginalVaultError && error.code === "INTEGRITY")
                target.original_check = "failed";
              if (!target.receipt)
                target.state =
                  error instanceof OriginalVaultError && error.code === "INTEGRITY"
                    ? "refused"
                    : "uncertain";
            },
            db,
          );
          // One unknown result stops the batch. Never book another replacement.
          throw error;
        }
        const result = await getCapturedSync(this.owner, this.token, draftId, db);
        if (
          !["finalized", "deleted"].includes(
            result.sync!.media.find((m) => m.link_operation_id === linkId)!.state,
          )
        )
          break;
      }
    });
  }
}
export function mediaSyncLabel(media: CapturedMediaSync, running = false) {
  if (media.state === "preview_finalized") return "プレビュー同期済み・サーバーに原本なし";
  if (media.state === "preview_sending" && running) return "プレビュー送信中";
  if (media.preview) return "プレビュー結果不明・同じ操作の再照合が必要";
  if (
    media.state === "preview_unsent" ||
    (ownerPreviewEnabled() && !media.intent && !media.receipt)
  )
    return "プレビュー未送信・原本は本人保管";
  if (media.state === "deleted") return "サーバー同期終了・端末原本は保持";
  return media.state === "finalized"
    ? "正式登録済み"
    : media.consented_at === null
      ? "未送信"
      : running && media.state === "sending"
        ? "送信中"
        : media.reservation && Date.parse(media.reservation.expires_at) <= Date.now()
          ? "予約期限切れ・再照合が必要"
          : media.state === "refused"
            ? "送信失敗・要確認"
            : "中断・結果不明";
}
