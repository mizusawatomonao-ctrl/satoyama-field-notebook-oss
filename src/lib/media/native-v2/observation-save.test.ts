import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ObservationMediaSave, type SaveDependencies } from "./observation-save";
import type { Intent, Reservation, Receipt, UploadResult } from "./contract";
import { ObservationSaveStore } from "./observation-save-store";

function fixture() {
  const observationId = randomUUID();
  let saved: string | null = null;
  let active = true;
  let lose = false;
  const journal = {
    read: () => saved,
    write: (value: string | null) => {
      saved = value;
    },
  };
  const reservations = new Map<string, Reservation>();
  const receipts = new Map<string, Receipt>();
  const uploads = vi.fn(async () => ({ error: null }));
  const assertCurrent = () => {
    if (!active) throw new Error("stale binding");
  };
  const calls = vi.fn(async (input: unknown): Promise<UploadResult> => {
    const i = input as Intent & { action: string; reservationId: string };
    if (i.action === "reserve") {
      const reservation: Reservation = {
        id: randomUUID(),
        operation_id: i.operationId,
        observation_id: i.observationId,
        storage_bucket: "v2-media",
        storage_path: randomUUID(),
        expected_size_bytes: i.size,
        expected_mime_type: i.mime,
        expected_sha256: i.sha256,
        expires_at: "2099-01-01T00:00:00Z",
        state: "reserved",
      };
      reservations.set(reservation.id, reservation);
      return { status: "reserved", reservation };
    }
    const r = reservations.get(i.reservationId)!;
    if (receipts.has(r.id)) return { status: "finalized", receipt: receipts.get(r.id)! };
    if (i.action === "reconcile") return { status: "missing", reservation: r };
    if (lose && reservations.size === 2) return { status: "uncertain" };
    const receipt: Receipt = {
      id: randomUUID(),
      reservation_id: r.id,
      operation_id: r.operation_id,
      media_asset_id: randomUUID(),
      verified_size_bytes: r.expected_size_bytes,
      verified_mime_type: r.expected_mime_type,
      verified_sha256: r.expected_sha256,
      finalized_at: new Date().toISOString(),
    };
    receipts.set(r.id, receipt);
    return { status: "finalized", receipt };
  });
  const deps: SaveDependencies = {
    assertCurrent,
    ensureObservation: vi.fn(async () => {}),
    syncObservation: vi.fn(async () => observationId),
    withMedia: async (work) => {
      assertCurrent();
      await work({
        assertCurrent,
        call: calls,
        storage: { from: () => ({ upload: uploads }) } as unknown as SupabaseClient["storage"],
      });
    },
  };
  const save = new ObservationMediaSave(() => {}, journal);
  const files = [1, 2].map((n) => ({
    id: randomUUID(),
    file: new File([`original ${n}`], `${n}.jpg`, { type: "image/jpeg" }),
  }));
  return {
    save,
    files,
    deps,
    calls,
    uploads,
    journal,
    observationId,
    reservations,
    expire: () => {
      active = false;
    },
    lose: (value: boolean) => {
      lose = value;
    },
  };
}
describe("single observation with native originals", () => {
  function holdFixture() {
    const records = new Map<string, string>();
    let active = true;
    const storage = {
      getItem: (key: string) => records.get(key) ?? null,
      setItem: (key: string, value: string) => {
        records.set(key, value);
      },
      removeItem: (key: string) => {
        records.delete(key);
      },
    };
    const survey = randomUUID();
    const binding = "installation:context:participant:binding:3:permanent";
    const assertCurrent = () => {
      if (!active) throw new Error("stale binding");
    };
    const store = new ObservationSaveStore(storage, binding, survey, assertCurrent);
    return {
      storage,
      records,
      store,
      binding,
      survey,
      assertCurrent,
      expire: () => {
        active = false;
      },
    };
  }
  it("atomically holds partial originals and continues successive observations with distinct IDs, restoring the original operation", async () => {
    const h = holdFixture();
    const f = fixture();
    const first = new ObservationMediaSave(() => {}, h.store.journal());
    f.lose(true);
    await first.run(f.files, f.deps);
    const original = structuredClone(first.batch!);
    const oldOperation = first.operations.get(f.files[1].id)!.intent!.operationId;
    const legacy = h.storage.getItem(h.store.legacyKey);
    first.hold((raw) => h.store.hold(raw), h.assertCurrent);
    expect(h.store.journal().read()).toBeNull();
    expect(h.storage.getItem(h.store.legacyKey)).toBe(legacy);
    expect(h.store.list()).toHaveLength(1);
    expect(JSON.parse(h.store.list()[0].original)).toEqual(original);
    expect(first.operations.get(f.files[1].id)!.file).toBeUndefined();
    const parents = new Set([original.localId, original.observationId]);
    f.lose(false);
    const operations = new Set([oldOperation]);
    for (let i = 0; i < 3; i++) {
      const next = new ObservationMediaSave(() => {}, h.store.journal());
      const server = randomUUID();
      await next.run(f.files, { ...f.deps, syncObservation: async () => server });
      expect(next.completed).toBe(2);
      expect(parents.has(next.batch!.localId)).toBe(false);
      expect(parents.has(next.batch!.observationId)).toBe(false);
      parents.add(next.batch!.localId);
      parents.add(server);
      for (const operation of next.operations.values()) {
        expect(operation.observationId).toBe(server);
        expect(operations.has(operation.intent!.operationId)).toBe(false);
        operations.add(operation.intent!.operationId);
      }
      next.reset();
    }
    const recovered = new ObservationMediaSave(() => {}, h.store.journal(original.localId));
    expect(recovered.batch).toEqual(original);
    expect(recovered.completed).toBe(0);
    expect(recovered.operations.get(f.files[1].id)!.intent!.operationId).toBe(oldOperation);
    expect(await recovered.reselect(f.files[1].id, f.files[1].file, h.assertCurrent)).toBe(true);
    await Promise.all([recovered.run([f.files[1]], f.deps), recovered.run([f.files[1]], f.deps)]);
    expect(recovered.completed).toBe(2);
    expect(h.store.list()[0].original).toBe(JSON.stringify(original));
    expect(h.store.journal().read()).toBeNull();
    expect(() => recovered.reset()).toThrow("held_record_retained");
    expect(h.store.list()).toHaveLength(1);
  });
  it.each(["quota", "silent-write", "readback"])(
    "does not release unresolved File handles on hold %s failure",
    async (failure) => {
      const h = holdFixture();
      const f = fixture();
      const first = new ObservationMediaSave(() => {}, h.store.journal());
      f.lose(true);
      await first.run(f.files, f.deps);
      const original = JSON.stringify(first.batch);
      const write = h.storage.setItem;
      let failRead = false;
      const read = h.storage.getItem;
      h.storage.getItem = (key) => {
        if (failRead && key === h.store.key) {
          failRead = false;
          throw new Error("readback");
        }
        return read(key);
      };
      h.storage.setItem = (key, value) => {
        if (key === h.store.key) {
          if (failure === "quota") throw new DOMException("full", "QuotaExceededError");
          if (failure === "silent-write") return;
          failRead = true;
        }
        write(key, value);
      };
      expect(() => first.hold((raw) => h.store.hold(raw), h.assertCurrent)).toThrow();
      expect(first.operations.get(f.files[1].id)!.file).toBe(f.files[1].file);
      expect(JSON.stringify(first.batch)).toBe(original);
      h.storage.setItem = write;
      // Whether the atomic write committed or not, reload has exactly one source.
      const held = h.store.list();
      expect(held.length + Number(h.store.journal().read() !== null)).toBe(1);
      first.hold((raw) => h.store.hold(raw), h.assertCurrent);
      expect(h.store.list()).toHaveLength(1);
      expect(h.store.journal().read()).toBeNull();
    },
  );
  it("holds twice without duplicates, retains multiple independent records, and rejects stale writers", async () => {
    const h = holdFixture();
    const f = fixture();
    f.deps.syncObservation = async () => null;
    const first = new ObservationMediaSave(() => {}, h.store.journal());
    await first.run(f.files, f.deps);
    const snapshot = JSON.stringify(first.batch);
    const stale = h.store.journal();
    first.hold((raw) => h.store.hold(raw), h.assertCurrent);
    h.store.hold(snapshot);
    expect(() => stale.write(snapshot)).toThrow("recovery_changed");
    const next = new ObservationMediaSave(() => {}, h.store.journal());
    await next.run([f.files[0]], f.deps);
    h.store.hold(snapshot);
    expect(h.store.journal().read()).toBe(JSON.stringify(next.batch));
    next.hold((raw) => h.store.hold(raw), h.assertCurrent);
    expect(h.store.list()).toHaveLength(2);
    expect(h.store.list()[0].original).toBe(snapshot);
    expect(JSON.parse(h.store.list()[1].batch).observationId).toBeNull();
    const retry = new ObservationMediaSave(() => {}, h.store.journal(first.batch!.localId));
    f.deps.syncObservation = async () => f.observationId;
    await retry.run([f.files[0]], f.deps);
    expect(retry.batch!.localId).toBe(first.batch!.localId);
    expect(retry.completed).toBe(1);
    expect(h.store.list()).toHaveLength(2);
  });
  it("never discloses held records across auth, complete binding or Survey changes", async () => {
    const h = holdFixture();
    const f = fixture();
    f.deps.syncObservation = async () => null;
    const save = new ObservationMediaSave(() => {}, h.store.journal());
    await save.run(f.files, f.deps);
    save.hold((raw) => h.store.hold(raw), h.assertCurrent);
    const otherBinding = new ObservationSaveStore(
      h.storage,
      h.binding + ":new-epoch",
      h.survey,
      () => {},
    );
    const otherSurvey = new ObservationSaveStore(h.storage, h.binding, randomUUID(), () => {});
    expect(otherBinding.list()).toEqual([]);
    expect(otherSurvey.list()).toEqual([]);
    h.storage.setItem(otherBinding.key, h.storage.getItem(h.store.key)!);
    expect(() => otherBinding.list()).toThrow("recovery_scope_mismatch");
    h.expire();
    expect(() => h.store.list()).toThrow("stale binding");
    expect(() => h.store.journal(save.batch!.localId)).toThrow("stale binding");
  });
  it("refuses changed active evidence, conflicting duplicate snapshots and mismatched readback without replacing existing records", async () => {
    const h = holdFixture();
    const f = fixture();
    f.lose(true);
    const save = new ObservationMediaSave(() => {}, h.store.journal());
    await save.run(f.files, f.deps);
    const snapshot = JSON.stringify(save.batch);
    const changed = structuredClone(save.batch!);
    changed.entries[1].name = "another.jpg";
    expect(() => h.store.hold(JSON.stringify(changed))).toThrow("active_operation_changed");
    expect(h.store.journal().read()).toBe(snapshot);
    save.hold((raw) => h.store.hold(raw), h.assertCurrent);
    const original = h.storage.getItem(h.store.key);
    expect(() => h.store.hold(JSON.stringify(changed))).toThrow("held_record_conflict");
    expect(h.storage.getItem(h.store.key)).toBe(original);
    const corruptRead = h.storage.getItem;
    let afterWrite = false;
    const write = h.storage.setItem;
    h.storage.setItem = (key, value) => {
      write(key, value);
      afterWrite = true;
    };
    h.storage.getItem = (key) =>
      afterWrite && key === h.store.key ? "different readback" : corruptRead(key);
    expect(() => h.store.hold(snapshot)).toThrow("hold_write_unverified");
    expect(h.records.get(h.store.key)).toBe(original);
  });
  it("retains the legacy MP4/JPEG mismatch and receipt without inventing an original anchor", async () => {
    const h = holdFixture();
    const f = fixture();
    await f.save.run([f.files[0]], f.deps);
    const raw = JSON.parse(f.journal.read()!);
    delete raw.entries[0].original;
    raw.entries[0].name = "old.mp4";
    h.storage.setItem(h.store.legacyKey, JSON.stringify(raw));
    const save = new ObservationMediaSave(() => {}, h.store.journal());
    await save.run([], f.deps);
    save.hold((snapshot) => h.store.hold(snapshot), h.assertCurrent);
    const recovered = new ObservationMediaSave(() => {}, h.store.journal(raw.localId));
    await recovered.run([], f.deps);
    expect(recovered.completed).toBe(0);
    expect(recovered.batch!.entries[0].original).toBeUndefined();
    expect(recovered.batch!.entries[0].receipt!.verified_mime_type).toBe("image/jpeg");
    expect(
      await recovered.reselect(
        raw.entries[0].id,
        new File(["other"], "old.mp4", { type: "video/mp4" }),
        h.assertCurrent,
      ),
    ).toBe(false);
    expect(recovered.unresolved).toBe(true);
    expect(f.uploads).toHaveBeenCalledTimes(1);
  });
  it("refuses to replace a mismatching original reservation on restoration", async () => {
    const f = fixture();
    await f.save.run([f.files[0]], f.deps);
    const raw = JSON.parse(f.journal.read()!);
    const operation = JSON.parse(raw.entries[0].journal);
    operation.reservation.operation_id = randomUUID();
    raw.entries[0].journal = JSON.stringify(operation);
    f.journal.write(JSON.stringify(raw));
    f.calls.mockClear();
    const restored = new ObservationMediaSave(() => {}, f.journal);
    await restored.run(f.files, f.deps);
    expect(restored.completed).toBe(0);
    expect(restored.unresolved).toBe(true);
    expect(f.calls).not.toHaveBeenCalled();
    expect(f.journal.read()).toBe(JSON.stringify(raw));
  });
  it.each([
    "operation_id",
    "reservation_id",
    "verified_sha256",
    "verified_mime_type",
    "verified_size_bytes",
  ])("retains a mismatched recorded receipt (%s) and refuses new requests", async (field) => {
    const h = holdFixture();
    const f = fixture();
    await f.save.run([f.files[0]], f.deps);
    const raw = JSON.parse(f.journal.read()!);
    raw.entries[0].receipt[field] =
      field === "verified_sha256"
        ? "f".repeat(64)
        : field === "verified_mime_type"
          ? "video/mp4"
          : field === "verified_size_bytes"
            ? 123
            : randomUUID();
    const snapshot = JSON.stringify(raw);
    h.storage.setItem(h.store.legacyKey, snapshot);
    const restored = new ObservationMediaSave(() => {}, h.store.journal());
    f.calls.mockClear();
    await restored.run([], f.deps);
    expect(f.calls).not.toHaveBeenCalled();
    expect(restored.unresolved).toBe(true);
    expect(restored.recordedCorrespondenceVerified(raw.entries[0].id)).toBe(false);
    expect(restored.batch!.entries[0].receipt).toEqual(raw.entries[0].receipt);
    restored.hold((value) => h.store.hold(value), h.assertCurrent);
    expect(h.store.list()[0].original).toBe(snapshot);
  });
  it("preserves a legacy JPEG receipt without declaring its old MP4-labelled original saved", async () => {
    const f = fixture();
    await f.save.run([f.files[0]], f.deps);
    const raw = JSON.parse(f.journal.read()!);
    delete raw.entries[0].original;
    raw.entries[0].name = "1000021179.mp4";
    f.journal.write(JSON.stringify(raw));
    const restored = new ObservationMediaSave(() => {}, f.journal);
    await restored.run([], f.deps);
    const op = restored.operations.get(raw.entries[0].id)!;
    expect(op.state.receipt?.verified_mime_type).toBe("image/jpeg");
    expect(op.state.phase).toBe("finalized");
    expect(restored.completed).toBe(0);
    expect(restored.unresolved).toBe(true);
    expect(restored.entryFinalized(raw.entries[0].id)).toBe(false);
    restored.reset();
    expect(restored.batch).not.toBeNull();
    expect(f.uploads).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.journal.read()!).entries[0].name).toBe("1000021179.mp4");
  });
  it.each([["image/jpeg"], ["video/mp4"], ["image/jpeg", "video/mp4"]])(
    "keeps selected original MIME, filename, operation and receipt aligned: %j",
    async (...mimes) => {
      const f = fixture();
      const selected = mimes.map((mime, i) => ({
        id: randomUUID(),
        file: new File([`bytes ${i}`], mime.startsWith("video") ? "clip.mp4" : "photo.jpg", {
          type: mime,
        }),
      }));
      await f.save.run(selected, f.deps);
      expect(f.save.completed).toBe(selected.length);
      for (const [i, entry] of f.save.batch!.entries.entries()) {
        const op = f.save.operations.get(entry.id)!;
        expect(entry.name).toBe(selected[i].file.name);
        expect(entry.original?.mime).toBe(mimes[i]);
        expect(op.intent?.mime).toBe(mimes[i]);
        expect(op.state.receipt?.verified_mime_type).toBe(mimes[i]);
        expect(op.state.receipt?.operation_id).toBe(op.intent?.operationId);
        expect(op.state.receipt?.verified_sha256).toBe(entry.original?.sha256);
      }
    },
  );
  it("anchors bytes before a delayed parent, allowing exact no-intent recovery but refusing another original", async () => {
    const f = fixture();
    f.deps.syncObservation = vi.fn(async () => null);
    await f.save.run([f.files[0]], f.deps);
    const restored = new ObservationMediaSave(() => {}, f.journal);
    f.deps.syncObservation = vi.fn(async () => f.observationId);
    const wrong = new File(["different original"], f.files[0].file.name, { type: "image/jpeg" });
    await restored.run([{ id: f.files[0].id, file: wrong }], f.deps);
    expect(f.calls).not.toHaveBeenCalled();
    expect(restored.unresolved).toBe(true);
    expect(await restored.reselect(f.files[0].id, f.files[0].file, f.deps.assertCurrent)).toBe(
      true,
    );
    await restored.run([f.files[0]], f.deps);
    expect(restored.completed).toBe(1);
  });
  it("does not treat matching metadata as identity after reload without an initial digest or intent", async () => {
    const f = fixture();
    const source = f.files[0].file;
    vi.spyOn(source, "arrayBuffer").mockRejectedValue(
      new DOMException("expired", "NotReadableError"),
    );
    await f.save.run([f.files[0]], f.deps);
    const restored = new ObservationMediaSave(() => {}, f.journal);
    const sameMetadata = new File(["X".repeat(source.size)], source.name, { type: source.type });
    expect(sameMetadata.size).toBe(source.size);
    await restored.run([{ id: f.files[0].id, file: sameMetadata }], f.deps);
    expect(restored.completed).toBe(0);
    expect(restored.unresolved).toBe(true);
    expect(f.calls).not.toHaveBeenCalled();
  });
  it("fails before Queue/network if the initial digest journal cannot be persisted", async () => {
    const f = fixture();
    const write = f.journal.write;
    f.journal.write = (value) => {
      if (value?.includes('"sha256"')) throw new Error("quota");
      write(value);
    };
    await expect(f.save.run(f.files, f.deps)).rejects.toThrow("quota");
    expect(f.deps.ensureObservation).not.toHaveBeenCalled();
    expect(f.calls).not.toHaveBeenCalled();
  });
  it("P0: an unreadable MP4 without intent cannot become a JPEG receipt under the MP4 name", async () => {
    const f = fixture();
    const video = new File(["unreadable video"], "1000021179.mp4", { type: "video/mp4" });
    vi.spyOn(video, "arrayBuffer").mockRejectedValue(
      new DOMException("permission lost", "NotReadableError"),
    );
    f.files[1].file = video;
    await f.save.run(f.files, f.deps);
    const entry = f.save.batch!.entries[1];
    expect(f.save.completed).toBe(1); // The correctly saved JPEG remains successful.
    expect(f.save.operations.get(entry.id)!.intent).toBeUndefined();
    f.files[1].file = new File(["different JPEG"], "correct.jpg", { type: "image/jpeg" });
    await f.save.run(f.files, f.deps);
    expect(f.save.completed).toBe(1);
    expect(f.save.unresolved).toBe(true);
    expect(entry.name).toBe("1000021179.mp4");
    expect(f.uploads).toHaveBeenCalledTimes(1);
    expect(f.save.operations.get(entry.id)!.state.receipt).toBeUndefined();
  });
  it("optional derived-image failures cannot change a receipt or clear pending associations", async () => {
    const f = fixture();
    f.deps.onFinalized = () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
    f.lose(true);
    await f.save.run(f.files, f.deps);
    const id = f.save.batch!.localId;
    expect(f.save.completed).toBe(1);
    expect(f.save.outcome).toBe("uncertain");
    f.save.reset();
    expect(f.save.batch!.localId).toBe(id);
    expect([...f.save.operations.values()][1].file).toBe(f.files[1].file);
    f.lose(false);
    await f.save.run(f.files, f.deps);
    expect(f.save.outcome).toBe("all_saved");
  });
  it("refusal outranks uncertainty and unattempted files cannot be settled", async () => {
    const f = fixture();
    f.lose(true);
    await f.save.run(f.files, f.deps);
    const [first, second] = [...f.save.operations.values()];
    first.state = { phase: "unavailable" };
    expect(f.save.outcome).toBe("refused");
    first.state = { phase: "selected" };
    expect(f.save.outcome).toBe("uncertain");
    second.state = { phase: "selected" };
    expect(f.save.outcome).toBe("observation_only");
    expect(f.save.unresolved).toBe(true);
    first.state = { phase: "finalized" };
    expect(f.save.completed).toBe(0);
  });
  it("syncs one canonical parent before media, supports multiple originals and receipt-only completion", async () => {
    const f = fixture();
    let parentSynced = false;
    f.deps.syncObservation = vi.fn(async () => {
      parentSynced = true;
      return f.observationId;
    });
    const call = f.calls.getMockImplementation()!;
    f.calls.mockImplementation(async (input) => {
      expect(parentSynced).toBe(true);
      return call(input);
    });
    await f.save.run(f.files, f.deps);
    expect(f.deps.ensureObservation).toHaveBeenCalledTimes(1);
    expect(f.save.completed).toBe(2);
    expect(f.save.unresolved).toBe(false);
    expect(f.uploads).toHaveBeenCalledTimes(2);
  });
  it("keeps parent and originals when observation sync is unconfirmed; retry does not create another local ID", async () => {
    const f = fixture();
    f.deps.syncObservation = vi.fn(async () => null);
    await f.save.run(f.files, f.deps);
    const id = f.save.batch!.localId;
    expect(f.calls).not.toHaveBeenCalled();
    expect(f.save.observationSaved).toBe(false);
    f.deps.syncObservation = vi.fn(async () => f.observationId);
    await f.save.run(f.files, f.deps);
    expect(f.save.batch!.localId).toBe(id);
    expect(f.deps.ensureObservation).toHaveBeenNthCalledWith(1, id);
    expect(f.deps.ensureObservation).toHaveBeenNthCalledWith(2, id);
  });
  it("separates partial and unknown results; only retries unfinished operation", async () => {
    const f = fixture();
    f.lose(true);
    await f.save.run(f.files, f.deps);
    expect(f.save.completed).toBe(1);
    expect(f.save.unresolved).toBe(true);
    const pending = [...f.save.operations.values()][1];
    const id = pending.intent!.operationId;
    expect(pending.state.phase).toBe("uncertain");
    expect(pending.file).toBe(f.files[1].file);
    f.lose(false);
    await f.save.run(f.files, f.deps);
    expect(f.save.completed).toBe(2);
    expect(pending.intent!.operationId).toBe(id);
    expect(
      f.calls.mock.calls.filter(([i]) => (i as { action: string }).action === "reserve"),
    ).toHaveLength(2);
  });
  it("reconciles prior operations after reload, without trusting serialized success or needing another upload", async () => {
    const f = fixture();
    await f.save.run(f.files, f.deps);
    const restored = new ObservationMediaSave(() => {}, f.journal);
    expect(restored.completed).toBe(0);
    expect(restored.unresolved).toBe(true);
    await restored.run([], f.deps);
    expect(restored.completed).toBe(2);
    expect(f.uploads).toHaveBeenCalledTimes(2);
    expect(f.deps.ensureObservation).toHaveBeenCalledTimes(1);
  });
  it("rejects concurrent saves and refuses all media after auth loss", async () => {
    const f = fixture();
    let release!: () => void;
    f.deps.ensureObservation = vi.fn(
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const first = f.save.run(f.files, f.deps);
    await f.save.run(f.files, f.deps);
    await vi.waitFor(() => expect(f.deps.ensureObservation).toHaveBeenCalledTimes(1));
    f.expire();
    release();
    await expect(first).rejects.toThrow("stale binding");
    expect(f.calls).not.toHaveBeenCalled();
    expect(f.save.unresolved).toBe(true);
  });
  it("does not begin R3 when the recovered Queue parent is missing or different", async () => {
    const f = fixture();
    await f.save.run(f.files, f.deps);
    f.calls.mockClear();
    const restored = new ObservationMediaSave(() => {}, f.journal);
    f.deps.syncObservation = vi.fn(async () => randomUUID());
    await restored.run([], f.deps);
    expect(f.calls).not.toHaveBeenCalled();
    expect(restored.observationSaved).toBe(false);
  });
  it("fails before any Queue/network mutation if operation journal cannot be written", async () => {
    const f = fixture();
    const save = new ObservationMediaSave(() => {}, {
      read: () => null,
      write: () => {
        throw new Error("quota");
      },
    });
    await expect(save.run(f.files, f.deps)).rejects.toThrow("quota");
    expect(f.deps.ensureObservation).not.toHaveBeenCalled();
    expect(f.calls).not.toHaveBeenCalled();
  });
  it("supports a photo-free observation and explicit reset for the next one", async () => {
    const f = fixture();
    await f.save.run([], f.deps);
    expect(f.save.observationSaved).toBe(true);
    expect(f.save.unresolved).toBe(false);
    expect(f.calls).not.toHaveBeenCalled();
    f.save.reset();
    expect(f.save.batch).toBeNull();
    expect(f.journal.read()).toBeNull();
    expect(f.save.recovered).toBe(false);
  });
  it("cannot discard a partially completed batch", async () => {
    const f = fixture();
    f.lose(true);
    await f.save.run(f.files, f.deps);
    const id = f.save.batch!.localId;
    f.save.reset();
    expect(f.save.batch!.localId).toBe(id);
  });
});
