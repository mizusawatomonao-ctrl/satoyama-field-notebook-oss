import { z } from "zod";

const instant = z.iso.datetime({ offset: true });
export const observationSearchCursor = z.strictObject({ at: instant, id: z.uuid() });
export const observationSearchInput = z
  .strictObject({
    action: z.literal("observation_search"),
    surveyId: z.uuid().optional(),
    from: instant.optional(),
    through: instant.optional(),
    unnamed: z.boolean(),
    withoutAttachments: z.boolean().optional(),
    cursor: observationSearchCursor.optional(),
  })
  .refine(
    (input) => !input.from || !input.through || Date.parse(input.from) <= Date.parse(input.through),
  );

export const observationSearchPage = z.strictObject({
  rows: z
    .array(
      z.strictObject({
        id: z.uuid(),
        observedAt: instant,
        name: z.string().nullable(),
        note: z.string().nullable(),
        surveyId: z.uuid(),
        surveyStartedAt: instant,
        surveyTimeZone: z.string(),
        surveyLabel: z.string().nullable(),
        attachmentState: z.enum(["none", "history_only"]).optional(),
      }),
    )
    .max(20),
  next: observationSearchCursor.nullable(),
});

export type ObservationSearchInput = z.infer<typeof observationSearchInput>;
export type ObservationSearchPage = z.infer<typeof observationSearchPage>;
