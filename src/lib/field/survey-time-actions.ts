"use server";

import { surveyWriteError } from "./archive-write-guard";
import { z } from "zod";
import { unstable_rethrow } from "next/navigation";
import { revalidatePath } from "next/cache";
import { verifySession } from "@/lib/auth/dal";
import { eligibleSurveyTimeOwner, readSurveyTime, surveyTimeActor } from "./survey-time";
import { openSurveyTimeReview, sealSurveyTimeReview } from "./survey-time-seal";
import {
  surveyTimeInputSchema,
  surveyTimeProposal,
  sameSurveyTimeInput,
  surveyTimeError,
  SURVEY_TIME_UNAVAILABLE,
  SURVEY_TIME_REVIEW_AGAIN,
  type SurveyTimeReviewResult,
  type SurveyTimeSubmitResult,
} from "./survey-time-contract";

export async function reviewSurveyTime(raw: unknown): Promise<SurveyTimeReviewResult> {
  const parsed = surveyTimeInputSchema.safeParse(raw);
  if (!parsed.success)
    return {
      status: "editing",
      error: "日時・タイムゾーン・訂正理由（1〜2000文字）を確認してください。",
    };
  const input = parsed.data;
  try {
    const { user, supabase } = await verifySession();
    const writeError = await surveyWriteError(supabase, input.surveyId);
    if (writeError) return { status: "unavailable", error: writeError };
    const [identity, survey] = await Promise.all([
      surveyTimeActor(supabase, user),
      readSurveyTime(supabase, input.surveyId),
    ]);
    if (
      !identity ||
      !survey ||
      !eligibleSurveyTimeOwner(user.id, identity.actor, survey) ||
      !survey.ended_at ||
      survey.archived_at
    )
      return { status: "unavailable", error: SURVEY_TIME_UNAVAILABLE };
    const proposal = surveyTimeProposal(input, { ...survey, ended_at: survey.ended_at });
    if ("error" in proposal) return { status: "editing", error: proposal.error };
    const result = await supabase.rpc("review_survey_time_v1", {
      p_survey_id: input.surveyId,
      p_started_at: proposal.startedAt,
      p_ended_at: proposal.endedAt,
      p_request_id: input.requestId,
    });
    if (result.error) return surveyTimeError(result.error, false);
    const reviewed = z
      .object({
        review_receipt: z.string().regex(/^[0-9a-f]{64}$/),
        outside_observation_count: z.number().int().nonnegative().safe(),
        confirmation_required: z.boolean(),
      })
      .refine((r) => r.confirmation_required === r.outside_observation_count > 0)
      .safeParse(result.data?.[0]);
    if (!reviewed.success) return surveyTimeError(null, false);
    // Do not display before-values from a read that raced the DB review.
    const current = await readSurveyTime(supabase, input.surveyId);
    if (
      !current ||
      current.started_at !== survey.started_at ||
      current.ended_at !== survey.ended_at ||
      current.time_zone !== survey.time_zone ||
      current.archived_at !== survey.archived_at
    )
      return { status: "editing", error: SURVEY_TIME_REVIEW_AGAIN };
    const review = {
      input,
      oldStartedAt: survey.started_at,
      oldEndedAt: survey.ended_at,
      ...proposal,
      outsideCount: reviewed.data.outside_observation_count,
      confirmationRequired: reviewed.data.confirmation_required,
    };
    const token = await sealSurveyTimeReview({
      ...review,
      context: identity.context,
      receipt: reviewed.data.review_receipt,
    });
    return { status: "reviewed", review: { ...review, token } };
  } catch (error) {
    unstable_rethrow(error);
    return surveyTimeError(null, false);
  }
}

export async function submitSurveyTime(raw: unknown): Promise<SurveyTimeSubmitResult> {
  const parsed = z
    .object({ input: surveyTimeInputSchema, token: z.string().max(24000), confirmed: z.boolean() })
    .safeParse(raw);
  if (!parsed.success) return { status: "editing", error: SURVEY_TIME_REVIEW_AGAIN };
  try {
    const { user, supabase } = await verifySession();
    const writeError = await surveyWriteError(supabase, parsed.data.input.surveyId);
    if (writeError) return { status: "unavailable", error: writeError };
    const [identity, reviewed] = await Promise.all([
      surveyTimeActor(supabase, user),
      openSurveyTimeReview(parsed.data.token),
    ]);
    if (!identity) return { status: "unavailable", error: SURVEY_TIME_UNAVAILABLE };
    if (!reviewed || reviewed.context !== identity.context)
      return {
        status: "unavailable",
        error:
          "前の確認を現在のログイン状態で使用できません。新しい訂正を始めず、現在の日時と履歴を確認してください。",
      };
    if (!sameSurveyTimeInput(reviewed.input, parsed.data.input))
      return { status: "editing", error: SURVEY_TIME_REVIEW_AGAIN };
    if (reviewed.confirmationRequired && !parsed.data.confirmed)
      return surveyTimeError({ code: "23514", message: "survey_time_confirmation_required" }, true);
    // Do not preflight current interval/no-op/archive here: it would defeat DB exact replay.
    // RPC rechecks current authority, lifecycle, descendants and receipt under locks.
    const result = await supabase.rpc("correct_survey_time_v1", {
      p_survey_id: reviewed.input.surveyId,
      p_started_at: reviewed.startedAt,
      p_ended_at: reviewed.endedAt,
      p_reason: reviewed.input.reason,
      p_request_id: reviewed.input.requestId,
      p_review_receipt: reviewed.receipt,
      p_confirm_outside_window: parsed.data.confirmed,
    });
    if (result.error || !z.uuid().safeParse(result.data).success)
      return surveyTimeError(result.error, true);
    // Preserve confirmed success even if a cache refresh fails after commit.
    try {
      revalidatePath(`/surveys/${reviewed.input.surveyId}`);
      revalidatePath(`/surveys/${reviewed.input.surveyId}/time`);
      revalidatePath("/sites/[id]", "page");
      revalidatePath("/");
    } catch (error) {
      unstable_rethrow(error);
    }
    return { status: "succeeded", eventId: result.data! };
  } catch (error) {
    unstable_rethrow(error);
    return surveyTimeError(null, true);
  }
}
