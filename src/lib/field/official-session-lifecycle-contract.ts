import { z } from "zod";
import type { SessionManagementContext } from "./session-management-contract";

const instant = z.iso
  .datetime({ offset: true })
  .refine((v) => (v.match(/\.(\d+)/)?.[1].length ?? 0) <= 6);
const text = z.string().trim().min(1).max(4000);
const base = { survey_id: z.uuid(), operation_id: z.uuid(), reason: text };
export const endRequestSchema = z
  .object({
    ...base,
    kind: z.literal("end"),
    field_end_mode: z.enum(["known", "unknown"]),
    field_ended_at: instant.nullable(),
    field_end_unknown_reason: text.nullable(),
  })
  .strict()
  .refine((r) =>
    r.field_end_mode === "known"
      ? r.field_ended_at !== null && r.field_end_unknown_reason === null
      : r.field_ended_at === null && r.field_end_unknown_reason !== null,
  );
export const correctionRequestSchema = z
  .object({
    ...base,
    kind: z.literal("correct"),
    expected_field_end_version: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    field_ended_at: instant,
    source: text,
  })
  .strict();
export const lifecycleRequestSchema = z.union([endRequestSchema, correctionRequestSchema]);
export type LifecycleRequest = z.infer<typeof lifecycleRequestSchema>;
export type LifecycleKind = LifecycleRequest["kind"];

export const endRpcResultSchema = z
  .object({
    survey_id: z.uuid(),
    operation_id: z.uuid(),
    lifecycle_event_id: z.uuid(),
    field_end_mode: z.enum(["known", "unknown"]),
    field_ended_at: instant.nullable(),
    ended_at: instant,
  })
  .strict()
  .refine((r) =>
    r.field_end_mode === "unknown"
      ? r.field_ended_at === null
      : r.field_ended_at !== null && Date.parse(r.field_ended_at) <= Date.parse(r.ended_at),
  );
export const correctionRpcResultSchema = z
  .object({
    survey_id: z.uuid(),
    operation_id: z.uuid(),
    lifecycle_event_id: z.uuid(),
    field_ended_at: instant,
    field_end_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
// Only reconciliation values cross the client boundary, never lifecycle rows/history.
const endReceipt = z
  .object({
    kind: z.literal("end"),
    survey_id: z.uuid(),
    operation_id: z.uuid(),
    field_end_mode: z.enum(["known", "unknown"]),
    field_ended_at: instant.nullable(),
    ended_at: instant,
  })
  .strict()
  .refine((r) =>
    r.field_end_mode === "unknown"
      ? r.field_ended_at === null
      : r.field_ended_at !== null && Date.parse(r.field_ended_at) <= Date.parse(r.ended_at),
  );
const correctionReceipt = correctionRpcResultSchema
  .omit({ lifecycle_event_id: true })
  .extend({ kind: z.literal("correct"), ended_at: instant });
export const lifecycleReceiptSchema = z.union([endReceipt, correctionReceipt]);
export type LifecycleReceipt = z.infer<typeof lifecycleReceiptSchema>;
export type LifecycleResult =
  | { receipt: LifecycleReceipt }
  | {
      kind: "invalid" | "denied" | "conflict" | "changed" | "uncertain";
      error: string;
    };
export const uncertainLifecycleMessage =
  "操作結果を確認できません。入力を変えず、同じ操作を再試行してください。";
export const deniedLifecycleMessage = "現在このセッションの管理操作を利用できません。";
export type LifecycleContext = Pick<
  SessionManagementContext,
  | "survey_id"
  | "started_at"
  | "ended_at"
  | "field_end"
  | "field_end_version"
  | "state"
  | "time_zone"
>;
export const lifecycleStoragePrefix = "official-session-lifecycle:v1";
export function lifecycleStorageKey(namespace: string, kind: LifecycleKind, surveyId: string) {
  return `${lifecycleStoragePrefix}:${namespace}:${kind}:${surveyId}`;
}

// Preserve Postgres microseconds; Date.parse alone would equate distinct facts.
export function sameLifecycleInstant(a: string | null, b: string | null) {
  if (a === null || b === null) return a === b;
  const canonical = (v: string) =>
    `${new Date(v).toISOString().slice(0, 19)}.${(v.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0")}Z`;
  return (
    instant.safeParse(a).success && instant.safeParse(b).success && canonical(a) === canonical(b)
  );
}
export function receiptMatchesRequest(r: LifecycleReceipt, q: LifecycleRequest) {
  if (
    r.kind !== q.kind ||
    r.survey_id !== q.survey_id ||
    r.operation_id !== q.operation_id ||
    !sameLifecycleInstant(r.field_ended_at, q.field_ended_at)
  )
    return false;
  return r.kind === "end" && q.kind === "end"
    ? r.field_end_mode === q.field_end_mode
    : r.kind === "correct" &&
        q.kind === "correct" &&
        r.field_end_version === q.expected_field_end_version + 1;
}
export function lifecycleMatchesContext(r: LifecycleReceipt, c: LifecycleContext) {
  if (
    r.survey_id !== c.survey_id ||
    c.state === "open" ||
    c.ended_at === null ||
    !sameLifecycleInstant(r.ended_at, c.ended_at) ||
    c.field_end === null
  )
    return false;
  if (r.kind === "end")
    return (
      c.field_end_version === 1 &&
      c.field_end.mode === r.field_end_mode &&
      sameLifecycleInstant(r.field_ended_at, c.field_end.at)
    );
  return (
    c.field_end.mode === "known" &&
    c.field_end_version === r.field_end_version &&
    sameLifecycleInstant(r.field_ended_at, c.field_end.at)
  );
}
export const savedLifecycleOperationSchema = z
  .object({
    request: lifecycleRequestSchema,
    receipt: lifecycleReceiptSchema.optional(),
  })
  .strict()
  .refine((op) => !op.receipt || receiptMatchesRequest(op.receipt, op.request));
export type SavedLifecycleOperation = z.infer<typeof savedLifecycleOperationSchema>;
export function readSavedLifecycleOperation(value: string | null): SavedLifecycleOperation | null {
  try {
    const parsed = savedLifecycleOperationSchema.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
