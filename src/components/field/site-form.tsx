"use client";

import { useActionState } from "react";
import { createSite } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";

export function SiteForm() {
  const [state, action] = useActionState<FormState, FormData>(createSite, {});
  return (
    <form action={action} className="flex flex-col gap-3">
      <Field label="サイト名">
        <input name="name" required maxLength={200} className={inputClass} autoComplete="off" />
      </Field>
      <Field label="説明（任意）">
        <textarea name="description" rows={2} maxLength={4000} className={inputClass} />
      </Field>
      <FormError message={state.error} />
      <SubmitButton>サイトを作成</SubmitButton>
    </form>
  );
}
