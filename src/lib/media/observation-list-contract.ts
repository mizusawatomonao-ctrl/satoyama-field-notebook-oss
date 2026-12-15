import { z } from "zod";
import { creatorSafeMediaSchema } from "./creator-safe-media-contract";

export const observationListPath = "/api/media/observation-list";
export const observationMediaPath = `${observationListPath}?detail=1`;
const uuid = z.uuid();
const candidate = z.strictObject({
  observation: uuid,
  kind: z.enum(["thumbnail", "poster"]),
  version: z.number().int().positive(),
  size: z
    .number()
    .int()
    .positive()
    .max(2 * 1024 * 1024),
  mime: z.literal("image/webp"),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const observationListRequest = z
  .strictObject({
    survey: uuid,
    binding: z.tuple([uuid, uuid, uuid, uuid, z.number().int().positive(), z.literal("permanent")]),
    rows: z.array(z.strictObject({ id: uuid, media: z.array(uuid).nullable() })).max(1000),
    candidates: z.record(uuid, candidate).refine((entries) => Object.keys(entries).length <= 64),
    images: z.boolean(),
    detail: z.literal(true).optional(),
    migratedMedia: z.literal(true).optional(),
  })
  .refine((input) => !input.migratedMedia || input.detail === true);
export type ObservationListRequest = z.infer<typeof observationListRequest>;
export type ObservationListCandidate = z.infer<typeof candidate>;

const rowFields = {
  id: uuid,
  entries: creatorSafeMediaSchema,
};
const decision = z.enum(["none", "match", "delivery", "missing"]);
const observationListRow = z.strictObject({
  ...rowFields,
  decision,
});
export type ObservationListRow = z.infer<typeof observationListRow>;
const observationListRows = z.array(observationListRow);
const detailRows = z.strictObject({
  detail: z
    .array(
      z.strictObject({
        ...rowFields,
        derivatives: z.array(
          z.strictObject({
            id: uuid,
            decision: z.union([decision, z.literal("preview")]),
            filename: z.string().max(510).nullable(),
            migrated: z.literal(true).optional(),
          }),
        ),
      }),
    )
    .max(1),
});
export type ObservationMediaCheck = z.infer<typeof detailRows>["detail"][number];

export function parseObservationMedia(value: unknown, input: ObservationListRequest) {
  const result = detailRows.safeParse(value);
  if (!result.success) return null;
  const [row] = result.data.detail;
  if (!row) return result.data;
  if (
    row.id !== input.rows[0]?.id ||
    row.entries.length !== row.derivatives.length ||
    new Set(row.entries.map((entry) => entry.media_asset_id)).size !== row.entries.length ||
    row.entries.some((entry, index) => {
      const derivative = row.derivatives[index];
      const proof = input.candidates[entry.media_asset_id];
      return (
        entry.observation_id !== row.id ||
        entry.media_role !== "original" ||
        derivative.id !== entry.media_asset_id ||
        !!entry.original_availability !== !!entry.original_provenance ||
        (entry.original_availability &&
          (derivative.decision === "missing" || derivative.decision === "match")) ||
        (derivative.decision === "none") !== !input.images ||
        (derivative.migrated &&
          (!input.migratedMedia ||
            derivative.decision === "match" ||
            derivative.decision === "missing")) ||
        (derivative.decision === "preview" &&
          (!derivative.migrated || entry.media_type !== "image")) ||
        (derivative.decision === "match" &&
          (proof?.observation !== row.id ||
            proof.kind !== (entry.media_type === "image" ? "thumbnail" : "poster")))
      );
    })
  )
    return null;
  return result.data;
}

export function parseObservationList(value: unknown, input: ObservationListRequest) {
  const result = observationListRows.safeParse(value);
  if (!result.success) return null;
  const requested = new Map(input.rows.map((row) => [row.id, row.media]));
  const seen = new Set<string>();
  for (const row of result.data) {
    const expected = requested.get(row.id);
    const representative =
      row.entries.find((entry) => entry.media_type === "image") ?? row.entries[0];
    if (
      seen.has(row.id) ||
      expected === undefined ||
      new Set(row.entries.map((entry) => entry.media_asset_id)).size !== row.entries.length ||
      row.entries.some(
        (entry) =>
          entry.observation_id !== row.id ||
          (expected !== null && !expected.includes(entry.media_asset_id)),
      ) ||
      (row.decision === "none") !== (!input.images || !representative) ||
      (row.decision === "match" &&
        (!representative ||
          input.candidates[representative.media_asset_id]?.observation !== row.id ||
          input.candidates[representative.media_asset_id]?.kind !==
            (representative.media_type === "image" ? "thumbnail" : "poster")))
    )
      return null;
    seen.add(row.id);
  }
  return result.data;
}
