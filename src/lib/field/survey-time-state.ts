import {
  sameSurveyTimeInput,
  surveyTimeReviewSchema,
  SURVEY_TIME_UNCERTAIN,
  type SurveyTimeInput,
  type SurveyTimeReview,
  type SurveyTimeFailure,
} from "./survey-time-contract";
import { z } from "zod";

export type SurveyTimeState = {
  status:
    "editing" | "reviewing" | "reviewed" | "submitting" | "succeeded" | "uncertain" | "unavailable";
  requestId: string;
  review?: SurveyTimeReview;
  confirmed: boolean;
  error?: string;
};
export type SurveyTimeEvent =
  | { type: "edit"; requestId: string }
  | { type: "review" }
  | { type: "reviewed"; review: SurveyTimeReview }
  | { type: "confirm"; confirmed: boolean }
  | { type: "submit"; input: SurveyTimeInput }
  | { type: "failure"; failure: SurveyTimeFailure }
  | { type: "restore"; review: SurveyTimeReview; confirmed: boolean }
  | { type: "success" };

export function surveyTimeReducer(state: SurveyTimeState, event: SurveyTimeEvent): SurveyTimeState {
  const busy = state.status === "reviewing" || state.status === "submitting";
  switch (event.type) {
    case "edit":
      if (busy || state.status === "uncertain" || state.status === "unavailable") return state;
      return { status: "editing", requestId: event.requestId, confirmed: false };
    case "review":
      return state.status === "editing"
        ? { ...state, status: "reviewing", error: undefined }
        : state;
    case "reviewed":
      return state.status === "reviewing" && event.review.input.requestId === state.requestId
        ? { ...state, status: "reviewed", review: event.review, confirmed: false, error: undefined }
        : state;
    case "confirm":
      return state.status === "reviewed" ? { ...state, confirmed: event.confirmed } : state;
    case "submit":
      if (
        (state.status !== "reviewed" && state.status !== "uncertain") ||
        !state.review ||
        !sameSurveyTimeInput(state.review.input, event.input) ||
        (state.review.confirmationRequired && !state.confirmed)
      )
        return state;
      return { ...state, status: "submitting", error: undefined };
    case "failure":
      return {
        ...state,
        status: event.failure.status,
        error: event.failure.error,
        review: event.failure.status === "editing" ? undefined : state.review,
        confirmed: event.failure.status === "editing" ? false : state.confirmed,
      };
    case "restore":
      return {
        status: "uncertain",
        requestId: event.review.input.requestId,
        review: event.review,
        confirmed: event.confirmed,
        error: SURVEY_TIME_UNCERTAIN,
      };
    case "success":
      return {
        ...state,
        status: "succeeded",
        review: undefined,
        confirmed: false,
        error: undefined,
      };
  }
}

/** Per-tab recovery only, saved BEFORE dispatch. Never automatically submitted or added to Offline Queue. */
export function pendingSurveyTimeKey(surveyId: string, context: string) {
  return `survey-time-pending:${context}:${surveyId}`;
}
export function hasOtherPendingSurveyTime(keys: string[], surveyId: string, currentKey: string) {
  return keys.some(
    (key) =>
      key !== currentKey && key.startsWith("survey-time-pending:") && key.endsWith(`:${surveyId}`),
  );
}
const pendingSchema = z.object({ review: surveyTimeReviewSchema, confirmed: z.boolean() });
export function parsePendingSurveyTime(value: string | null, surveyId: string) {
  try {
    const parsed = pendingSchema.safeParse(JSON.parse(value ?? "null"));
    return parsed.success &&
      parsed.data.review.input.surveyId === surveyId &&
      (!parsed.data.review.confirmationRequired || parsed.data.confirmed)
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}
