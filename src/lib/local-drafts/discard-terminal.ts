import type { DBCore, DBCoreTransaction, Dexie } from "dexie";
import { z } from "zod";
import type { ActiveNamespace, FieldQueueDb } from "@/lib/queue/db";

/** Non-secret, content-free provenance. No filename, form, GPS, EXIF or credential. */
export interface ObservationDiscard extends ActiveNamespace {
  id: string;
  version: 1;
  operation_id: string;
  draft_id: string;
  observation_local_id: string;
  phase: "prepared" | "committed";
  snapshot_sha256: string;
  blocked_keys: string[];
  links: { id: string; original_key: string; selected_at: number; detached_at: number | null }[];
  originals: {
    id: string;
    sha256: string;
    size: number;
    mime: string;
    received_at: number;
    received_via: string;
  }[];
  capture_operation_id: string | null;
  capture_committed_at: number | null;
  intent: "owner-explicit-irreversible-discard-v01";
  prepared_at: number;
  committed_at: number | null;
}

const prefix = (n: ActiveNamespace) =>
  `${n.installation_id}:${n.auth_context_id}:${n.participant_id}:`;
const fail = (): never => {
  throw new Error("local_observation_discard_integrity");
};
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function validateDiscard(row: ObservationDiscard) {
  if (
    row.version !== 1 ||
    row.auth_kind !== "permanent" ||
    ![
      row.installation_id,
      row.auth_context_id,
      row.participant_id,
      row.binding_id,
      row.operation_id,
      row.draft_id,
      row.observation_local_id,
    ].every((v) => z.uuid().safeParse(v).success) ||
    !Number.isSafeInteger(row.binding_epoch) ||
    row.binding_epoch < 1 ||
    row.id !== prefix(row) + row.draft_id ||
    row.draft_id === row.observation_local_id ||
    !hash(row.snapshot_sha256) ||
    row.intent !== "owner-explicit-irreversible-discard-v01" ||
    !Number.isSafeInteger(row.prepared_at) ||
    !["prepared", "committed"].includes(row.phase) ||
    (row.phase === "committed"
      ? !Number.isSafeInteger(row.committed_at)
      : row.committed_at !== null) ||
    !Array.isArray(row.links) ||
    !Array.isArray(row.originals) ||
    !Array.isArray(row.blocked_keys)
  )
    fail();
  const expected = [
    row.id,
    prefix(row) + row.observation_local_id,
    ...row.links.map((l) => l.id),
    ...row.originals.map((o) => o.id),
  ];
  if (
    new Set(expected).size !== expected.length ||
    new Set(row.blocked_keys).size !== row.blocked_keys.length ||
    expected.length !== row.blocked_keys.length ||
    expected.some((k) => !row.blocked_keys.includes(k)) ||
    row.blocked_keys.some(
      (k) => !k.startsWith(prefix(row)) || !z.uuid().safeParse(k.slice(prefix(row).length)).success,
    ) ||
    row.originals.some(
      (o) =>
        !hash(o.sha256) ||
        !Number.isSafeInteger(o.size) ||
        o.size <= 0 ||
        typeof o.mime !== "string" ||
        !Number.isSafeInteger(o.received_at) ||
        !["capture_input", "file_picker"].includes(o.received_via),
    ) ||
    row.links.some(
      (l) =>
        !row.originals.some((o) => o.id === l.original_key) ||
        !Number.isSafeInteger(l.selected_at) ||
        (l.detached_at !== null && !Number.isSafeInteger(l.detached_at)),
    ) ||
    (row.capture_operation_id === null
      ? row.capture_committed_at !== null
      : !z.uuid().safeParse(row.capture_operation_id).success ||
        !Number.isSafeInteger(row.capture_committed_at))
  )
    fail();
}

// Only the atomic discard transaction may delete fenced records. The permit
// never allows add/put/update, including delayed writer metadata updates.
const deletePermits = new WeakMap<DBCoreTransaction, ReadonlySet<string>>();
export function permitDiscardDeletes(transaction: DBCoreTransaction, keys: string[]) {
  deletePermits.set(transaction, new Set(keys));
}

/** Every current writer, including single-table implicit transactions, shares
 * this low-level fence. The terminal store is added to the SAME native IDB
 * transaction; its read serializes with preparation/commit in other tabs.
 * This middleware does not retrofit already distributed v6 JavaScript. */
export function installDiscardFence(db: Dexie) {
  db.use({
    stack: "dbcore",
    name: "observation-discard-fence",
    create(core: DBCore) {
      if (!core.schema.tables.some((t) => t.name === "observation_discards")) return core;
      const terminals = core.table("observation_discards");
      return {
        ...core,
        transaction(stores, mode, options) {
          return core.transaction(
            mode === "readwrite" ? [...new Set([...stores, "observation_discards"])] : stores,
            mode,
            options,
          );
        },
        table(name) {
          const table = core.table(name);
          if (name === "observation_discards") return table;
          return {
            ...table,
            async mutate(req) {
              const rows = (
                await terminals.query({
                  trans: req.trans,
                  values: true,
                  query: {
                    index: terminals.schema.primaryKey,
                    range: { type: 3, lower: undefined, upper: undefined },
                  },
                })
              ).result as ObservationDiscard[];
              if (!rows.length) return table.mutate(req);
              for (const row of rows) validateDiscard(row);
              const blocked = new Set(rows.flatMap((r) => r.blocked_keys));
              const keys = req.type === "deleteRange" ? [] : (req.keys ?? []);
              if (
                req.type === "delete" &&
                keys.every((k) => deletePermits.get(req.trans)?.has(String(k)))
              )
                return table.mutate(req);
              if (keys.some((k) => blocked.has(String(k)))) fail();
              const values =
                req.type === "deleteRange"
                  ? (
                      await table.query({
                        trans: req.trans,
                        values: true,
                        query: { index: table.schema.primaryKey, range: req.range },
                      })
                    ).result
                  : req.type === "delete"
                    ? await table.getMany({ trans: req.trans, keys })
                    : req.values;
              {
                for (const value of values.filter(Boolean)) {
                  const n = value as ActiveNamespace;
                  const p = prefix(n);
                  const strings: string[] = [];
                  const visit = (v: unknown): void => {
                    if (typeof v === "string") strings.push(v);
                    else if (Array.isArray(v)) v.forEach(visit);
                    else if (v && typeof v === "object" && !(v instanceof Blob))
                      Object.values(v).forEach(visit);
                  };
                  visit(value);
                  if (strings.some((s) => blocked.has(s) || blocked.has(p + s))) fail();
                }
              }
              return table.mutate(req);
            },
          };
        },
      };
    },
  });
}

/** One authoritative terminal validator for recovery, SplitSync, D/export and
 * LogoutGuard. A resurrected or partially purged target is an integrity STOP. */
export async function validateDiscardTerminals(db: FieldQueueDb, owner: ActiveNamespace) {
  const rows = await db.observation_discards.toArray();
  for (const row of rows) {
    if (!row.id.startsWith(prefix(owner))) continue;
    validateDiscard(row);
    if (row.binding_id !== owner.binding_id || row.binding_epoch !== owner.binding_epoch) fail();
    if (row.phase === "prepared") {
      const draft = await db.observation_drafts.get(row.id);
      if (
        !draft ||
        draft.v2_capture?.observation_local_id !== row.observation_local_id ||
        (draft.v2_capture.commit?.operation_id ?? null) !== row.capture_operation_id
      )
        fail();
      for (const o of row.originals) {
        const original = await db.local_originals.get(o.id);
        const binary = await db.original_blobs.get(o.id);
        if (
          !original ||
          !binary ||
          original.checksum_sha256 !== o.sha256 ||
          original.size_bytes !== o.size ||
          original.mime_type !== o.mime ||
          binary.blob.size !== o.size ||
          binary.blob.type !== o.mime
        )
          fail();
      }
      for (const l of row.links) {
        const link = await db.draft_original_links.get(l.id);
        if (
          !link ||
          link.draft_key !== row.id ||
          link.original_key !== l.original_key ||
          link.selected_at !== l.selected_at ||
          link.detached_at !== l.detached_at
        )
          fail();
      }
      continue;
    }
    for (const table of [
      db.observation_drafts,
      db.captured_sync,
      db.draft_commits,
      db.draft_original_links,
      db.local_originals,
      db.original_blobs,
      db.local_photo_state,
      db.queue_items,
      db.media_blobs,
      db.tus_resume,
    ]) {
      if ((await table.bulkGet(row.blocked_keys)).some(Boolean)) fail();
    }
    const localIds = new Set(row.blocked_keys.map((k) => k.slice(prefix(row).length)));
    // TUS uses a fingerprint-based primary key, independent of local_id.
    // Count matching references through the existing namespace/local_id index;
    // do not read resumable-upload URLs or infer another binding's existence.
    if (
      await db.tus_resume
        .where("[installation_id+auth_context_id+participant_id+local_id]")
        .anyOf(
          [...localIds].map((id) => [
            row.installation_id,
            row.auth_context_id,
            row.participant_id,
            id,
          ]),
        )
        .count()
    )
      fail();
    for (const table of [
      db.observation_drafts,
      db.draft_original_links,
      db.draft_commits,
      db.captured_sync,
      db.queue_items,
    ]) {
      for (const candidate of await table.toArray()) {
        if (prefix(candidate as ActiveNamespace) !== prefix(row)) continue;
        const visit = (v: unknown): boolean =>
          typeof v === "string"
            ? localIds.has(v) || row.blocked_keys.includes(v)
            : Array.isArray(v)
              ? v.some(visit)
              : !!v && typeof v === "object" && Object.values(v).some(visit);
        if (visit(candidate)) fail();
      }
    }
  }
}
