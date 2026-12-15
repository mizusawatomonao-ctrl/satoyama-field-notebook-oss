"use client";

import { useActionState } from "react";
import { correctObservationTime } from "@/lib/field/actions";
import {
  OBSERVED_AT_SOURCE_LABELS,
  OBSERVED_AT_SOURCE_VALUES,
  type FormState,
} from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton, WallTimeInput } from "@/components/form-bits";

const SELECTABLE = OBSERVED_AT_SOURCE_VALUES.filter((v) => v !== "unknown" && v !== "device_clock");

export function CorrectObservationTimeForm({
  observationId,
  timeZone,
  currentObservedAt,
}: {
  observationId: string;
  timeZone: string;
  currentObservedAt: string;
}) {
  const [state, action] = useActionState<FormState, FormData>(correctObservationTime, {});
  return (
    <form action={action} className="flex flex-col gap-3" data-testid="correct-time-form">
      <input type="hidden" name="observation_id" value={observationId} />
      <Field label="観察日時（訂正後）">
        <WallTimeInput
          name="observed_at"
          timeZone={timeZone}
          defaultInstant={currentObservedAt}
          withSeconds
        />
      </Field>
      <Field label="この日時の根拠">
        <select name="observed_at_source" defaultValue="manual" className={inputClass}>
          {SELECTABLE.map((v) => (
            <option key={v} value={v}>
              {OBSERVED_AT_SOURCE_LABELS[v]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="訂正理由（必須）" hint="例: 現地記録と照合した結果、別日の写真だった">
        <textarea name="reason" required rows={2} maxLength={2000} className={inputClass} />
      </Field>
      <FormError message={state.error} />
      <SubmitButton pendingLabel="訂正中…">日時を訂正して履歴に記録</SubmitButton>
    </form>
  );
}
