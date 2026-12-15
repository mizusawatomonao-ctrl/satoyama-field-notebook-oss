import { z } from "zod";
import {
  safeRosterEntrySchema,
  sessionRosterSchema,
  type SafeRosterEntry,
  type SessionRoster,
  type MembershipReconciliationReceipt,
} from "./session-management-contract";
import { sameLifecycleInstant } from "./official-session-lifecycle-contract";

export const membershipInstant = z.iso
  .datetime({ offset: true })
  .refine((v) => (v.match(/\.(\d+)/)?.[1].length ?? 0) <= 6);
export const participantCodeSchema = z.uuid().transform((v) => v.toLowerCase());
const role = z.enum(["viewer", "contributor"]);
const reason = z.string().trim().min(1).max(4000);
export const validitySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("until"), valid_until: membershipInstant }).strict(),
  z.object({ mode: z.literal("no_expiry") }).strict(),
]);
const target = { survey_id: participantCodeSchema, participant_code: participantCodeSchema };
export const membershipTargetSchema = z.object(target).strict();
export const membershipRequestSchema = z.discriminatedUnion("mutation", [
  z
    .object({
      ...target,
      mutation: z.enum(["grant", "change"]),
      intent: z
        .object({ role, start_mode: z.literal("server_time"), validity: validitySchema, reason })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...target,
      mutation: z.literal("revoke"),
      intent: z
        .object({ role: z.null(), start_mode: z.null(), validity: z.null(), reason })
        .strict(),
    })
    .strict(),
]);
export const membershipPreSchema = z
  .object({
    generation: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1)
      .nullable(),
    role: role.nullable(),
    stored_status: z.enum(["active", "revoked"]).nullable(),
    valid_from: membershipInstant.nullable(),
    valid_until: membershipInstant.nullable(),
  })
  .strict()
  .refine((p) =>
    p.generation === null
      ? p.role === null &&
        p.stored_status === null &&
        p.valid_from === null &&
        p.valid_until === null
      : p.role !== null &&
        p.stored_status !== null &&
        p.valid_from !== null &&
        (p.valid_until === null || Date.parse(p.valid_until) > Date.parse(p.valid_from)),
  );
export const membershipSnapshotSchema = z
  .object({
    version: z.literal(1),
    ...target,
    mutation: z.enum(["grant", "change", "revoke"]),
    pre: membershipPreSchema,
    intent: z.unknown(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (
      !membershipRequestSchema.safeParse({
        survey_id: s.survey_id,
        participant_code: s.participant_code,
        mutation: s.mutation,
        intent: s.intent,
      }).success ||
      (s.mutation === "revoke" && s.pre.stored_status !== "active") ||
      (s.mutation === "change" && s.pre.generation === null)
    )
      ctx.addIssue({ code: "custom", message: "Invalid snapshot" });
  })
  .transform((s) => ({
    ...membershipRequestSchema.parse({
      survey_id: s.survey_id,
      participant_code: s.participant_code,
      mutation: s.mutation,
      intent: s.intent,
    }),
    version: s.version,
    pre: s.pre,
  }));
export type MembershipRequest = z.infer<typeof membershipRequestSchema>;
export type MembershipPre = z.infer<typeof membershipPreSchema>;
export type MembershipSnapshot = z.infer<typeof membershipSnapshotSchema>;

export const membershipStoragePrefix = "official-session-membership-reconcile:v1";
export function membershipStorageKey(namespace: string, surveyId: string, participantCode: string) {
  return `${membershipStoragePrefix}:${namespace}:${surveyId}:${participantCode}`;
}
export function readMembershipSnapshot(raw: string | null, surveyId: string, code: string) {
  try {
    const s = membershipSnapshotSchema.safeParse(JSON.parse(raw ?? "null"));
    return s.success && s.data.survey_id === surveyId && s.data.participant_code === code
      ? s.data
      : null;
  } catch {
    return null;
  }
}
export function membershipPre(entry: SafeRosterEntry | null): MembershipPre {
  return entry
    ? {
        generation: entry.generation,
        role: entry.role,
        stored_status: entry.stored_status,
        valid_from: entry.valid_from,
        valid_until: entry.valid_until,
      }
    : { generation: null, role: null, stored_status: null, valid_from: null, valid_until: null };
}
export function sameMembershipPre(a: MembershipPre, b: MembershipPre) {
  return (
    a.generation === b.generation &&
    a.role === b.role &&
    a.stored_status === b.stored_status &&
    sameLifecycleInstant(a.valid_from, b.valid_from) &&
    sameLifecycleInstant(a.valid_until, b.valid_until)
  );
}
export function requestedExpiry(q: MembershipRequest) {
  return q.intent.validity?.mode === "until" ? q.intent.validity.valid_until : null;
}
export function meaningfulMembershipChange(q: MembershipRequest, entry: SafeRosterEntry | null) {
  if (q.mutation === "revoke") return entry?.stored_status === "active";
  if (q.mutation === "grant") return entry === null || entry.stored_status === "revoked";
  // Even an expired/scheduled stored-active row needs an explicit role/expiry change.
  return (
    entry?.stored_status === "active" &&
    (entry.role !== q.intent.role || !sameLifecycleInstant(entry.valid_until, requestedExpiry(q)))
  );
}

export const participantCodeMessage =
  "この参加者コードを確認できません。本人から受け取ったコードを確認してください。";
export const membershipDeniedMessage = "現在このセッションの参加者管理操作を利用できません。";
export const membershipInvalidMessage =
  "役割、有効期限、理由を確認してください。変更時は役割または期限の変更が必要です。";
export const membershipUncertainMessage =
  "操作結果を確認できません。変更は再送せず、現在の参加状態を確認します。";
export const membershipStorageMessage =
  "操作結果の確認情報を端末に保存できません。変更は送信していません。";
export const reconciliationMessages = {
  "matching-recorded": "指定した内容と一致する変更記録を確認しました。",
  "inconclusive-current-state":
    "現在の参加状態は確認できましたが、直前の変更が記録されたかは確認できません。自動再送はしていません。",
  inconclusive:
    "現在の参加状態は確認できましたが、直前の操作結果は特定できません。再送は行っていません。",
  "access-unavailable":
    "現在このセッションの参加者管理情報を確認できません。直前の操作結果は未確定です。再送は行っていません。",
} as const;
export type ReconciliationKind = keyof typeof reconciliationMessages;
export const membershipMutationResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("success") }).strict(),
  z.object({ kind: z.enum(["invalid", "denied", "uncertain"]) }).strict(),
]);
export type MembershipMutationResult = z.infer<typeof membershipMutationResultSchema>;
export const membershipPreparedSchema = z.object({ pre: membershipPreSchema }).strict();
export const membershipReconciliationResultSchema = z
  .object({
    kind: z.enum([
      "matching-recorded",
      "inconclusive-current-state",
      "inconclusive",
      "access-unavailable",
    ]),
    roster: sessionRosterSchema.nullable(),
  })
  .strict();
export type MembershipReconciliationResult = z.infer<typeof membershipReconciliationResultSchema>;

export function classifyMembershipEvidence(
  s: MembershipSnapshot,
  roster: SessionRoster,
  receipt: MembershipReconciliationReceipt,
): ReconciliationKind {
  const p = receipt.projection,
    e = receipt.latest_event;
  const current = roster.entries.find((m) => m.participant_code === s.participant_code) ?? null;
  if (
    (p === null) !== (current === null) ||
    (p && current && !sameMembershipPre(membershipPre(p), membershipPre(current)))
  )
    return "inconclusive";
  const n = s.pre.generation ?? 0;
  if ((p?.generation ?? 0) === n) {
    if (
      !sameMembershipPre(membershipPre(p), s.pre) ||
      (p === null && e !== null) ||
      (p &&
        (!e ||
          e.generation !== n ||
          e.status_after !== p.stored_status ||
          !sameLifecycleInstant(e.valid_from, p.valid_from) ||
          !sameLifecycleInstant(e.valid_until, p.valid_until) ||
          (p.stored_status === "active"
            ? e.role_after !== p.role
            : e.action !== "revoked" || e.role_after !== null)))
    )
      return "inconclusive";
    return "inconclusive-current-state";
  }
  if (
    !p ||
    !e ||
    p.participant_code !== s.participant_code ||
    p.generation !== n + 1 ||
    e.generation !== n + 1 ||
    !e.actor_is_current ||
    !e.reason_matches ||
    p.stored_status !== e.status_after ||
    !sameLifecycleInstant(p.valid_from, e.valid_from) ||
    !sameLifecycleInstant(p.valid_until, e.valid_until)
  )
    return "inconclusive";
  if (s.mutation === "revoke") {
    return e.action === "revoked" &&
      e.role_after === null &&
      p.stored_status === "revoked" &&
      p.role === s.pre.role &&
      sameLifecycleInstant(p.valid_from, s.pre.valid_from) &&
      sameLifecycleInstant(p.valid_until, s.pre.valid_until)
      ? "matching-recorded"
      : "inconclusive";
  }
  const action =
    s.pre.stored_status === "active" && s.pre.role !== s.intent.role ? "role_changed" : "granted";
  return e.action === action &&
    p.stored_status === "active" &&
    p.role === s.intent.role &&
    e.role_after === s.intent.role &&
    sameLifecycleInstant(p.valid_until, requestedExpiry(s)) &&
    // 0030's null-start v_at is the event occurrence instant, including microseconds.
    sameLifecycleInstant(p.valid_from, e.occurred_at)
    ? "matching-recorded"
    : "inconclusive";
}
// DB statuses are displayed verbatim alongside Japanese labels; no browser clock override.
export const effectiveMembershipLabels = {
  active: "有効",
  revoked: "取消済み",
  expired: "期限切れ",
  scheduled: "開始前",
} as const;
export { safeRosterEntrySchema };
