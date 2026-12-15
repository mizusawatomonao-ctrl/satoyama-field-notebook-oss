import { z } from "zod";

export const ARCHIVE_REASON_CHOICES = {
  archive_observation: [
    "誤って登録した",
    "重複して登録した",
    "正しい調査へ整理したため不要",
    "調査対象外だった",
    "その他",
  ],
  restore_observation: [
    "誤ってアーカイブした",
    "内容を再確認して有効と判断した",
    "訂正するため一時的に復元する",
    "その他",
  ],
  archive_survey: [
    "誤って作成した",
    "Observationを正しいSurveyへ移して不要になった",
    "重複して作成した",
    "その他",
  ],
  restore_survey: [
    "誤ってアーカイブした",
    "内容を再確認して有効と判断した",
    "訂正作業のため復元する",
    "その他",
  ],
} as const;
export type ArchiveOperation = keyof typeof ARCHIVE_REASON_CHOICES;

export const ARCHIVED_WRITE_MESSAGE =
  "アーカイブ済みの観察または調査には変更できません。調査、観察の順に復元してから再試行してください。未送信のデータは保持されています。";
export const ARCHIVE_UNAVAILABLE_MESSAGE =
  "この操作は利用できません。ページを再読み込みして確認してください。";
export const ARCHIVE_RETRY_MESSAGE =
  "操作の完了を確認できませんでした。同じ内容で再試行するか、ページを再読み込みして状態を確認してください。";

/** UI values are human text, not a permanent database reason-code taxonomy. */
export function canonicalArchiveReason(
  operation: ArchiveOperation,
  choice: unknown,
  other: unknown,
): { reason: string } | { error: string } {
  if (
    typeof choice !== "string" ||
    !(ARCHIVE_REASON_CHOICES[operation] as readonly string[]).includes(choice)
  ) {
    return { error: "理由を選択してください。" } as const;
  }
  const text = typeof other === "string" ? other.trim() : "";
  if (choice === "その他" && !text)
    return { error: "その他の具体的な理由を入力してください。" } as const;
  const reason = choice === "その他" ? `その他: ${text}` : choice;
  if (Array.from(reason).length > 2000)
    return { error: "理由は2000文字以内で入力してください。" } as const;
  return { reason } as const;
}

export function parseArchiveRequest(
  operation: ArchiveOperation,
  form: FormData,
): { target_id: string; request_id: string; reason: string } | { error: string } {
  const ids = z.object({ target_id: z.uuid(), request_id: z.uuid() }).safeParse({
    target_id: form.get("target_id"),
    request_id: form.get("request_id"),
  });
  if (!ids.success)
    return { error: "操作情報が不正です。ページを再読み込みしてください。" } as const;
  if (form.get("confirmed") !== "on") return { error: "操作内容を確認してください。" } as const;
  const reason = canonicalArchiveReason(
    operation,
    form.get("reason_choice"),
    form.get("reason_other"),
  );
  return "error" in reason ? reason : { ...ids.data, reason: reason.reason };
}

const errors: Record<string, { code: string; message: string }> = {
  archive_recovery_reason_required: {
    code: "22023",
    message: "理由を選択し、その他の場合は2000文字以内の具体的な理由を入力してください。",
  },
  archive_recovery_invalid_request: {
    code: "22023",
    message: "操作情報が不正です。ページを再読み込みしてください。",
  },
  archive_recovery_unavailable: { code: "42501", message: ARCHIVE_UNAVAILABLE_MESSAGE },
  archive_recovery_v1_required: { code: "42501", message: ARCHIVE_UNAVAILABLE_MESSAGE },
  archive_recovery_already_archived: {
    code: "23514",
    message: "既にアーカイブされています。ページを再読み込みしてください。",
  },
  archive_recovery_not_archived: {
    code: "23514",
    message: "既に有効な状態です。ページを再読み込みしてください。",
  },
  archive_recovery_active_observations: {
    code: "23514",
    message:
      "有効な観察が残っています。各観察の所属調査を訂正するか、アーカイブしてから再試行してください。",
  },
  archive_recovery_request_conflict: {
    code: "23505",
    message: "この操作情報は別の内容で使用されています。ページを再読み込みしてください。",
  },
  archive_recovery_lifecycle_conflict: {
    code: "23514",
    message:
      "現在の状態では操作できません。親の調査・サイトの状態を確認し、ページを再読み込みして再試行してください。",
  },
};

export function archiveRecoveryError(error: { code?: string; message?: string } | null): string {
  const known =
    error?.message && Object.hasOwn(errors, error.message) ? errors[error.message] : undefined;
  if (known && error?.code === known.code) return known.message;
  if (error?.code === "22P02") return errors.archive_recovery_invalid_request.message;
  if (error?.code === "42501") return ARCHIVE_UNAVAILABLE_MESSAGE;
  return ARCHIVE_RETRY_MESSAGE;
}

export function surveyLifecycle(survey: { archived_at: string | null; ended_at: string | null }) {
  return survey.archived_at !== null ? "archived" : survey.ended_at !== null ? "ended" : "open";
}
