"use client";

import { useActionState } from "react";
import { createLocation, updateLocation } from "@/lib/field/actions";
import { LOCATION_TYPES, LOCATION_TYPE_LABELS, type FormState } from "@/lib/field/schemas";
import type { LocationRow } from "@/lib/supabase/database.types";
import { Field, FormError, inputClass, secondaryButtonClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";

export function LocationForm({
  siteId,
  options,
  location,
}: {
  siteId: string;
  options: { id: string; label: string; depth: number }[];
  location?: Pick<LocationRow, "id" | "code" | "name" | "location_type" | "parent_location_id">;
}) {
  const [state, action] = useActionState<FormState, FormData>(
    location ? updateLocation : createLocation,
    {},
  );
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="site_id" value={siteId} />
      {location && <input type="hidden" name="location_id" value={location.id} />}
      <div className="grid grid-cols-3 gap-2">
        <Field label="コード">
          <input
            name="code"
            maxLength={50}
            defaultValue={location?.code ?? ""}
            placeholder="A-1"
            className={inputClass}
          />
        </Field>
        <div className="col-span-2">
          <Field label="地点名">
            <input
              name="name"
              required
              maxLength={200}
              defaultValue={location?.name ?? ""}
              className={inputClass}
            />
          </Field>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field label="種別">
          <select
            name="location_type"
            defaultValue={location?.location_type ?? "subarea"}
            className={inputClass}
          >
            {LOCATION_TYPES.map((t) => (
              <option key={t} value={t}>
                {LOCATION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="親地点">
          <select
            name="parent_location_id"
            defaultValue={location?.parent_location_id ?? ""}
            className={inputClass}
          >
            <option value="">（なし＝最上位）</option>
            {options
              .filter((o) => o.id !== location?.id)
              .map((o) => (
                <option key={o.id} value={o.id}>
                  {"　".repeat(o.depth)}
                  {o.label}
                </option>
              ))}
          </select>
        </Field>
      </div>
      <FormError message={state.error} />
      <SubmitButton className={secondaryButtonClass}>
        {location ? "地点の変更を保存" : "地点を追加"}
      </SubmitButton>
    </form>
  );
}
