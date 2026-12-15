import { z } from "zod";
import { LOCATION_TYPES } from "./schemas";

/** Shared online and future OfflineFieldPackage safe place allowlist. */
export const sessionSafeFieldSchema = z.object({ id: z.uuid(), name: z.string() }).strict();

export const sessionSafeLocationSchema = z
  .object({
    id: z.uuid(),
    site_id: z.uuid(),
    parent_location_id: z.uuid().nullable(),
    location_type: z.enum(LOCATION_TYPES).nullable(),
    code: z.string().nullable(),
    name: z.string(),
    archived: z.boolean(),
    selectable: z.boolean(),
  })
  .strict();

export const sessionPlaceSchema = z
  .object({
    field_id: z.uuid(),
    survey_location_id: z.uuid().nullable(),
    fields: z.array(sessionSafeFieldSchema),
    locations: z.array(sessionSafeLocationSchema),
  })
  .strict();

export type SessionSafeField = z.infer<typeof sessionSafeFieldSchema>;
export type SessionSafeLocation = z.infer<typeof sessionSafeLocationSchema>;
export type SessionPlace = z.infer<typeof sessionPlaceSchema>;
