import { z } from "zod";
import { instantToWallTime, isValidTimeZone, wallTimeToInstant } from "@/lib/time/zoned";

export const SURVEY_TIME_REASONS = [
  "開始日時の記録間違い",
  "終了日時の記録間違い",
  "日付・時間帯の記録間違い",
  "現地記録と照合して訂正",
  "その他",
] as const;
export const SURVEY_TIME_UNCHANGED = "観察日時と写真の撮影日時は変更されません。";
export const SURVEY_TIME_SUCCESS =
  "調査日時を訂正し、履歴に記録しました。観察・写真の日時は変更していません。";
export const SURVEY_TIME_UNCERTAIN =
  "訂正の完了を確認できません。同じ内容で送信結果を確認してください。結果が分かるまで新しい訂正は開始できません。";
export const SURVEY_TIME_UNAVAILABLE =
  "この調査の日時訂正は利用できません。終了済み・非アーカイブのv1調査と、現在の本人の権限を確認してください。";
export const SURVEY_TIME_REVIEW_AGAIN =
  "調査・観察または確認内容が変わりました。変更内容をもう一度確認してください。";

export const canonicalSurveyTimeReason = (
  choice: unknown,
  other: unknown,
): { reason: string } | { error: string } => {
  if (typeof choice !== "string" || !(SURVEY_TIME_REASONS as readonly string[]).includes(choice))
    return { error: "訂正理由を選択してください。" } as const;
  const text = typeof other === "string" ? other.trim() : "";
  if (choice === "その他" && !text)
    return { error: "その他の具体的な理由を入力してください。" } as const;
  const reason = choice === "その他" ? `その他: ${text}` : choice;
  return Array.from(reason).length <= 2000
    ? ({ reason } as const)
    : ({ error: "訂正理由は2000文字以内で入力してください。" } as const);
};

export const surveyTimeInputSchema = z.object({
  surveyId: z.uuid(),
  requestId: z.uuid(),
  startedWall: z.string().min(1).max(32),
  endedWall: z.string().min(1).max(32),
  timeZone: z.string().refine(isValidTimeZone),
  reason: z
    .string()
    .transform((s) => s.trim())
    .refine((s) => Array.from(s).length >= 1 && Array.from(s).length <= 2000),
});
export type SurveyTimeInput = z.infer<typeof surveyTimeInputSchema>;

/** Preserve the exact original instant (including fractions/DST fold) when its input is untouched. */
function proposedInstant(
  wall: string,
  original: string,
  zone: string,
): { instant: string } | { error: string } {
  const canonicalWall = wall.length === 16 ? `${wall}:00` : wall;
  if (canonicalWall === instantToWallTime(original, zone, true)) return { instant: original };
  const date = wallTimeToInstant(wall, zone);
  if (!date || instantToWallTime(date, zone, true) !== canonicalWall)
    return { error: "終了日時は開始日時以降の有効な日時を入力してください。" }; // Reject normalized seconds and nonexistent DST wall times.

  // Collect the IANA offsets on both sides of nearby transitions, including
  // half-hour and whole-day changes. Do not assume a fold is exactly one hour.
  // Keep this stricter interpretation local to UX-B2; shared helpers are unchanged.
  const offsets = new Set<number>();
  for (let hours = -48; hours <= 48; hours++) {
    const sample = new Date(date.getTime() + hours * 3_600_000);
    const localAsUtc = Date.parse(`${instantToWallTime(sample, zone, true)}Z`);
    if (Number.isFinite(localAsUtc)) offsets.add(localAsUtc - sample.getTime());
  }
  const wallAsUtc = Date.parse(`${canonicalWall}Z`);
  const matches = [...offsets].filter(
    (offset) => instantToWallTime(new Date(wallAsUtc - offset), zone, true) === canonicalWall,
  );
  if (matches.length > 1)
    return {
      error:
        "夏時間などの切り替えにより、この現地時刻は複数の日時に対応します。別の時刻を入力してください。",
    };
  return { instant: date.toISOString() };
}
export function surveyTimeProposal(
  input: SurveyTimeInput,
  current: { started_at: string; ended_at: string; time_zone: string },
): { startedAt: string; endedAt: string } | { error: string } {
  if (input.timeZone !== current.time_zone || !isValidTimeZone(current.time_zone))
    return {
      error: "調査のタイムゾーンを確認できません。ページを再読み込みしてください。",
    } as const;
  const startedAt = proposedInstant(input.startedWall, current.started_at, current.time_zone);
  const endedAt = proposedInstant(input.endedWall, current.ended_at, current.time_zone);
  if ("error" in startedAt) return { error: startedAt.error };
  if ("error" in endedAt) return { error: endedAt.error };
  if (new Date(endedAt.instant).getTime() < new Date(startedAt.instant).getTime())
    return { error: "終了日時は開始日時以降の有効な日時を入力してください。" } as const;
  if (startedAt.instant === current.started_at && endedAt.instant === current.ended_at)
    return { error: "開始日時または終了日時を変更してください。" } as const;
  return { startedAt: startedAt.instant, endedAt: endedAt.instant } as const;
}

export const surveyTimeReviewSchema = z
  .object({
    input: surveyTimeInputSchema,
    oldStartedAt: z.string(),
    oldEndedAt: z.string(),
    startedAt: z.string(),
    endedAt: z.string(),
    outsideCount: z.number().int().nonnegative().safe(),
    confirmationRequired: z.boolean(),
    token: z.string().min(1).max(24000),
  })
  .refine((r) => r.confirmationRequired === r.outsideCount > 0);
export type SurveyTimeReview = z.infer<typeof surveyTimeReviewSchema>;
export type SurveyTimeFailure = {
  status: "editing" | "reviewed" | "uncertain" | "unavailable";
  error: string;
};
export type SurveyTimeReviewResult =
  { status: "reviewed"; review: SurveyTimeReview } | SurveyTimeFailure;
export type SurveyTimeSubmitResult = { status: "succeeded"; eventId: string } | SurveyTimeFailure;

export function sameSurveyTimeInput(a: SurveyTimeInput, b: SurveyTimeInput) {
  return (
    a.surveyId === b.surveyId &&
    a.requestId === b.requestId &&
    a.startedWall === b.startedWall &&
    a.endedWall === b.endedWall &&
    a.timeZone === b.timeZone &&
    a.reason === b.reason
  );
}

const bounded: Record<string, [string, SurveyTimeFailure["status"], string]> = {
  survey_time_invalid_interval: [
    "22023",
    "editing",
    "開始・終了日時を確認し、変更内容をもう一度確認してください。",
  ],
  survey_time_reason_required: ["22023", "editing", "訂正理由を1〜2000文字で入力してください。"],
  survey_time_invalid_request: [
    "22023",
    "unavailable",
    "操作情報が不正です。ページを再読み込みしてください。",
  ],
  survey_time_re_review_required: ["23514", "editing", SURVEY_TIME_REVIEW_AGAIN],
  survey_time_confirmation_required: [
    "23514",
    "reviewed",
    "範囲外の観察がそのまま残ることを確認してください。",
  ],
  survey_time_request_conflict: [
    "23505",
    "unavailable",
    "この操作情報は別の内容で使用されています。履歴と現在の日時を確認してください。",
  ],
  survey_time_ended_active_required: ["23514", "unavailable", SURVEY_TIME_UNAVAILABLE],
  survey_time_v1_required: ["42501", "unavailable", SURVEY_TIME_UNAVAILABLE],
  survey_time_unavailable: ["42501", "unavailable", SURVEY_TIME_UNAVAILABLE],
  survey_time_read_committed_required: [
    "25001",
    "unavailable",
    "現在の接続では訂正できません。管理者へ連絡してください。",
  ],
  survey_time_fields_immutable: [
    "42501",
    "unavailable",
    "訂正を保存できません。現在の記録と履歴を確認し、管理者へ連絡してください。",
  ],
  survey_time_correction_rpc_required: [
    "42501",
    "unavailable",
    "日時訂正の操作情報を確認できません。ページを再読み込みしてください。",
  ],
  survey_time_reopen_forbidden: [
    "42501",
    "unavailable",
    "終了済みの調査は再開できません。終了日時を入力してください。",
  ],
};
export function surveyTimeError(
  error: { code?: string; message?: string } | null,
  submitting: boolean,
): SurveyTimeFailure {
  const known =
    error?.message && Object.hasOwn(bounded, error.message) ? bounded[error.message] : undefined;
  if (known && known[0] === error?.code) return { status: known[1], error: known[2] };
  if (error?.code === "42501" || error?.code === "PGRST301" || error?.code === "PGRST302")
    return { status: "unavailable", error: SURVEY_TIME_UNAVAILABLE };
  if (error?.code === "22P02")
    return { status: "unavailable", error: bounded.survey_time_invalid_request[2] };
  return submitting
    ? { status: "uncertain", error: SURVEY_TIME_UNCERTAIN }
    : {
        status: "editing",
        error: "確認できませんでした。入力内容を保持しています。もう一度確認してください。",
      };
}
