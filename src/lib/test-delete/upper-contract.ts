import { z } from "zod";

export const upperKinds = ["survey", "site", "location", "program"] as const;
const target = {
  scope: z.literal("upper"),
  kind: z.enum(upperKinds),
  targetId: z.uuid(),
  requestId: z.uuid(),
};
const previewSeal = z.string().min(1).max(1024);
export const upperInput = z.discriminatedUnion("action", [
  z.strictObject({ ...target, action: z.literal("preview") }),
  z.strictObject({ ...target, action: z.literal("inspect") }),
  z.strictObject({
    ...target,
    action: z.literal("confirm"),
    proof: previewSeal,
    confirmedUnused: z.literal(true),
  }),
  z.strictObject({ scope: z.literal("upper"), action: z.literal("programs") }),
]);
export type UpperInput = z.infer<typeof upperInput>;
export type UpperKind = (typeof upperKinds)[number];

export const upperOutput = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("preview"), proof: previewSeal, label: z.string() }),
  z.strictObject({ status: z.literal("done"), checkedAt: z.string() }),
  z.strictObject({ status: z.literal("needs_check") }),
  z.strictObject({ status: z.literal("review_again") }),
  z.strictObject({ status: z.literal("unavailable") }),
  z.strictObject({
    status: z.literal("programs"),
    programs: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
  }),
]);
export type UpperOutput = z.infer<typeof upperOutput>;
