import type { DBCore, DBCoreTransaction, Dexie } from "dexie";
import { z } from "zod";
import type { ActiveNamespace, FieldQueueDb } from "@/lib/queue/db";
import type { LocalOriginal, OriginalBlob } from "./types";

const uuid = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const cleanup = z.strictObject({
  version: z.literal(1),
  id: z.string(),
  installation_id: uuid,
  auth_context_id: uuid,
  participant_id: uuid,
  binding_id: uuid,
  binding_epoch: z.number().int().positive(),
  auth_kind: z.literal("permanent"),
  operation_id: uuid,
  local_id: uuid,
  draft_id: uuid,
  link_id: uuid,
  capture_id: uuid,
  observation_id: uuid,
  media_id: uuid,
  sha256: digest,
  size: z.number().int().positive(),
  mime: z.string().min(1),
  prepared_at: z.number().int().nonnegative(),
  phase: z.enum(["prepared", "purged"]),
  purged_at: z.number().int().nonnegative().nullable(),
  manifest_sha256: digest.nullable(),
});
export type OriginalCleanup = z.infer<typeof cleanup>;

function unavailable(): never {
  throw new Error("local_original_cleanup_integrity");
}
const prefix = (n: ActiveNamespace) =>
  `${n.installation_id}:${n.auth_context_id}:${n.participant_id}:`;

function validate(value: unknown) {
  const row = cleanup.parse(value);
  if (
    row.id !== prefix(row) + row.local_id ||
    (row.phase === "purged"
      ? row.purged_at === null || row.purged_at < row.prepared_at || row.manifest_sha256 === null
      : row.purged_at !== null || row.manifest_sha256 !== null)
  )
    unavailable();
  return row;
}

export async function readCleanup(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  receipt: LocalOriginal,
  binary?: OriginalBlob,
) {
  const value = await db.original_cleanups.get(receipt.id);
  if (!value) return undefined;
  const row = validate(value);
  if (
    row.id !== prefix(owner) + receipt.local_id ||
    row.binding_id !== owner.binding_id ||
    row.binding_epoch !== owner.binding_epoch ||
    owner.auth_kind !== "permanent" ||
    receipt.binding_id !== row.binding_id ||
    receipt.binding_epoch !== row.binding_epoch ||
    row.sha256 !== receipt.checksum_sha256 ||
    row.size !== receipt.size_bytes ||
    row.mime !== receipt.mime_type ||
    receipt.verification_state !== "verified" ||
    (row.phase === "purged" ? binary !== undefined : !binary)
  )
    unavailable();
  const draftKey = prefix(owner) + row.draft_id;
  const [draft, link, sync] = await Promise.all([
    db.observation_drafts.get(draftKey),
    db.draft_original_links.get(prefix(owner) + row.link_id),
    db.captured_sync.get(draftKey),
  ]);
  const media = sync?.media.find((item) => item.link_operation_id === row.link_id);
  if (
    !draft ||
    !link ||
    !sync ||
    [draft, link, sync].some(
      (item) =>
        prefix(item) !== prefix(owner) ||
        item.binding_id !== row.binding_id ||
        item.binding_epoch !== row.binding_epoch ||
        item.auth_kind !== "permanent",
    ) ||
    draft.v2_capture?.commit?.operation_id !== row.capture_id ||
    link.draft_key !== draftKey ||
    link.original_key !== row.id ||
    link.detached_at !== null ||
    sync.body_state !== "synced" ||
    !sync.body_confirmed_at ||
    sync.observation_server_id !== row.observation_id ||
    media?.state !== "finalized" ||
    media.receipt?.media_asset_id !== row.media_id ||
    media.receipt.verified_sha256 !== row.sha256 ||
    media.receipt.verified_size_bytes !== row.size ||
    media.receipt.verified_mime_type !== row.mime ||
    media.local_original_id !== row.local_id ||
    media.original.checksum_sha256 !== row.sha256 ||
    media.original.size_bytes !== row.size ||
    media.original.mime_type !== row.mime
  )
    unavailable();
  return row;
}

const permits = new WeakMap<
  DBCoreTransaction,
  { key: string; action: "prepare" | "purge" | "cancel" }
>();
export function permitOriginalCleanup(
  transaction: DBCoreTransaction,
  key: string,
  action: "prepare" | "purge" | "cancel",
) {
  permits.set(transaction, { key, action });
}

export function referencesCleanup(value: unknown, row: OriginalCleanup) {
  const namespace = prefix(row);
  const keys = [row.id, namespace + row.draft_id, namespace + row.link_id];
  const local = [
    row.local_id,
    row.draft_id,
    row.link_id,
    row.capture_id,
    row.observation_id,
    row.media_id,
  ];
  const visit = (item: unknown, scoped: boolean): boolean => {
    if (typeof item === "string") return keys.includes(item) || (scoped && local.includes(item));
    if (Array.isArray(item)) return item.some((part) => visit(part, scoped));
    return (
      !!item &&
      typeof item === "object" &&
      !(item instanceof Blob) &&
      Object.values(item).some((part) => visit(part, scoped))
    );
  };
  const candidate = value as Partial<ActiveNamespace> | undefined;
  return visit(value, !!candidate && prefix(candidate as ActiveNamespace) === namespace);
}

/** The store is included in every current write's native transaction.
 * Check old and new records so that a writer cannot hide a reference by replacing it. */
export function installOriginalCleanupFence(db: Dexie) {
  db.use({
    stack: "dbcore",
    name: "local-original-cleanup-fence",
    create(core: DBCore) {
      if (!core.schema.tables.some((table) => table.name === "original_cleanups")) return core;
      const terminals = core.table("original_cleanups");
      return {
        ...core,
        transaction(stores, mode, options) {
          return core.transaction(
            mode === "readwrite" ? [...new Set([...stores, "original_cleanups"])] : stores,
            mode,
            options,
          );
        },
        table(name) {
          const table = core.table(name);
          return {
            ...table,
            async mutate(request) {
              const permit = permits.get(request.trans);
              if (name === "original_cleanups") {
                if (!permit) return unavailable();
                if (
                  request.type === "delete" &&
                  permit.action === "cancel" &&
                  request.keys.length === 1 &&
                  request.keys[0] === permit.key
                ) {
                  const row = validate(
                    await terminals.get({ trans: request.trans, key: permit.key }),
                  );
                  if (row.phase === "prepared") return table.mutate(request);
                }
                if (
                  (request.type === "add" || request.type === "put") &&
                  request.values.length === 1
                ) {
                  const next = validate(request.values[0]);
                  const previous = await terminals.get({ trans: request.trans, key: permit.key });
                  if (
                    next.id === permit.key &&
                    permit.action === "prepare" &&
                    !previous &&
                    next.phase === "prepared"
                  )
                    return table.mutate(request);
                  if (
                    next.id === permit.key &&
                    permit.action === "purge" &&
                    previous &&
                    validate(previous).phase === "prepared" &&
                    next.phase === "purged" &&
                    JSON.stringify({
                      ...next,
                      phase: "prepared",
                      purged_at: null,
                      manifest_sha256: null,
                    }) === JSON.stringify(validate(previous))
                  )
                    return table.mutate(request);
                }
                return unavailable();
              }
              if (
                name === "original_blobs" &&
                permit?.action === "purge" &&
                request.type === "delete" &&
                request.keys.length === 1 &&
                request.keys[0] === permit.key
              )
                return table.mutate(request);

              const rows = (
                await terminals.query({
                  trans: request.trans,
                  values: true,
                  query: {
                    index: terminals.schema.primaryKey,
                    range: { type: 3, lower: undefined, upper: undefined },
                  },
                })
              ).result.map(validate);
              if (!rows.length) return table.mutate(request);
              const keys = request.type === "deleteRange" ? [] : (request.keys ?? []);
              const current =
                request.type === "deleteRange"
                  ? (
                      await table.query({
                        trans: request.trans,
                        values: true,
                        query: { index: table.schema.primaryKey, range: request.range },
                      })
                    ).result
                  : await table.getMany({
                      trans: request.trans,
                      keys:
                        request.type === "delete"
                          ? keys
                          : request.values
                              .map(
                                (value, index) =>
                                  keys[index] ?? table.schema.primaryKey.extractKey?.(value),
                              )
                              .filter((key) => key !== undefined),
                    });
              const next = request.type === "add" || request.type === "put" ? request.values : [];
              const related = [...current, ...next, ...keys];
              for (const row of rows) {
                // A later D export may describe a verified terminal, but must not
                // mutate its receipts or any live references.
                if (row.phase === "purged" && name === "custody_journals") continue;
                if (related.some((item) => referencesCleanup(item, row))) unavailable();
              }
              return table.mutate(request);
            },
          };
        },
      };
    },
  });
}
