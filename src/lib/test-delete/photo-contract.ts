import { z } from "zod";

const id = z.uuid();
const target = { observationId: id, mediaId: id, requestId: id };
export const photoDeleteInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("photo_preview"), ...target }),
  z.strictObject({
    action: z.literal("photo_confirm"),
    token: z.string().min(1).max(4096),
    mediaId: id,
  }),
  z.strictObject({ action: z.literal("photo_inspect"), ...target }),
  z.strictObject({ action: z.literal("photo_history"), observationId: id }),
]);
export type PhotoDeleteInput = z.infer<typeof photoDeleteInput>;
export const photoDeleteResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("preview"),
    name: z.string(),
    mediaId: id,
    token: z.string(),
  }),
  z.strictObject({
    status: z.literal("history"),
    jobs: z.array(z.strictObject({ mediaId: id, requestId: id })).max(100),
  }),
  z.strictObject({
    status: z.enum([
      "processing",
      "done",
      "needs_check",
      "review_again",
      "unavailable",
      "not_registered",
    ]),
    checkedAt: z.string().optional(),
    requestId: id.optional(),
  }),
]);
export type PhotoDeleteResult = z.infer<typeof photoDeleteResult>;
