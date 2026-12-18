"use client";

import { useActionState } from "react";
import { updateOfficialSurveyMetadata } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";

export function OfficialSurveyMetadataForm({
  surveyId,
  fields,
}: {
  surveyId: string;
  fields: {
    weather: string | null;
    air_temperature_c: number | null;
    notes: string | null;
    updated_at: string;
  };
}) {
  const [state, action] = useActionState<FormState, FormData>(updateOfficialSurveyMetadata, {});
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="survey_id" value={surveyId} />
      <input type="hidden" name="updated_at" value={fields.updated_at} />
      <Field label="天候">
        <input
          name="weather"
          className={inputClass}
          defaultValue={fields.weather ?? ""}
          maxLength={200}
        />
      </Field>
      <Field label="気温（℃）">
        <input
          name="air_temperature_c"
          type="number"
          step="0.01"
          min={-60}
          max={70}
          className={inputClass}
          defaultValue={fields.air_temperature_c ?? ""}
        />
      </Field>
      <Field label="備考">
        <textarea
          name="notes"
          className={inputClass}
          defaultValue={fields.notes ?? ""}
          maxLength={4000}
        />
      </Field>
      <FormError message={state.error} />
      <SubmitButton>調査情報を保存</SubmitButton>
    </form>
  );
}
