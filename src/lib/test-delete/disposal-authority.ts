import "server-only";
import { z } from "zod";

const types = [
  "migrated_empty_observation",
  "migrated_media",
  "mixed_observation",
  "owner_preview_only",
  "retired_preview",
  "upper_location",
  "upper_program",
  "upper_site",
  "upper_survey",
] as const;
const authority = z.strictObject({
  version: z.literal(1),
  generation: z.string().regex(/^[1-9][0-9]{0,18}$/),
  types: z
    .array(z.enum(types))
    .min(1)
    .max(types.length)
    .refine((values) => values.every((value, index) => index === 0 || values[index - 1] < value)),
});

export function readDisposalAuthority(value: string | undefined) {
  if (!value || value.length > 384) return null;
  try {
    const result = authority.safeParse(JSON.parse(value));
    // JSON.parse keeps only the last occurrence of a duplicate property.
    // A valid value has exactly three keys and no nested objects.
    const keyCount = [...value.matchAll(/"(?:[^"\\]|\\.)*"\s*:/g)].length;
    return result.success && keyCount === 3 ? result.data : null;
  } catch {
    return null;
  }
}
