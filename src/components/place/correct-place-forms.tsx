"use client";

import { useActionState } from "react";
import { correctObservationPlace, correctSurveyPlace } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";
import { PlaceSelect, type LocationOption, type SiteOption } from "./place-select";

function ReasonField() {
  return (
    <Field label="訂正理由（必須）" hint="例: B地区で実施した調査を誤ってA地区として登録した">
      <textarea name="reason" required rows={2} maxLength={2000} className={inputClass} />
    </Field>
  );
}

export function CorrectSurveyPlaceForm({
  surveyId,
  sites,
  locations,
  currentSiteId,
  currentLocationId,
}: {
  surveyId: string;
  sites: SiteOption[];
  locations: LocationOption[];
  currentSiteId: string | null;
  currentLocationId: string | null;
}) {
  const [state, action] = useActionState<FormState, FormData>(correctSurveyPlace, {});
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="survey_id" value={surveyId} />
      <PlaceSelect
        sites={sites}
        locations={locations}
        initialSiteId={currentSiteId}
        initialLocationId={currentLocationId}
      />
      <ReasonField />
      <FormError message={state.error} />
      <SubmitButton pendingLabel="訂正中…">場所を訂正して履歴に記録</SubmitButton>
    </form>
  );
}

export function CorrectObservationPlaceForm({
  observationId,
  siteId,
  locations,
  currentLocationId,
}: {
  observationId: string;
  siteId: string;
  locations: LocationOption[];
  currentLocationId: string | null;
}) {
  const [state, action] = useActionState<FormState, FormData>(correctObservationPlace, {});
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="observation_id" value={observationId} />
      <PlaceSelect
        sites={[]}
        locations={locations}
        initialSiteId={siteId}
        initialLocationId={currentLocationId}
        lockSite
      />
      <ReasonField />
      <FormError message={state.error} />
      <SubmitButton pendingLabel="訂正中…">地点を訂正して履歴に記録</SubmitButton>
    </form>
  );
}
