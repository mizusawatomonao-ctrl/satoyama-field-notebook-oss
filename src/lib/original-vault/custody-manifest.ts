import { z } from "zod";
import { normalizedObservationFieldsSchema } from "@/lib/field/schemas";
import { canonical } from "@/lib/custody/inventory";
import { receiptSchema } from "@/lib/media/native-v2/contract";
import { matchesPreview, previewIntent, previewReceipt } from "@/lib/media/owner-preview/contract";
import { sha256 } from "@/lib/media/original-custody/contract";
import { readManifestJson } from "@/lib/media/original-custody/browser";

const uuid = z.uuid();
const epoch = z.number().int().nonnegative();
const date = z.iso.datetime({ offset: true });
const location = z.string().trim().min(1).max(80);
const link = z.strictObject({
  id: uuid,
  sourceId: uuid,
  order: z.number().int().nonnegative(),
  source: z.literal("user_selection"),
  selectedAt: epoch,
  detachedAt: epoch.nullable(),
  detachOperation: uuid.nullable(),
});
const association = z.strictObject({
  survey: uuid,
  observation: uuid,
  observationClientId: uuid,
  media: uuid,
  draft: uuid,
  linkId: uuid,
  links: z.array(link).min(1),
  commit: z.strictObject({
    id: uuid,
    at: epoch,
    linkIds: z.array(uuid).min(1),
    revision: epoch,
  }),
  bodyConfirmedAt: epoch,
  bodyAtCapture: normalizedObservationFieldsSchema.strict().extend({ survey_id: uuid }),
  receipt: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("original"), value: receiptSchema.strict() }),
    z.strictObject({ kind: z.literal("preview"), value: previewReceipt, source: previewIntent }),
  ]),
});
const result = z.strictObject({
  source: z.enum(["pending", "verified", "hold"]),
  transfer: z.enum(["pending", "written", "download_requested", "shared", "failed", "unknown"]),
  readback: z.enum(["pending", "match", "mismatch", "read_failed", "recheck"]),
  checkedAt: date.nullable(),
  externalFilename: z.string().min(1).max(1024).nullable(),
});
const source = z.strictObject({
  id: uuid,
  sourceId: uuid,
  originalFilename: z.string().max(1024).nullable(),
  exportName: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  mime: z.string().regex(/^(image|video)\//),
  size: z.number().int().positive(),
  digest: z.strictObject({ algorithm: z.literal("SHA-256"), value: sha256 }),
  intake: z.strictObject({
    via: z.enum(["capture_input", "file_picker"]),
    receivedAt: epoch,
    fileLastModified: epoch.nullable(),
  }),
});
const original = source.extend({ associations: z.array(association).min(1) });
export type LocalCustodySource = z.infer<typeof source>;
export type LocalCustodyOriginal = z.infer<typeof original>;
export type LocalCustodyResult = z.infer<typeof result>;

const manifest = z.strictObject({
  schema: z.literal("satoyama-local-vault-external-custody"),
  version: z.literal(1),
  purpose: z.literal("owner_local_original_preservation"),
  operationId: uuid,
  createdAt: date,
  location,
  files: z.array(original.extend({ result })).min(1).max(10000),
});
export type LocalCustodyManifest = z.infer<typeof manifest>;

export const pendingResult: LocalCustodyResult = {
  source: "pending",
  transfer: "pending",
  readback: "pending",
  checkedAt: null,
  externalFilename: null,
};

export function parseLocalCustodySource(input: unknown) {
  const value = source.parse(input);
  if (value.sourceId !== value.id) throw new Error("local_custody_source");
  return value;
}

export function parseLocalCustodyOriginal(input: unknown) {
  const row = original.parse(input);
  if (
    row.sourceId !== row.id ||
    new Set(row.associations.map((entry) => entry.linkId)).size !== row.associations.length ||
    row.associations.some((entry) => {
      const { receipt, links } = entry;
      const active = links
        .filter((item) => item.detachedAt === null)
        .sort((a, b) => a.order - b.order);
      const attached = active.find((item) => item.id === entry.linkId);
      return (
        entry.survey !== entry.bodyAtCapture.survey_id ||
        entry.observation === entry.draft ||
        !attached ||
        attached.sourceId !== row.sourceId ||
        new Set(links.map((item) => item.id)).size !== links.length ||
        links.some((item) => (item.detachedAt === null) !== (item.detachOperation === null)) ||
        canonical(entry.commit.linkIds) !== canonical(active.map((item) => item.id)) ||
        (receipt.kind === "original"
          ? receipt.value.media_asset_id !== entry.media ||
            receipt.value.verified_sha256 !== row.digest.value ||
            receipt.value.verified_size_bytes !== row.size ||
            receipt.value.verified_mime_type !== row.mime
          : !matchesPreview(receipt.value, receipt.source) ||
            receipt.source.sourceSha !== row.digest.value ||
            receipt.source.sourceSize !== row.size ||
            receipt.source.sourceMime !== row.mime ||
            receipt.value.mediaId !== entry.media ||
            receipt.value.sourceId !== row.sourceId ||
            receipt.value.observationId !== entry.observation)
      );
    })
  )
    throw new Error("local_custody_lineage");
  return row;
}

export function parseLocalCustodyManifest(input: unknown) {
  const value = manifest.parse(input);
  if (
    new Set(value.files.map((row) => row.id)).size !== value.files.length ||
    new Set(value.files.map((row) => row.exportName)).size !== value.files.length
  )
    throw new Error("local_custody_duplicate");
  for (const row of value.files) {
    const { result, ...identity } = row;
    parseLocalCustodyOriginal(identity);
    if (
      result.readback === "match" &&
      (result.source !== "verified" || !result.checkedAt || !result.externalFilename)
    )
      throw new Error("local_custody_result");
  }
  return value;
}

export function makeLocalCustodyManifest(
  operationId: string,
  destination: string,
  targets: LocalCustodyOriginal[],
  results: Record<string, LocalCustodyResult>,
) {
  return parseLocalCustodyManifest({
    schema: "satoyama-local-vault-external-custody",
    version: 1,
    purpose: "owner_local_original_preservation",
    operationId,
    createdAt: new Date().toISOString(),
    location: destination,
    files: targets.map((row) => ({ ...row, result: results[row.id] ?? pendingResult })),
  });
}

export async function readLocalCustodyManifest(file: File) {
  return parseLocalCustodyManifest(await readManifestJson(file));
}

export function localManifestTargets(
  value: LocalCustodyManifest,
  inventory: readonly LocalCustodyOriginal[],
) {
  const identities = new Map(inventory.map((item) => [item.id, canonical(item)]));
  return value.files.map((file) => {
    const { result, ...row } = file;
    if (!result) throw new Error("local_custody_missing_result");
    if (identities.get(row.id) !== canonical(row)) throw new Error("local_custody_target_changed");
    return row.id;
  });
}

export function verifyLocalCustodyManifest(
  value: LocalCustodyManifest,
  expected: LocalCustodyManifest,
) {
  if (canonical(value) !== canonical(expected)) throw new Error("local_custody_manifest_mismatch");
}

/** The independently read manifest records its own check time. A repeat
 * check can corroborate that result without rewriting the earlier timestamp. */
export function localManifestMatchesResults(
  value: LocalCustodyManifest,
  results: Readonly<Record<string, LocalCustodyResult>>,
) {
  return value.files.every(({ id, result }) => {
    const current = results[id] ?? pendingResult;
    return (
      result.source === current.source &&
      result.transfer === current.transfer &&
      result.readback === current.readback &&
      result.externalFilename === current.externalFilename &&
      Boolean(result.checkedAt) === Boolean(current.checkedAt)
    );
  });
}

/** Transfer timestamps and provenance belong to the saved document; current
 * byte proof comes from this visit's independently selected originals. */
export function readbackMatchesLocalManifest(
  value: LocalCustodyManifest,
  inventory: readonly LocalCustodyOriginal[],
  results: Readonly<Record<string, LocalCustodyResult>>,
  destination: string,
) {
  const ids = localManifestTargets(value, inventory);
  if (
    value.location !== destination ||
    value.files.some(
      ({ id, result }) =>
        result.readback !== "match" ||
        results[id]?.readback !== "match" ||
        result.externalFilename !== results[id].externalFilename,
    )
  )
    throw new Error("local_custody_readback_mismatch");
  return ids;
}
