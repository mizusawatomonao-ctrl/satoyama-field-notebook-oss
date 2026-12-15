"use client";

import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import { reviewSurveyTime, submitSurveyTime } from "@/lib/field/survey-time-actions";
import {
  canonicalSurveyTimeReason,
  SURVEY_TIME_REASONS,
  SURVEY_TIME_UNCHANGED,
  surveyTimeError,
  type SurveyTimeInput,
} from "@/lib/field/survey-time-contract";
import {
  parsePendingSurveyTime,
  hasOtherPendingSurveyTime,
  pendingSurveyTimeKey,
  surveyTimeReducer,
} from "@/lib/field/survey-time-state";
import { WallTimeInput } from "@/components/form-bits";
import { Field, FormError, inputClass, buttonClass, secondaryButtonClass } from "@/components/ui";
import { formatInstant } from "@/lib/time/zoned";

const subscribeHydration = () => () => {};

export function SurveyTimeForm({
  surveyId,
  startedAt,
  endedAt,
  timeZone,
  context,
  canCorrect,
  requestId,
}: {
  surveyId: string;
  startedAt: string;
  endedAt: string;
  timeZone: string;
  context: string;
  canCorrect: boolean;
  requestId: string;
}) {
  const [state, dispatch] = useReducer(surveyTimeReducer, {
    status: "editing",
    requestId,
    confirmed: false,
  });
  const [choice, setChoice] = useState("");
  const [other, setOther] = useState("");
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    () => true,
    () => false,
  );
  const [transitionPending, startTransition] = useTransition();
  const inFlight = useRef(false);
  const storageKey = pendingSurveyTimeKey(surveyId, context);
  const busy = transitionPending || state.status === "reviewing" || state.status === "submitting";

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      const pending = parsePendingSurveyTime(raw, surveyId);
      if (pending) dispatch({ type: "restore", ...pending });
      else if (raw)
        dispatch({
          type: "failure",
          failure: {
            status: "unavailable",
            error:
              "保留中の訂正情報を読み取れません。新しい訂正を始めず、現在の日時と履歴を確認してください。",
          },
        });
      else if (hasOtherPendingSurveyTime(Object.keys(sessionStorage), surveyId, storageKey))
        dispatch({
          type: "failure",
          failure: {
            status: "unavailable",
            error:
              "別のログイン状態で送信結果が不明な訂正が残っています。新しい訂正を始めず、元のアカウントで現在の日時と履歴を確認してください。",
          },
        });
    } catch {
      dispatch({
        type: "failure",
        failure: {
          status: "unavailable",
          error: "再送情報を保持できません。ブラウザーの保存設定を確認して再読み込みしてください。",
        },
      });
    }
  }, [storageKey, surveyId]);

  const review = state.review;
  const edit = () => dispatch({ type: "edit", requestId: crypto.randomUUID() });
  const performReview = (form: FormData) => {
    if (inFlight.current || state.status !== "editing") return;
    const reason = canonicalSurveyTimeReason(form.get("reason_choice"), form.get("reason_other"));
    if ("error" in reason) {
      dispatch({ type: "failure", failure: { status: "editing", error: reason.error } });
      return;
    }
    const input: SurveyTimeInput = {
      surveyId,
      requestId: state.requestId,
      startedWall: String(form.get("started_at") ?? ""),
      endedWall: String(form.get("ended_at") ?? ""),
      timeZone,
      reason: reason.reason,
    };
    inFlight.current = true;
    dispatch({ type: "review" });
    startTransition(async () => {
      try {
        const result = await reviewSurveyTime(input);
        if ("review" in result) dispatch({ type: "reviewed", review: result.review });
        else dispatch({ type: "failure", failure: result });
      } catch {
        dispatch({ type: "failure", failure: surveyTimeError(null, false) });
      } finally {
        inFlight.current = false;
      }
    });
  };
  const submit = () => {
    if (
      inFlight.current ||
      !review ||
      (state.status !== "reviewed" && state.status !== "uncertain") ||
      (review.confirmationRequired && !state.confirmed)
    )
      return;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ review, confirmed: state.confirmed }));
    } catch {
      dispatch({
        type: "failure",
        failure: {
          status: state.status === "uncertain" ? "uncertain" : "reviewed",
          error:
            "再送情報を保持できないため送信していません。ブラウザーの保存設定を確認してください。",
        },
      });
      return;
    }
    inFlight.current = true;
    dispatch({ type: "submit", input: review.input });
    startTransition(async () => {
      try {
        const result = await submitSurveyTime({
          input: review.input,
          token: review.token,
          confirmed: state.confirmed,
        });
        if (result.status === "succeeded") {
          try {
            sessionStorage.removeItem(storageKey);
          } catch {
            /* A retained exact replay remains safe. */
          }
          dispatch({ type: "success" });
          // A fresh detail document displays the saved times and verifies the event under current RLS.
          window.location.replace(`/surveys/${surveyId}?corrected=${result.eventId}`);
        } else {
          // Only a definite rejected operation unlocks editing. Unknown results retain the exact successful review.
          if (result.status === "editing" || result.status === "reviewed")
            sessionStorage.removeItem(storageKey);
          dispatch({ type: "failure", failure: result });
        }
      } catch {
        dispatch({ type: "failure", failure: surveyTimeError(null, true) });
      } finally {
        inFlight.current = false;
      }
    });
  };

  return (
    <div className="space-y-3" data-testid="survey-time-form" data-state={state.status}>
      <p className="text-sm">現在の開始日時: {formatInstant(startedAt, timeZone, false, true)}</p>
      <p className="text-sm">現在の終了日時: {formatInstant(endedAt, timeZone, false, true)}</p>
      <p className="text-xs opacity-70">タイムゾーン: {timeZone}</p>
      {canCorrect ? (
        <form
          action={performReview}
          onReset={(e) => e.preventDefault()}
          hidden={state.status !== "editing" && state.status !== "reviewing"}
        >
          <fieldset disabled={!hydrated || busy} className="space-y-3" onChange={edit}>
            <Field label="訂正後の開始日時">
              <WallTimeInput
                name="started_at"
                timeZone={timeZone}
                defaultInstant={startedAt}
                withSeconds
              />
            </Field>
            <Field label="訂正後の終了日時">
              <WallTimeInput
                name="ended_at"
                timeZone={timeZone}
                defaultInstant={endedAt}
                withSeconds
              />
            </Field>
            <Field label="訂正理由（必須）">
              <select
                name="reason_choice"
                required
                value={choice}
                onChange={(e) => setChoice(e.target.value)}
                className={inputClass}
              >
                <option value="" disabled>
                  理由を選択
                </option>
                {SURVEY_TIME_REASONS.map((reason) => (
                  <option key={reason} value={reason}>
                    {reason === "その他" ? "その他（自由記述必須）" : reason}
                  </option>
                ))}
              </select>
            </Field>
            {choice === "その他" ? (
              <Field label="その他の具体的な理由（必須）">
                <textarea
                  name="reason_other"
                  required
                  rows={3}
                  value={other}
                  onChange={(e) => setOther(e.target.value)}
                  className={inputClass}
                />
              </Field>
            ) : (
              <input type="hidden" name="reason_other" value="" />
            )}
            <p className="text-sm">{SURVEY_TIME_UNCHANGED}</p>
            <button type="submit" className={buttonClass} disabled={!hydrated || busy}>
              {busy ? "確認中…" : "変更内容を確認"}
            </button>
          </fieldset>
        </form>
      ) : (
        <p className="text-sm">この調査は日時訂正できません。履歴は閲覧できます。</p>
      )}
      {review ? (
        <section className="space-y-3 text-sm" data-testid="survey-time-review">
          <p>
            開始日時: {formatInstant(review.oldStartedAt, timeZone, false, true)} →{" "}
            {formatInstant(review.startedAt, timeZone, false, true)}
          </p>
          <p>
            終了日時: {formatInstant(review.oldEndedAt, timeZone, false, true)} →{" "}
            {formatInstant(review.endedAt, timeZone, false, true)}
          </p>
          <p className="whitespace-pre-wrap break-words">訂正理由: {review.input.reason}</p>
          <p>{SURVEY_TIME_UNCHANGED}</p>
          <p>
            {review.outsideCount === 0
              ? "新しい調査時間の範囲外となる観察記録はありません。"
              : `新しい調査時間の範囲外となる観察記録が${review.outsideCount}件あります。`}
          </p>
          <p>
            アーカイブ済みの観察も判定に含まれます。観察日時や写真の撮影日時は自動変更されません。
          </p>
          {review.confirmationRequired ? (
            <label className="flex min-h-11 items-start gap-2">
              <input
                type="checkbox"
                checked={state.confirmed}
                disabled={busy || state.status !== "reviewed"}
                onChange={(e) => dispatch({ type: "confirm", confirmed: e.target.checked })}
              />
              範囲外の観察はそのまま残ることを理解し、この訂正を行います。
            </label>
          ) : null}
          <div className="flex flex-col gap-2">
            {state.status === "reviewed" ? (
              <button type="button" className={secondaryButtonClass} disabled={busy} onClick={edit}>
                戻って修正
              </button>
            ) : null}
            {state.status !== "unavailable" ? (
              <button
                type="button"
                className={buttonClass}
                onClick={submit}
                disabled={busy || (review.confirmationRequired && !state.confirmed)}
              >
                {busy
                  ? "訂正中…"
                  : state.status === "uncertain"
                    ? "同じ内容で送信結果を確認"
                    : "訂正を確定"}
              </button>
            ) : null}
          </div>
        </section>
      ) : null}
      <FormError message={state.error} />
      {state.status === "succeeded" ? (
        <p role="status">訂正を記録しました。最新の調査日時と履歴を取得しています。</p>
      ) : null}
    </div>
  );
}
