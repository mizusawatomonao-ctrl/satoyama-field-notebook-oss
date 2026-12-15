import { z } from "zod";
import {
  NativeMediaOperation,
  originalDigest,
  type OriginalIdentity,
  type OperationDependencies,
} from "./operation";
import { ORIGINAL_READ_MESSAGE } from "./original-file";
import { receiptSchema } from "./contract";

const originalSchema = z.object({
  size: z.number().int().positive(),
  mime: z.string(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export const batchSchema = z.strictObject({
  localId: z.uuid(),
  observationId: z.uuid().nullable(),
  entries: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      journal: z.string().nullable(),
      original: originalSchema.optional(),
      // Historical evidence only; never restored as live finalized state.
      receipt: receiptSchema.optional(),
    }),
  ),
});
export type Batch = z.infer<typeof batchSchema>;
export type DraftOriginal = { id: string; file: File };
export interface SaveDependencies {
  assertCurrent(): void;
  ensureObservation(localId: string): Promise<void>;
  syncObservation(localId: string): Promise<string | null>;
  withMedia(work: (deps: OperationDependencies) => Promise<void>): Promise<void>;
  onFinalized?(operation: NativeMediaOperation, source: File): void;
}

/** Thin Queue → R3 coordinator. Journal has descriptors only and must be scoped
 * by the caller to full binding + survey. Recovered receipts are reverified by R3. */
export class ObservationMediaSave {
  batch: Batch | null = null;
  operations = new Map<string, NativeMediaOperation>();
  busy = false;
  observationSaved = false;
  recovered: boolean;
  private disposed = false;
  private originals = new Map<string, File>();
  private invalidOperations = new Set<string>();
  constructor(
    private changed: () => void,
    private journal: { read(): string | null; write(value: string | null): void },
  ) {
    const raw = journal.read();
    this.recovered = !!raw;
    if (raw) this.batch = batchSchema.parse(JSON.parse(raw));
    if (this.batch?.observationId) this.prepareOperations();
  }
  private persist() {
    this.journal.write(JSON.stringify(this.batch));
  }
  private prepareOperations() {
    const batch = this.batch!;
    for (const entry of batch.entries) {
      if (this.operations.has(entry.id)) continue;
      const operation = new NativeMediaOperation(batch.observationId!, this.changed, {
        read: () => entry.journal,
        write: (value) => {
          // Retain the last intent/reservation after success, so reload performs
          // the same operation's reconciliation rather than trusting stored success.
          if (value !== null) {
            entry.journal = value;
            this.persist();
          }
        },
      });
      // A malformed or mismatching old reservation is evidence to retain, not
      // permission to create a replacement operation/reservation.
      if (entry.journal || entry.receipt) {
        try {
          if (
            !operation.intent ||
            (entry.journal && JSON.parse(entry.journal).reservation && !operation.reservation)
          )
            throw new Error("operation_journal_mismatch");
          const receipt = entry.receipt;
          if (
            receipt &&
            (receipt.reservation_id !== operation.reservation?.id ||
              receipt.operation_id !== operation.intent.operationId ||
              receipt.verified_sha256 !== operation.intent.sha256 ||
              receipt.verified_mime_type !== operation.intent.mime ||
              receipt.verified_size_bytes !== operation.intent.size)
          )
            throw new Error("recorded_receipt_mismatch");
        } catch {
          this.invalidOperations.add(entry.id);
          operation.rejectOriginal(
            "元の保存操作と予約の対応を確認できません。記録と原本を保管してください。",
          );
        }
      }
      this.operations.set(entry.id, operation);
    }
  }
  private async identify(entry: Batch["entries"][number], assertCurrent: () => void) {
    const source = this.originals.get(entry.id);
    if (!entry.original?.sha256 && source) {
      let sha256: string;
      try {
        sha256 = await originalDigest(source);
      } catch {
        assertCurrent();
        return;
      }
      assertCurrent();
      if (this.disposed) throw new Error("view_closed");
      entry.original = { size: source.size, mime: source.type, sha256 };
      this.persist();
    }
  }
  private async selectEntry(
    entry: Batch["entries"][number],
    file: File,
    assertCurrent: () => void,
  ) {
    const op = this.operations.get(entry.id)!;
    try {
      assertCurrent();
      await this.identify(entry, assertCurrent);
      const identity = op.intent ?? entry.original;
      if (file.name !== entry.name || !identity?.sha256) {
        op.rejectOriginal();
        return false;
      }
      return await op.select(file, assertCurrent, identity as OriginalIdentity);
    } catch {
      op.rejectOriginal(ORIGINAL_READ_MESSAGE);
      return false;
    }
  }
  /** A reselected File replaces no handle until its original bytes are proved. */
  async reselect(id: string, file: File, assertCurrent: () => void): Promise<boolean> {
    const entry = this.batch?.entries.find((item) => item.id === id);
    if (
      !entry ||
      !this.operations.has(id) ||
      this.invalidOperations.has(id) ||
      this.busy ||
      this.disposed
    )
      return false;
    this.busy = true;
    this.changed();
    try {
      return await this.selectEntry(entry, file, assertCurrent);
    } finally {
      this.busy = false;
      if (!this.disposed) this.changed();
    }
  }
  get completed() {
    return this.batch?.entries.filter((entry) => this.entryFinalized(entry.id)).length ?? 0;
  }
  recordedCorrespondenceVerified(id: string): boolean {
    const entry = this.batch?.entries.find((item) => item.id === id);
    const operation = this.operations.get(id);
    const receipt = entry?.receipt;
    return !!(
      !this.invalidOperations.has(id) &&
      entry?.original?.sha256 &&
      receipt &&
      entry.original.sha256 === receipt.verified_sha256 &&
      entry.original.mime === receipt.verified_mime_type &&
      entry.original.size === receipt.verified_size_bytes &&
      operation?.intent?.operationId === receipt.operation_id &&
      operation?.reservation?.id === receipt.reservation_id
    );
  }
  entryFinalized(id: string): boolean {
    const entry = this.batch?.entries.find((item) => item.id === id);
    const op = this.operations.get(id);
    const original = entry?.original;
    const receipt = op?.state.receipt;
    // Legacy journal names were not bound to pre-intent bytes. A real JPEG
    // receipt cannot establish that an old MP4-labelled entry was preserved.
    return !!(
      original?.sha256 &&
      op?.state.phase === "finalized" &&
      receipt &&
      original.sha256 === receipt.verified_sha256 &&
      original.size === receipt.verified_size_bytes &&
      original.mime === receipt.verified_mime_type &&
      op.intent?.operationId === receipt.operation_id
    );
  }
  /** Absorb Kimi's refusal > uncertainty > partial priority without a second
   * state machine. Only verified receipts count; unattempted is not unknown. */
  get outcome() {
    if (this.busy) return "processing";
    if (!this.observationSaved) return "observation_pending";
    const unfinished = [...this.operations.values()].filter(
      (op) => !(op.state.phase === "finalized" && op.state.receipt),
    );
    if (unfinished.some((op) => op.state.phase === "unavailable")) return "refused";
    if (unfinished.some((op) => op.state.phase === "uncertain" || op.state.pending))
      return "uncertain";
    if (this.completed === this.batch?.entries.length) return "all_saved";
    return this.completed ? "partial" : "observation_only";
  }
  get unresolved() {
    return !!this.batch && (!this.observationSaved || this.completed < this.batch.entries.length);
  }
  async run(files: DraftOriginal[], deps: SaveDependencies) {
    if (this.busy || this.disposed) return;
    const assertCurrent = () => {
      deps.assertCurrent();
      if (this.disposed) throw new Error("view_closed");
    };
    this.busy = true;
    this.changed();
    try {
      assertCurrent();
      if (!this.batch) {
        this.batch = {
          localId: crypto.randomUUID(),
          observationId: null,
          entries: files.map(({ id, file }) => {
            this.originals.set(id, file);
            return {
              id,
              name: file.name,
              journal: null,
              original: { size: file.size, mime: file.type },
            };
          }),
        };
      }
      // Journal is durable before Queue mutation or network requests.
      this.persist();
      // Anchor initial bytes before Queue/network work; failed reads stay unresolved.
      for (const entry of this.batch.entries) {
        await this.identify(entry, assertCurrent);
      }
      if (!this.batch.observationId) {
        await deps.ensureObservation(this.batch.localId);
        assertCurrent();
        const id = await deps.syncObservation(this.batch.localId);
        assertCurrent();
        if (!id) return;
        this.batch.observationId = z.uuid().parse(id);
        this.persist();
      } else {
        const currentId = await deps.syncObservation(this.batch.localId);
        assertCurrent();
        if (currentId !== this.batch.observationId) return;
      }
      // A recovered ID is a locator only. Current server authorization is
      // rechecked by headers and reserve/reconcile on every media operation.
      this.observationSaved = true;
      this.prepareOperations();
      for (const entry of this.batch.entries) {
        assertCurrent();
        const op = this.operations.get(entry.id)!;
        if (this.invalidOperations.has(entry.id)) continue;
        if (op.state.phase === "finalized") continue;
        await deps.withMedia(async (media) => {
          const current = () => {
            assertCurrent();
            media.assertCurrent();
          };
          current();
          const file = files.find((f) => f.id === entry.id)?.file;
          if (file && file !== op.file && !(await this.selectEntry(entry, file, current))) return;
          if (!op.file && !op.intent) return;
          const source = op.file;
          await op.run({ ...media, assertCurrent: current });
          if (op.state.receipt) {
            entry.receipt = receiptSchema.parse(op.state.receipt);
            this.persist();
          }
          if (source && op.state.phase === "finalized" && op.state.receipt) {
            this.originals.delete(entry.id);
            try {
              deps.onFinalized?.(op, source);
            } catch {
              /* Optional display work never changes original success. */
            }
          }
        });
      }
    } finally {
      this.busy = false;
      if (!this.disposed) this.changed();
    }
  }
  suspend() {
    for (const op of this.operations.values()) op.suspend();
  }
  /** Release page handles only after the caller verifies the atomic hold commit.
   * No reset/removeItem: unresolved evidence is transferred, never settled. */
  hold(commit: (snapshot: string) => void, assertCurrent: () => void) {
    if (!this.batch || this.busy || this.disposed) throw new Error("operation_busy");
    assertCurrent();
    for (const entry of this.batch.entries) {
      const receipt = this.operations.get(entry.id)?.state.receipt;
      if (receipt) entry.receipt = receiptSchema.parse(receipt);
    }
    commit(JSON.stringify(this.batch));
    assertCurrent();
    this.dispose();
  }
  reset() {
    if (this.busy || this.unresolved) return;
    this.journal.write(null);
    for (const op of this.operations.values()) op.dispose();
    this.operations.clear();
    this.invalidOperations.clear();
    this.originals.clear();
    this.batch = null;
    this.recovered = false;
    this.observationSaved = false;
    this.changed();
  }
  dispose() {
    this.disposed = true;
    this.originals.clear();
    for (const op of this.operations.values()) op.dispose();
  }
}
