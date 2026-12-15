"use client";

import { useActionState, useState } from "react";
import { updateSite } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";

export function SiteEditForm({
  site,
}: {
  site: { id: string; name: string; description: string | null };
}) {
  const [state, action] = useActionState<FormState, FormData>(updateSite, {});
  const [name, setName] = useState(site.name);
  const [description, setDescription] = useState(site.description ?? "");
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="site_id" value={site.id} />
      <Field label="サイト名">
        <input
          name="name"
          required
          maxLength={200}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={inputClass}
          autoComplete="off"
        />
      </Field>
      <Field label="説明">
        <textarea
          name="description"
          rows={5}
          maxLength={4000}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          className={inputClass}
        />
      </Field>
      <FormError message={state.error} />
      <SubmitButton>変更を保存</SubmitButton>
    </form>
  );
}
