import { z } from "zod";

const instant = z.iso.datetime({ offset: true });
export const surveyCorrectionEntrySchema = z
  .object({
    observation_id: z.uuid(),
    kind: z.literal("survey_reassigned"),
    changed_at: instant,
  })
  .strict();
export const surveyCorrectionHistorySchema = z.array(surveyCorrectionEntrySchema);
const actualFinish = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("known"), at: instant }).strict(),
  z.object({ mode: z.literal("unknown"), at: z.null() }).strict(),
]);
export const sessionLifecycleProvenanceSchema = z
  .object({
    survey_id: z.uuid(),
    lifecycle_origin: z.enum(["native_v2", "imported_legacy"]),
    recorded_end_at: instant.nullable(),
    actual_field_finish: actualFinish.nullable(),
    authorization_closed_at: instant.nullable(),
  })
  .strict()
  .refine((p) => {
    if (p.lifecycle_origin === "native_v2") {
      if (p.recorded_end_at !== p.authorization_closed_at) return false;
      if (p.recorded_end_at !== null && p.actual_field_finish === null) return false;
    } else if (p.authorization_closed_at === null || p.actual_field_finish === null) return false;
    if (p.actual_field_finish?.mode === "known") {
      if (
        p.authorization_closed_at === null ||
        Date.parse(p.actual_field_finish.at) > Date.parse(p.authorization_closed_at)
      )
        return false;
    }
    return (
      p.recorded_end_at === null ||
      p.authorization_closed_at === null ||
      Date.parse(p.recorded_end_at) <= Date.parse(p.authorization_closed_at)
    );
  });
export type SurveyCorrectionEntry = z.infer<typeof surveyCorrectionEntrySchema>;
export type SessionLifecycleProvenance = z.infer<typeof sessionLifecycleProvenanceSchema>;
