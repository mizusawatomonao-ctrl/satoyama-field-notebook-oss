import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { getOfficialSessionManagementContext } from "./session-management";
import {
  endRequestSchema,
  correctionRequestSchema,
  endRpcResultSchema,
  correctionRpcResultSchema,
  receiptMatchesRequest,
  deniedLifecycleMessage,
  uncertainLifecycleMessage,
  type LifecycleKind,
  type LifecycleReceipt,
  type LifecycleResult,
} from "./official-session-lifecycle-contract";

function failure(error: { code?: string; message?: string }): LifecycleResult {
  if (error.code === "42501") return { kind: "denied", error: deniedLifecycleMessage };
  if (error.code === "22023" && error.message === "operation_id_reuse_conflict")
    return {
      kind: "conflict",
      error: "この操作 ID は異なる内容で使用されています。保存した操作の内容は変更できません。",
    };
  if (
    error.code === "23514" &&
    [
      "session_already_ended",
      "session_not_endable",
      "field_end_version_conflict",
      "field_end_unchanged",
    ].includes(error.message ?? "")
  )
    return {
      kind: "changed",
      error:
        "セッションの状態・現地終了時刻が変更されています。管理情報を更新して確認してください。自動で上書きしません。",
    };
  if (
    error.code === "22023" &&
    [
      "official_session_operation_id_required",
      "official_session_end_reason_required",
      "field_end_known_shape_invalid",
      "field_end_before_start",
      "field_end_after_close",
      "field_end_unknown_shape_invalid",
      "field_end_mode_invalid",
      "field_end_correction_shape_invalid",
    ].includes(error.message ?? "")
  )
    return {
      kind: "invalid",
      error:
        "現地終了時刻・理由・根拠を確認してください。開始より前や記録受付終了より後の時刻は指定できません。",
    };
  return { kind: "uncertain", error: uncertainLifecycleMessage };
}
export async function submitOfficialLifecycle(
  client: SupabaseClient<Database>,
  kind: LifecycleKind,
  raw: unknown,
): Promise<LifecycleResult> {
  const parsed = (kind === "end" ? endRequestSchema : correctionRequestSchema).safeParse(raw);
  if (!parsed.success)
    return { kind: "invalid", error: "入力内容・操作 ID・現地終了時刻を確認してください。" };
  const q = parsed.data;
  // Fresh authorized, bounded context only. This is terminal on failure; no raw fallback.
  const context = await getOfficialSessionManagementContext(client, q.survey_id);
  if (!context) return { kind: "denied", error: deniedLifecycleMessage };
  try {
    const { data, error } =
      q.kind === "end"
        ? await client.rpc("end_official_survey", {
            p_survey_id: q.survey_id,
            p_field_end_mode: q.field_end_mode,
            p_field_ended_at: q.field_ended_at,
            p_field_end_unknown_reason: q.field_end_unknown_reason,
            p_reason: q.reason,
            p_operation_id: q.operation_id,
          })
        : await client.rpc("correct_official_survey_field_end", {
            p_survey_id: q.survey_id,
            p_expected_field_end_version: q.expected_field_end_version,
            p_field_ended_at: q.field_ended_at,
            p_source: q.source,
            p_reason: q.reason,
            p_operation_id: q.operation_id,
          });
    if (error) return failure(error);
    let receipt: LifecycleReceipt;
    if (q.kind === "end") {
      const result = endRpcResultSchema.safeParse(data);
      if (
        !result.success ||
        Date.parse(result.data.ended_at) < Date.parse(context.started_at) ||
        (result.data.field_ended_at !== null &&
          Date.parse(result.data.field_ended_at) < Date.parse(context.started_at))
      )
        return { kind: "uncertain", error: uncertainLifecycleMessage };
      receipt = {
        kind: "end",
        survey_id: result.data.survey_id,
        operation_id: result.data.operation_id,
        field_end_mode: result.data.field_end_mode,
        field_ended_at: result.data.field_ended_at,
        ended_at: result.data.ended_at,
      };
    } else {
      const result = correctionRpcResultSchema.safeParse(data);
      if (
        !result.success ||
        context.ended_at === null ||
        Date.parse(result.data.field_ended_at) < Date.parse(context.started_at) ||
        Date.parse(result.data.field_ended_at) > Date.parse(context.ended_at)
      )
        return { kind: "uncertain", error: uncertainLifecycleMessage };
      receipt = {
        kind: "correct",
        survey_id: result.data.survey_id,
        operation_id: result.data.operation_id,
        field_ended_at: result.data.field_ended_at,
        field_end_version: result.data.field_end_version,
        ended_at: context.ended_at,
      };
    }
    if (!receiptMatchesRequest(receipt, q))
      return { kind: "uncertain", error: uncertainLifecycleMessage };
    return { receipt };
  } catch {
    return { kind: "uncertain", error: uncertainLifecycleMessage };
  }
}
