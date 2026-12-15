"use client";

import { useActionState, useState } from "react";
import { correctObservationSurvey } from "@/lib/field/actions";
import {
  SURVEY_CORRECTION_REASON_LABELS,
  SURVEY_CORRECTION_REASON_VALUES,
  type FormState,
} from "@/lib/field/schemas";
import type { V1ObservationSurveyTarget } from "@/lib/supabase/database.types";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";
import { formatInstant } from "@/lib/time/zoned";

export function CorrectObservationSurveyForm({
  observationId,
  oldSurveyId,
  requestId,
  targets,
  observedAt,
}: {
  observationId: string;
  oldSurveyId: string;
  requestId: string;
  targets: V1ObservationSurveyTarget[];
  observedAt: string;
}) {
  const [state, action] = useActionState<FormState, FormData>(correctObservationSurvey, {});
  const [targetId, setTargetId] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [outsideConfirmed, setOutsideConfirmed] = useState(false);
  const target = targets.find((candidate) => candidate.survey_id === targetId);
  const observedMs = new Date(observedAt).getTime();
  const outsideRange = Boolean(
    target &&
    (observedMs < new Date(target.started_at).getTime() ||
      (target.ended_at !== null && observedMs > new Date(target.ended_at).getTime())),
  );
  if (targets.length === 0) {
    return (
      <p className="text-sm">
        訂正可能な調査がありません。別Siteの調査へ移す場合は、先に理由付きで地点を「地点なし」に訂正し、所属調査を移してから、移動先Siteの地点を理由付きで設定してください。元の地点は訂正履歴に残ります。
      </p>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-3" data-testid="correct-survey-form">
      <input type="hidden" name="observation_id" value={observationId} />
      <input type="hidden" name="old_survey_id" value={oldSurveyId} />
      <input type="hidden" name="request_id" value={requestId} />
      <Field label="正しい調査">
        <select
          name="new_survey_id"
          required
          value={targetId}
          onChange={(event) => {
            setTargetId(event.target.value);
            setOutsideConfirmed(false);
          }}
          className={inputClass}
        >
          <option value="" disabled>
            調査を選択
          </option>
          {targets.map((target) => (
            <option key={target.survey_id} value={target.survey_id}>
              {target.site_name} ・ {formatInstant(target.started_at, target.time_zone)} ・
              {target.survey_id.slice(0, 8)}
            </option>
          ))}
        </select>
      </Field>
      {target ? (
        <section
          className="rounded-md border border-current/20 p-3 text-sm"
          data-testid="target-time-window"
        >
          <p>移動先の開始: {formatInstant(target.started_at, target.time_zone, true, true)}</p>
          <p>
            移動先の終了:{" "}
            {target.ended_at
              ? formatInstant(target.ended_at, target.time_zone, true, true)
              : "進行中"}
          </p>
          <p>観察日時: {formatInstant(observedAt, target.time_zone, true, true)}</p>
        </section>
      ) : null}
      {outsideRange ? (
        <section
          role="alert"
          className="rounded-md border-2 border-red-600 bg-red-600/10 p-3 text-sm"
          data-testid="observation-outside-survey-warning"
        >
          <p className="font-semibold">観察日時が移動先調査の開始・終了時刻の範囲外です。</p>
          <p className="mt-1">
            日時は自動変更されません。原記録を確認し、この所属調査へ移す場合だけ続けてください。
          </p>
          <label className="mt-2 flex items-start gap-2">
            <input
              type="checkbox"
              checked={outsideConfirmed}
              onChange={(event) => setOutsideConfirmed(event.target.checked)}
            />
            範囲外であることを確認し、この日時のまま訂正する
          </label>
        </section>
      ) : null}
      <Field label="訂正理由（必須）">
        <select
          name="reason_code"
          required
          value={reasonCode}
          onChange={(event) => setReasonCode(event.target.value)}
          className={inputClass}
        >
          <option value="" disabled>
            理由を選択
          </option>
          {SURVEY_CORRECTION_REASON_VALUES.map((value) => (
            <option key={value} value={value}>
              {SURVEY_CORRECTION_REASON_LABELS[value]}
            </option>
          ))}
        </select>
      </Field>
      {reasonCode === "other" ? (
        <Field label="その他の具体的な理由（必須）">
          <textarea name="reason_other" required rows={2} maxLength={1995} className={inputClass} />
        </Field>
      ) : (
        <input type="hidden" name="reason_other" value="" />
      )}
      <p className="text-xs opacity-70">
        観察IDと写真はそのままです。別Siteの調査が表示されない場合は、先に理由付きで地点を「地点なし」に訂正し、所属調査を移してから、移動先Siteの地点を理由付きで設定してください。元の地点は訂正履歴に残ります。未送信の写真がある場合は、送信完了を確認してから訂正してください。
      </p>
      <FormError message={state.error} />
      <SubmitButton pendingLabel="訂正中…" disabled={outsideRange && !outsideConfirmed}>
        所属調査を訂正して履歴に記録
      </SubmitButton>
    </form>
  );
}
