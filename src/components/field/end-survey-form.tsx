"use client";

import { useActionState } from "react";
import { endSurvey } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, secondaryButtonClass } from "@/components/ui";
import { SubmitButton, WallTimeInput } from "@/components/form-bits";

export function EndSurveyForm({ surveyId, timeZone }: { surveyId: string; timeZone: string }) {
  const [state, action] = useActionState<FormState, FormData>(endSurvey, {});
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="survey_id" value={surveyId} />
      <Field label="終了日時">
        <WallTimeInput name="ended_at" timeZone={timeZone} />
      </Field>
      <FormError message={state.error} />
      <SubmitButton className={secondaryButtonClass} pendingLabel="終了中…">
        調査を終了
      </SubmitButton>
    </form>
  );
}
