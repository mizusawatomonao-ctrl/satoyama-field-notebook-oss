import { z } from "zod";
import { custodyAvailability } from "../original-availability";

export const custodyPath = "/api/media/original-custody";
export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const derivativeKind = z.enum(["preview", "thumbnail", "poster"]);
export const custodyHold = z.enum([
  "reference",
  "operation",
  "sha_missing",
  "provenance",
  "unavailable",
]);
const date = z.string().max(40);
const optionalText = z.string().max(255).nullable();
const optionalNumber = z.number().nullable();

export const custodyMetadata = z.strictObject({
  source: z.enum(["stored", "external_readback"]),
  extractor: z.string().min(1).max(100),
  version: z.string().min(1).max(50),
  recordedAt: date,
  datetime: optionalText,
  offset: optionalText,
  subsec: optionalText,
  latitude: optionalNumber,
  longitude: optionalNumber,
  altitude: optionalNumber,
  make: optionalText,
  model: optionalText,
  lens: optionalText,
  width: optionalNumber,
  height: optionalNumber,
  orientation: optionalNumber,
});

export const custodyRow = z.strictObject({
  id: z.uuid(),
  survey: z.uuid(),
  observation: z.uuid(),
  label: optionalText,
  observedAt: date,
  lineage: z.enum(["legacy", "native", "preview_only", "unresolved"]),
  availability: custodyAvailability,
  name: optionalText,
  mime: optionalText,
  size: z.number().int().nonnegative().nullable(),
  sha256: sha256.nullable(),
  metadata: custodyMetadata.nullable(),
  derivatives: z.array(derivativeKind).max(3),
  holds: z.array(custodyHold).max(5),
  capturedAt: date.nullable().optional(),
  captureSource: optionalText.optional(),
  width: optionalNumber.optional(),
  height: optionalNumber.optional(),
  durationMs: optionalNumber.optional(),
});

export const custodyPage = z.strictObject({
  rows: z.array(custodyRow).max(40),
  next: z.uuid().nullable(),
});
export type CustodyRow = z.infer<typeof custodyRow>;
export type CustodyMetadata = z.infer<typeof custodyMetadata>;
export type Derivative = z.infer<typeof derivativeKind>;
