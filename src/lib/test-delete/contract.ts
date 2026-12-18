import { z } from "zod";

export const cleanupStatusVersionHeader = "x-sfn-cleanup-status-version";

export const TEST_DELETE_REPLAY_MESSAGE =
  "このサーバーIDへ再同期できません。端末の原本と書き出しを保全してください。";

const id = z.uuid();
export const confirmationVersionSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type ConfirmationVersion = z.infer<typeof confirmationVersionSchema>;
export const deleteCursorSchema = z
  .object({ at: z.iso.datetime({ offset: true }), id, active: z.boolean().optional() })
  .strict();
export type DeleteCursor = z.infer<typeof deleteCursorSchema>;
export const deleteInput = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("list"),
      stream: z.enum(["observations", "jobs"]).optional(),
      cursor: deleteCursorSchema.optional(),
    })
    .strict()
    .refine((value) => !value.cursor || !!value.stream),
  z.object({ action: z.literal("preview"), observationId: id, requestId: id }).strict(),
  z.object({ action: z.literal("confirm"), token: z.string().min(1).max(4096) }).strict(),
  z.object({ action: z.literal("inspect"), observationId: id, requestId: id }).strict(),
]);
export type DeleteInput = z.infer<typeof deleteInput>;
export const observationDeleteInput = z.union([
  deleteInput,
  z.strictObject({ action: z.literal("preview"), observationId: id, requestId: id, mediaId: id }),
  z.strictObject({
    action: z.literal("confirm"),
    token: z.string().min(1).max(4096),
    observationId: id,
    requestId: id,
    confirmationVersion: confirmationVersionSchema,
    confirmed: z.literal(true),
    mediaId: id.optional(),
  }),
  z.strictObject({
    action: z.literal("candidate"),
    observationId: id,
    marked: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("stop"), observationId: id }),
  z.strictObject({
    action: z.literal("inspect"),
    observationId: id,
    requestId: id,
    statusOnly: z.literal(true),
    mediaId: id.optional(),
  }),
  z.strictObject({ action: z.literal("inspect"), observationId: id, requestId: id, mediaId: id }),
]);
export type ObservationDeleteInput = z.infer<typeof observationDeleteInput>;
export const summarySchema = z
  .object({
    observationId: id,
    name: z.string().max(10000),
    observedAt: z.string().nullable(),
    notes: z.string().nullable().optional(),
    locationLabel: z.string().nullable().optional(),
    disposal: z
      .strictObject({
        originals: z.number().int().nonnegative(),
        retired: z.number().int().nonnegative(),
        displays: z.number().int().nonnegative(),
        migrationEvidence: z.boolean(),
        wholeObservation: z.boolean(),
        previewOnly: z.literal(true).optional(),
      })
      .optional(),
    attachments: z
      .strictObject({
        photos: z.number().int().nonnegative(),
        videos: z.number().int().nonnegative(),
        bytes: z.number().int().nonnegative(),
        derivatives: z.number().int().nonnegative(),
        history: z.number().int().nonnegative(),
        delivery: z.number().int().nonnegative(),
      })
      .optional(),
  })
  .strict();
export const jobSchema = z
  .object({
    observationId: id,
    requestId: id,
    mediaId: id.optional(),
    status: z.enum(["done", "processing", "attachments_done", "needs_check"]),
    checkedAt: z.string().optional(),
    lastConfirmedAt: z.string().optional(),
    previewOnly: z.literal(true).optional(),
  })
  .strict();
export const cleanupItemSchema = summarySchema.extend({
  eligible: z.boolean(),
  marked: z.boolean().optional(),
  mediaCounts: z
    .strictObject({
      photos: z.number().int().nonnegative(),
      videos: z.number().int().nonnegative(),
    })
    .optional(),
  holdReason: z
    .enum([
      "existing_request",
      "preview_only",
      "original_retirement",
      "migration_protected",
      "eligibility_unconfirmed",
    ])
    .optional(),
});
export const deleteOutput = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("listed"),
      items: z.array(cleanupItemSchema).max(20),
      jobs: z.array(jobSchema).max(20),
      nextCursor: deleteCursorSchema.nullable(),
      nextJobsCursor: deleteCursorSchema.nullable(),
    })
    .strict(),
  z
    .object({
      status: z.literal("preview"),
      summary: summarySchema,
      token: z.string(),
      confirmationVersion: confirmationVersionSchema.optional(),
    })
    .strict(),
  z.strictObject({
    status: z.literal("candidate"),
    marked: z.boolean(),
    stopAvailable: z.literal(true).optional(),
  }),
  z.strictObject({ status: z.literal("stopped") }),
  z
    .object({
      status: z.enum([
        "done",
        "processing",
        "attachments_done",
        "needs_check",
        "review_again",
        "unavailable",
        "not_registered",
      ]),
      checkedAt: z.string().optional(),
      lastConfirmedAt: z.string().optional(),
      requestId: id.optional(),
      previewOnly: z.literal(true).optional(),
    })
    .strict(),
]);
export type DeleteOutput = z.infer<typeof deleteOutput>;
export type DeleteSummary = z.infer<typeof summarySchema>;
export type DeleteJob = z.infer<typeof jobSchema>;
export type CleanupItem = z.infer<typeof cleanupItemSchema>;
