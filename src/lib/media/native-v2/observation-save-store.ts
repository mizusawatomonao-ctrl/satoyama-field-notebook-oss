import { z } from "zod";
import { batchSchema, type Batch } from "./observation-save";

const heldSchema = z.strictObject({
  id: z.uuid(),
  heldAt: z.iso.datetime(),
  state: z.literal("held"),
  // Immutable first snapshot, plus the latest same-operation reconciliation.
  original: z.string(),
  batch: z.string(),
});
export type HeldObservationSave = z.infer<typeof heldSchema>;
const envelopeSchema = z.strictObject({
  version: z.literal(1),
  binding: z.string(),
  surveyId: z.uuid(),
  active: z.string().nullable(),
  held: z.array(heldSchema),
});
type Envelope = z.infer<typeof envelopeSchema>;
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

/** One setItem commits both the held snapshot and active=null. A crash sees
 * either the old active operation or the complete held record, never a gap.
 * The legacy key is retained verbatim after the first hold; presence of this
 * envelope is the durable marker that it must no longer occupy the form. */
export class ObservationSaveStore {
  readonly legacyKey: string;
  readonly key: string;
  constructor(
    private storage: Storage,
    private binding: string,
    private surveyId: string,
    private assertCurrent: () => void,
  ) {
    this.legacyKey = `satoyama.observation-media.v1:${binding}:${surveyId}`;
    this.key = `satoyama.observation-media.holds.v1:${binding}:${surveyId}`;
  }
  private read(): Envelope {
    this.assertCurrent();
    const raw = this.storage.getItem(this.key);
    if (raw === null) {
      const active = this.storage.getItem(this.legacyKey);
      if (active !== null) batchSchema.parse(JSON.parse(active));
      return { version: 1, binding: this.binding, surveyId: this.surveyId, active, held: [] };
    }
    const state = envelopeSchema.parse(JSON.parse(raw));
    if (state.binding !== this.binding || state.surveyId !== this.surveyId)
      throw new Error("recovery_scope_mismatch");
    const ids = new Set<string>();
    for (const held of state.held) {
      if (ids.has(held.id)) throw new Error("duplicate_held_operation");
      ids.add(held.id);
      const initial = batchSchema.parse(JSON.parse(held.original));
      const current = batchSchema.parse(JSON.parse(held.batch));
      if (initial.localId !== held.id || current.localId !== held.id)
        throw new Error("held_operation_mismatch");
    }
    if (state.active !== null) {
      const active = batchSchema.parse(JSON.parse(state.active));
      if (ids.has(active.localId)) throw new Error("active_held_duplicate");
    }
    return state;
  }
  private write(state: Envelope) {
    this.assertCurrent();
    const raw = JSON.stringify(state);
    this.storage.setItem(this.key, raw);
    if (this.storage.getItem(this.key) !== raw) throw new Error("hold_write_unverified");
    this.assertCurrent();
  }
  list(): HeldObservationSave[] {
    return this.read().held;
  }
  journal(heldId?: string) {
    const read = () => {
      const state = this.read();
      if (!heldId) return state.active;
      const held = state.held.find((item) => item.id === heldId);
      if (!held) throw new Error("held_operation_missing");
      return held.batch;
    };
    let expected = read();
    return {
      read,
      write: (value: string | null) => {
        const state = this.read();
        const held = heldId ? state.held.find((item) => item.id === heldId) : undefined;
        if ((heldId ? held?.batch : state.active) !== expected) throw new Error("recovery_changed");
        if (value !== null) batchSchema.parse(JSON.parse(value));
        if (heldId) {
          // Reconciliation never deletes a held record, even on full success.
          if (!held || value === null) throw new Error("held_record_retained");
          if (batchSchema.parse(JSON.parse(value)).localId !== heldId)
            throw new Error("held_operation_mismatch");
          held.batch = value;
          this.write(state);
        } else if (this.storage.getItem(this.key) !== null) {
          state.active = value;
          this.write(state);
        } else {
          this.assertCurrent();
          if (value === null) this.storage.removeItem(this.legacyKey);
          else this.storage.setItem(this.legacyKey, value);
          if (this.storage.getItem(this.legacyKey) !== value)
            throw new Error("journal_write_unverified");
        }
        expected = value;
      },
    };
  }
  hold(snapshot: string) {
    const batch = batchSchema.parse(JSON.parse(snapshot));
    const state = this.read();
    const existing = state.held.find((item) => item.id === batch.localId);
    if (existing) {
      if (existing.original !== snapshot) throw new Error("held_record_conflict");
      // Handles a write which committed before readback/termination failed.
      this.write(state);
      return;
    }
    if (state.active === null) throw new Error("active_operation_missing");
    const source = batchSchema.parse(JSON.parse(state.active));
    // Only live, verified receipt evidence may have advanced since persistence.
    const withoutReceipts = (value: Batch) => ({
      ...value,
      entries: value.entries.map((entry) => {
        const copy = { ...entry };
        delete copy.receipt;
        return copy;
      }),
    });
    if (JSON.stringify(withoutReceipts(source)) !== JSON.stringify(withoutReceipts(batch)))
      throw new Error("active_operation_changed");
    for (const entry of source.entries) {
      if (
        entry.receipt &&
        JSON.stringify(entry.receipt) !==
          JSON.stringify(batch.entries.find((item) => item.id === entry.id)?.receipt)
      )
        throw new Error("receipt_changed");
    }
    state.held.push({
      id: batch.localId,
      heldAt: new Date().toISOString(),
      state: "held",
      original: snapshot,
      batch: snapshot,
    });
    state.active = null;
    this.write(state);
  }
}
