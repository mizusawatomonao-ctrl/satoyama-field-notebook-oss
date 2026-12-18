"use client";

import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { attachOriginal, getDraft, listDraftOriginals } from "./store";
import { recoverLocalDrafts } from "./commit";
import { commitV2Capture, createV2CaptureDraft } from "./v2-capture";
import type { DraftContent, ObservationDraft } from "./types";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  receiveV2Original,
  saveV2Original,
  type V2OriginalHandle,
  intakeReason,
  type V2IntakeReason,
} from "@/lib/original-vault/v2-intake";
import type { LocalOriginal, OriginalReceiptRoute } from "@/lib/original-vault/types";
import {
  ensureCurrent,
  getLocalOriginal,
  getPurgedOriginal,
  listLocalOriginals,
  OriginalVaultError,
  verifyLocalOriginal,
} from "@/lib/original-vault/vault";

export interface CaptureEntry {
  id: string;
  operation_id: string;
  order: number;
  name: string;
  original: LocalOriginal | null;
  state: "saving" | "failed" | "stored" | "linked" | "purged";
  selection_id?: string;
}
/** Transient selection evidence only: never a Vault receipt or custody release. */
export interface RejectedCapture {
  id: string;
  selection_id: string;
  name: string;
  mime: string | null;
  size: number | null;
  reason: V2IntakeReason;
  state: "unresolved" | "excluded";
  access: "unconfirmed" | "unavailable";
  external_confirmed_at: number | null;
}
interface View {
  available: boolean;
  busy: boolean;
  rejections: RejectedCapture[];
  draft: ObservationDraft | null;
  entries: CaptureEntry[];
  recovery:
    (Awaited<ReturnType<typeof recoverLocalDrafts>> & { originals: LocalOriginal[] }) | null;
  message: string;
}
const LOCKED: View = {
  available: false,
  busy: false,
  rejections: [],
  draft: null,
  entries: [],
  recovery: null,
  message: "本人の保管状況を確認できるまで操作できません。",
};

/** One full binding/generation and observation at a time. No R3/Queue dependency. */
export class V2Recorder {
  private token: ContextToken | null;
  // Do not expose an enabled File input before the mount's initial recovery
  // starts: its busy transition could otherwise discard a fast selection.
  private view: View = { ...LOCKED, available: true, busy: true, message: "" };
  private handles = new Map<string, V2OriginalHandle>();
  private rejectedFiles = new Map<string, File>();
  private draftId = crypto.randomUUID();
  private observationId = crypto.randomUUID();
  private operationId = crypto.randomUUID();
  private creation: DraftContent | null = null;
  private running = false;
  private live = true;
  private listeners = new Set<() => void>();
  constructor(
    readonly owner: ActiveNamespace,
    readonly surveyId: string,
  ) {
    this.token = installationRuntime.captureLocal(owner);
  }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  getSnapshot = () => (this.current() ? this.view : LOCKED);
  getServerSnapshot = () => LOCKED;
  start() {
    this.live = true;
  }
  dispose() {
    this.live = false;
  }
  hasPendingFile() {
    return this.current() && !this.originalsReady();
  }
  originalsReady() {
    return (
      this.current() &&
      !this.view.rejections.some((r) => r.state === "unresolved") &&
      this.view.entries.every(
        (e) => e.state === "linked" && e.original?.verification_state === "verified",
      )
    );
  }
  selectionSettled(selectionId: string) {
    const entries = this.view.entries.filter((e) => e.selection_id === selectionId);
    const rejected = this.view.rejections.filter((r) => r.selection_id === selectionId);
    return (
      this.current() &&
      entries.length + rejected.length > 0 &&
      entries.every((e) => e.state === "linked" && e.original?.verification_state === "verified") &&
      rejected.every((r) => r.state === "excluded")
    );
  }
  excludeRejected(id: string, externalPreservationConfirmed: boolean) {
    this.assert();
    if (this.running || !externalPreservationConfirmed) throw new OriginalVaultError("CONFLICT");
    const rejection = this.view.rejections.find((r) => r.id === id);
    if (!rejection || rejection.state !== "unresolved") throw new OriginalVaultError("CONFLICT");
    this.rejectedFiles.delete(id);
    this.publish({
      message: "",
      rejections: this.view.rejections.map((r) =>
        r.id === id ? { ...r, state: "excluded", external_confirmed_at: Date.now() } : r,
      ),
    });
  }
  async rejectedFileForExport(id: string): Promise<File> {
    this.assert();
    const rejection = this.view.rejections.find((r) => r.id === id && r.state === "unresolved");
    if (!rejection) throw new OriginalVaultError("CONFLICT");
    try {
      const file = this.rejectedFiles.get(id);
      // Probe without allocating a full oversized video. A successful probe is
      // not proof of complete readability or of external preservation.
      if (!file || (await file.slice(0, 1).arrayBuffer()).byteLength !== 1) throw new Error();
      this.assert();
      return file;
    } catch {
      this.assert();
      this.publish({
        rejections: this.view.rejections.map((r) =>
          r.id === id ? { ...r, access: "unavailable" } : r,
        ),
      });
      throw new OriginalVaultError("READ_FAILED");
    }
  }
  current() {
    return (
      this.live &&
      !!this.token &&
      installationRuntime.isLocalCurrent(this.token) &&
      this.owner.auth_kind === "permanent"
    );
  }
  private assert() {
    if (!this.current()) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
    ensureCurrent(this.owner, this.token!);
  }
  private publish(patch: Partial<View>) {
    this.view = { ...this.view, ...patch };
    for (const notify of this.listeners) notify();
  }
  private entry(id: string, patch: Partial<CaptureEntry>) {
    this.publish({ entries: this.view.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)) });
  }
  private async run(action: () => Promise<void>) {
    if (this.running || !this.current()) return;
    this.running = true;
    this.publish({ busy: true, message: "" });
    try {
      await action();
    } catch (error) {
      if (this.current())
        this.publish({
          message:
            error instanceof OriginalVaultError && error.code === "INVALID_INPUT"
              ? "原本の保存失敗：対応する形式・1件32MiB以下のファイルを選んでください。受け取ったファイルは未保存です。元のファイルを端末に保管してください。"
              : error instanceof OriginalVaultError && error.code === "CAPACITY"
                ? "保存待ち・要確認：容量不足で保存できません。未保存の原本がある場合は画面を閉じず、端末の空き容量を確保して再試行してください。"
                : "保存待ち・要確認：処理結果を確認できません。保管済み原本は削除していません。保存状況を再確認してください。",
        });
    } finally {
      this.running = false;
      this.publish({
        busy: false,
        entries: this.view.entries.map((e) =>
          e.state === "saving" ? { ...e, state: e.original ? "stored" : "failed" } : e,
        ),
      });
    }
  }
  private async draft(content: DraftContent) {
    this.assert();
    this.creation ??= content;
    const row = await createV2CaptureDraft(
      this.owner,
      this.token!,
      this.draftId,
      this.observationId,
      this.creation,
    );
    this.assert();
    // Another tab's completed record is not acceptance of this form's input.
    // Publish completion only after commitV2Capture accepts this same operation.
    if (!row.v2_capture?.commit) this.publish({ draft: row });
    return row;
  }
  private async readRecovery() {
    const originals = await listLocalOriginals(this.owner);
    this.assert();
    const recovery = await recoverLocalDrafts(this.owner).catch((error) => {
      if (this.current())
        this.publish({
          entries: this.view.entries.map((e) => ({ ...e, state: "failed" as const })),
        });
      throw error;
    });
    this.assert();
    const entries: CaptureEntry[] = [];
    for (const entry of this.view.entries) {
      if (!entry.original) {
        entries.push(entry);
        continue;
      }
      const saved = await getLocalOriginal(this.owner, entry.original.local_id);
      const purged = saved ? null : await getPurgedOriginal(this.owner, entry.original.local_id);
      this.assert();
      const linked = recovery.drafts.some((d) =>
        d.links.some((l) => l.link_operation_id === entry.operation_id && l.detached_at === null),
      );
      entries.push({
        ...entry,
        original: saved?.original ?? purged,
        state: purged
          ? "purged"
          : saved?.original.verification_state === "verified"
            ? linked
              ? "linked"
              : "stored"
            : "failed",
      });
    }
    this.publish({ recovery: { ...recovery, originals }, entries });
  }
  refresh = () => this.run(() => this.readRecovery());
  /** Issue all immutable handles before awaits; a failed File cannot be replaced. */
  receive = (
    files: File[],
    route: OriginalReceiptRoute,
    content: DraftContent,
    selectionId: string = crypto.randomUUID(),
  ) =>
    this.run(async () => {
      this.assert();
      if (this.view.draft?.v2_capture?.commit) throw new OriginalVaultError("CONFLICT");
      const pending = this.view.entries.some((e) => e.state === "failed" || e.state === "stored");
      const received: V2OriginalHandle[] = [];
      for (const file of files) {
        try {
          if (pending) throw new OriginalVaultError("CONFLICT");
          received.push(receiveV2Original(this.owner, file, route));
        } catch (error) {
          this.assert();
          const id = crypto.randomUUID();
          let name = "属性不明の選択",
            mime: string | null = null,
            size: number | null = null;
          try {
            if (file instanceof File) {
              this.rejectedFiles.set(id, file);
              if (typeof file.name === "string") name = file.name;
              if (typeof file.type === "string") mime = file.type;
              if (Number.isSafeInteger(file.size) && file.size >= 0) size = file.size;
            }
          } catch {
            /* Fixed diagnostics; attribute getters may be unreadable. */
          }
          this.publish({
            rejections: [
              ...this.view.rejections,
              {
                id,
                selection_id: selectionId,
                name,
                mime,
                size,
                reason: intakeReason(error),
                state: "unresolved",
                access: "unconfirmed",
                external_confirmed_at: null,
              },
            ],
          });
        }
      }
      for (const handle of received) {
        const file = handle.file;
        const id = handle.receipt.local_id;
        this.handles.set(id, handle);
        this.publish({
          entries: [
            ...this.view.entries,
            {
              id,
              operation_id: crypto.randomUUID(),
              order: this.view.entries.length,
              name: file.name,
              original: null,
              state: "saving",
              selection_id: selectionId,
            },
          ],
        });
      }
      await this.savePending(content);
    });
  private async savePending(content: DraftContent) {
    let failed = false;
    for (const e of this.view.entries) {
      if (e.state === "linked") continue;
      try {
        this.assert();
        if (!e.original || e.original.verification_state !== "verified") {
          this.entry(e.id, { state: "saving" });
          const handle = this.handles.get(e.id);
          if (!handle) throw new OriginalVaultError("READ_FAILED");
          const original = e.original
            ? await verifyLocalOriginal(this.owner, handle.receipt.local_id)
            : await saveV2Original(handle);
          this.assert();
          if (original?.verification_state !== "verified")
            throw new OriginalVaultError("VERIFY_FAILED");
          this.entry(e.id, { original, state: "stored" });
        }
        await this.draft(content);
        const row = await getDraft(this.owner, this.draftId);
        this.assert();
        if (!row) throw new OriginalVaultError("INTEGRITY");
        await attachOriginal(this.owner, {
          link_operation_id: e.operation_id,
          draft_id: this.draftId,
          local_original_id: this.handles.get(e.id)!.receipt.local_id,
          display_order: e.order,
          provenance: "user_selection",
          expected_revision: row.revision,
        });
        this.assert();
        this.entry(e.id, { state: "linked" });
      } catch (error) {
        this.assert();
        const stored = await getLocalOriginal(
          this.owner,
          this.handles.get(e.id)!.receipt.local_id,
        ).catch(() => null);
        this.assert();
        const original = stored?.original ?? null;
        this.entry(e.id, {
          original,
          state: original?.verification_state === "verified" ? "stored" : "failed",
        });
        failed = true;
        this.publish({
          message:
            error instanceof OriginalVaultError && error.code === "CAPACITY"
              ? "保存失敗：容量不足です。画面を閉じず、空き容量を確保して再試行してください。"
              : original?.verification_state === "verified"
                ? "原本はアプリ内に保管済みです。観察との関連付けは保存待ち・要確認です。"
                : "原本の保存失敗：読み取り・保管を確認できません。画面を閉じず再試行してください。標準カメラで原本を保管し、端末から選ぶ方法もあります。",
        });
      }
    }
    if (!failed) await this.readRecovery();
  }
  retry = (content: DraftContent) => this.run(() => this.savePending(content));
  save = (content: DraftContent) =>
    this.run(async () => {
      this.assert();
      if (!this.originalsReady()) throw new OriginalVaultError("CONFLICT");
      await this.draft(content);
      const row = await getDraft(this.owner, this.draftId);
      this.assert();
      if (!row) throw new OriginalVaultError("INTEGRITY");
      const committed = await commitV2Capture(this.owner, this.token!, {
        draft_id: this.draftId,
        expected_revision: row.revision,
        operation_id: this.operationId,
        link_operation_ids: this.view.entries.map((e) => e.operation_id),
        content,
      });
      this.assert();
      this.publish({ draft: committed });
      await this.readRecovery();
    });
  resume = (row: ObservationDraft) =>
    this.run(async () => {
      this.assert();
      if (this.hasPendingFile() || this.view.entries.length || this.view.draft)
        throw new OriginalVaultError("CONFLICT");
      const fresh = await getDraft(this.owner, row.draft_id);
      if (!fresh?.v2_capture || fresh.survey_id !== this.surveyId)
        throw new OriginalVaultError("INVALID_INPUT");
      const links = await listDraftOriginals(this.owner, fresh.draft_id);
      this.assert();
      this.draftId = fresh.draft_id;
      this.observationId = fresh.v2_capture.observation_local_id;
      this.operationId = fresh.v2_capture.commit?.operation_id ?? crypto.randomUUID();
      this.creation = fresh.creation_input;
      const entries: CaptureEntry[] = [];
      for (const link of links) {
        const saved = await getLocalOriginal(this.owner, link.local_original_id);
        const receipt =
          saved?.original ?? (await getPurgedOriginal(this.owner, link.local_original_id));
        this.assert();
        if (!receipt) throw new OriginalVaultError("READ_FAILED");
        entries.push({
          id: receipt.local_id,
          operation_id: link.link_operation_id,
          order: link.display_order,
          name: receipt.original_filename ?? "原本",
          original: receipt,
          state: saved ? "linked" : "purged",
        });
      }
      this.publish({ draft: fresh, entries });
    });
  /** Explicit adoption of a recovered, already preserved unlinked original. */
  selectRecovered = (original: LocalOriginal, content: DraftContent) =>
    this.run(async () => {
      this.assert();
      if (
        this.view.draft?.v2_capture?.commit ||
        this.view.entries.some((e) => e.state !== "linked")
      )
        throw new OriginalVaultError("CONFLICT");
      if (original.verification_state !== "verified") throw new OriginalVaultError("VERIFY_FAILED");
      const row = await this.draft(content);
      const operationId = crypto.randomUUID();
      const order = this.view.entries.length;
      await attachOriginal(this.owner, {
        link_operation_id: operationId,
        draft_id: row.draft_id,
        local_original_id: original.local_id,
        display_order: order,
        provenance: "user_selection",
        expected_revision: row.revision,
      });
      this.assert();
      this.publish({
        entries: [
          ...this.view.entries,
          {
            id: original.local_id,
            operation_id: operationId,
            order,
            name: original.original_filename ?? "原本",
            original,
            state: "linked",
          },
        ],
      });
      await this.readRecovery();
    });
  next() {
    this.assert();
    if (this.running || !this.originalsReady() || !this.view.draft?.v2_capture?.commit)
      return false;
    this.handles.clear();
    this.creation = null;
    this.draftId = crypto.randomUUID();
    this.observationId = crypto.randomUUID();
    this.operationId = crypto.randomUUID();
    this.rejectedFiles.clear();
    this.publish({ draft: null, entries: [], message: "", rejections: [] });
    return true;
  }
}
