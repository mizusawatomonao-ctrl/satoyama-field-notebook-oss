import Dexie, { type Table } from "dexie";

export const DERIVATIVE_CACHE_LIMITS = {
  bytes: 12 * 1024 * 1024,
  entries: 64,
  imageBytes: 2 * 1024 * 1024,
  lifetime: 24 * 60 * 60 * 1000,
};
export type DerivativeKind = "thumbnail" | "poster" | "preview" | "owner_preview";
export type CacheSelection = {
  scope: string;
  media: string;
  observation: string;
  kind: DerivativeKind;
  version: number;
  accept: string;
};
export type CachedDerivative = CacheSelection & {
  key: string;
  lookup: string;
  blob: Blob;
  mime: string;
  size: number;
  sha256: string;
  etag: string;
  expires: number;
  used: number;
};
type Fence = { key: string; scope: string; epoch: string; blocked: boolean; used: number };
export type CacheLease = {
  scope: string;
  media: string;
  root: string;
  target: string;
  blocked: boolean;
};
const rootKey = (scope: string) => JSON.stringify([scope]);
const targetKey = (scope: string, media: string) => JSON.stringify([scope, media]);
export const derivativeLookup = (s: CacheSelection) =>
  JSON.stringify([s.scope, s.observation, s.media, s.kind, s.version, s.accept]);

/** Separate, disposable display DB. Never upgrades or opens the Vault/Queue DB. */
export class DerivativeCacheStore extends Dexie {
  entries!: Table<CachedDerivative, string>;
  fences!: Table<Fence, string>;
  constructor(
    name = "satoyama-synced-derivatives-v1",
    readonly limits = DERIVATIVE_CACHE_LIMITS,
  ) {
    super(name);
    this.version(1).stores({ entries: "key,lookup,scope,expires,used", fences: "key,scope,used" });
  }
  private async trimFences(keep: string[]) {
    const controls = await this.fences.orderBy("used").toArray();
    await this.fences.bulkDelete(
      controls
        .filter(
          (f, i) =>
            !keep.includes(f.key) &&
            (f.used <= Date.now() - this.limits.lifetime || i < controls.length - 256),
        )
        .map((f) => f.key),
    );
  }
  async begin(scope: string, media: string): Promise<CacheLease> {
    return this.transaction("rw", this.fences, async () => {
      const values: Fence[] = [];
      for (const key of [rootKey(scope), targetKey(scope, media)]) {
        const old = await this.fences.get(key);
        const row = old ?? { key, scope, epoch: crypto.randomUUID(), blocked: false, used: 0 };
        row.used = Date.now();
        await this.fences.put(row);
        values.push(row);
      }
      await this.trimFences(values.map((row) => row.key));
      return {
        scope,
        media,
        root: values[0].epoch,
        target: values[1].epoch,
        blocked: values[1].blocked,
      };
    });
  }
  private async matches(lease: CacheLease) {
    const [root, target] = await this.fences.bulkGet([
      rootKey(lease.scope),
      targetKey(lease.scope, lease.media),
    ]);
    return root?.epoch === lease.root && target?.epoch === lease.target && !target.blocked;
  }
  current(lease: CacheLease) {
    return this.transaction("r", this.fences, () => this.matches(lease));
  }
  async read(selection: CacheSelection, lease: CacheLease) {
    return this.transaction("r", this.entries, this.fences, async () => {
      if (!(await this.matches(lease))) return undefined;
      return this.entries.where("lookup").equals(derivativeLookup(selection)).first();
    });
  }
  async retained(entry: CachedDerivative, lease: CacheLease) {
    return this.transaction("r", this.entries, this.fences, async () => {
      if (!(await this.matches(lease))) return undefined;
      return this.entries.get(entry.key);
    });
  }
  async candidates(scope: string, observations: Set<string>) {
    return this.transaction("r", this.entries, this.fences, async () => {
      const root = await this.fences.get(rootKey(scope));
      if (!root) return [];
      const entries = await this.entries
        .where("scope")
        .equals(scope)
        .and(
          (entry) =>
            observations.has(entry.observation) &&
            entry.accept === "*/*" &&
            entry.expires > Date.now(),
        )
        .toArray();
      const targets = await this.fences.bulkGet(
        entries.map((entry) => targetKey(scope, entry.media)),
      );
      return entries.flatMap((entry, index) => {
        const target = targets[index];
        return !target || target.blocked
          ? []
          : [
              {
                entry,
                lease: {
                  scope,
                  media: entry.media,
                  root: root.epoch,
                  target: target.epoch,
                  blocked: false,
                },
              },
            ];
      });
    });
  }
  async touch(entry: CachedDerivative, lease: CacheLease) {
    await this.transaction("rw", this.entries, this.fences, async () => {
      if (!(await this.matches(lease))) return;
      const row = await this.entries.get(entry.key);
      if (row?.etag === entry.etag && row.sha256 === entry.sha256)
        await this.entries.update(entry.key, { used: Date.now() });
    });
  }
  async save(entry: CachedDerivative, lease: CacheLease, current: () => boolean) {
    return this.transaction("rw", this.entries, this.fences, async () => {
      if (!current() || !(await this.matches(lease))) return false;
      await this.entries.where("expires").belowOrEqual(Date.now()).delete();
      await this.entries.where("lookup").equals(entry.lookup).delete();
      const all = await this.entries.orderBy("used").toArray();
      const rows = all.filter(
        (row) =>
          row.blob instanceof Blob &&
          Number.isSafeInteger(row.size) &&
          row.size === row.blob.size &&
          row.size > 0 &&
          row.size <= this.limits.imageBytes &&
          Number.isFinite(row.expires),
      );
      await this.entries.bulkDelete(all.filter((row) => !rows.includes(row)).map((row) => row.key));
      let bytes = rows.reduce((n, row) => n + row.size, 0);
      while (
        rows.length &&
        (rows.length >= this.limits.entries || bytes + entry.size > this.limits.bytes)
      ) {
        const oldest = rows.shift()!;
        bytes -= oldest.size;
        await this.entries.delete(oldest.key);
      }
      if (!current() || entry.size > this.limits.imageBytes || entry.size > this.limits.bytes)
        return false;
      await this.entries.put(entry);
      // Old controls are disposable too. Missing/recreated epochs reject old writers.
      await this.trimFences([rootKey(lease.scope), targetKey(lease.scope, lease.media)]);
      return true;
    });
  }
  async invalidate(scope: string, media: string, blocked: boolean) {
    await this.transaction("rw", this.entries, this.fences, async () => {
      await this.entries
        .where("scope")
        .equals(scope)
        .and((e) => e.media === media)
        .delete();
      await this.fences.put({
        key: targetKey(scope, media),
        scope,
        epoch: crypto.randomUUID(),
        blocked,
        used: Date.now(),
      });
      await this.trimFences([rootKey(scope), targetKey(scope, media)]);
    });
  }
  async clearScope(scope: string) {
    await this.transaction("rw", this.entries, this.fences, async () => {
      await this.entries.where("scope").equals(scope).delete();
      await this.fences.where("scope").equals(scope).delete();
      await this.fences.put({
        key: rootKey(scope),
        scope,
        epoch: crypto.randomUUID(),
        blocked: false,
        used: Date.now(),
      });
    });
  }
  async clearAll() {
    await this.transaction("rw", this.entries, this.fences, async () => {
      await this.entries.clear();
      await this.fences.clear();
    });
  }
  async activate(scope: string) {
    await this.transaction("rw", this.entries, this.fences, async () => {
      await this.entries.filter((e) => e.scope !== scope || e.expires <= Date.now()).delete();
      await this.fences
        .filter((f) => f.scope !== scope || f.used <= Date.now() - this.limits.lifetime)
        .delete();
    });
  }
}
