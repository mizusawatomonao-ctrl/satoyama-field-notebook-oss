import { z } from "zod";
import { retirementState } from "./original-availability";
import { custodyMetadata, sha256 } from "./original-custody/contract";

export const creatorSafeMediaEntrySchema = z
  .object({
    media_asset_id: z.uuid(),
    observation_id: z.uuid(),
    media_type: z.enum(["image", "video"]),
    media_role: z.enum(["original", "supporting_evidence"]),
    // Match PostgreSQL integer semantics, including existing negative sort values.
    display_order: z.number().int().min(-2147483648).max(2147483647),
    original_availability: retirementState.optional(),
    original_provenance: z
      .strictObject({
        sha256,
        size: z.number().int().positive(),
        name: z.string().nullable(),
        capturedAt: z.string().nullable(),
        captureSource: z.string().nullable(),
        width: z.number().nullable(),
        height: z.number().nullable(),
        durationMs: z.number().nullable(),
        metadata: custodyMetadata.nullable(),
        metadataState: z.enum(["stored", "extracted", "no_exif", "asset_recorded"]).nullable(),
      })
      .optional(),
  })
  .strict();
export const creatorSafeMediaSchema = z.array(creatorSafeMediaEntrySchema);
export type CreatorSafeMediaEntry = z.infer<typeof creatorSafeMediaEntrySchema>;
