"use client";

import { useActionState, useState } from "react";
import { startSurvey } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton, WallTimeInput } from "@/components/form-bits";

export function StartSurveyForm({
  siteId,
  options,
}: {
  siteId: string;
  options: { id: string; label: string; depth: number }[];
}) {
  const [state, action] = useActionState<FormState, FormData>(startSurvey, {});
  // One id per mounted form: retries of the same submission cannot duplicate the survey.
  const [clientSyncId] = useState(() => crypto.randomUUID());
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="site_id" value={siteId} />
      <input type="hidden" name="client_sync_id" value={clientSyncId} />
      <Field label="地点（任意）">
        <select name="location_id" defaultValue="" className={inputClass}>
          <option value="">サイト全体</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {"　".repeat(o.depth)}
              {o.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="開始日時">
        <WallTimeInput name="started_at" />
      </Field>
      <details className="text-sm">
        <summary className="cursor-pointer py-2 opacity-70">天候・気温・メモ（任意）</summary>
        <div className="flex flex-col gap-3 pt-2">
          <div className="grid grid-cols-2 gap-2">
            <Field label="天候">
              <input name="weather" maxLength={200} className={inputClass} />
            </Field>
            <Field label="気温 (℃)">
              <input
                name="air_temperature_c"
                type="number"
                inputMode="decimal"
                step="0.1"
                min={-60}
                max={70}
                className={inputClass}
              />
            </Field>
          </div>
          <Field label="メモ">
            <textarea name="notes" rows={2} maxLength={4000} className={inputClass} />
          </Field>
        </div>
      </details>
      <FormError message={state.error} />
      <SubmitButton pendingLabel="開始中…">調査を開始</SubmitButton>
    </form>
  );
}
