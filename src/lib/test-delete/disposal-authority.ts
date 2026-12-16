import "server-only";
import { z } from "zod";

const authority = z.strictObject({
  version: z.literal(1),
  generation: z.string().regex(/^[1-9][0-9]{0,18}$/),
  types: z.tuple([z.literal("migrated_empty_observation")]),
});

export function readDisposalAuthority(value: string | undefined) {
  if (!value || value.length > 256) return null;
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
