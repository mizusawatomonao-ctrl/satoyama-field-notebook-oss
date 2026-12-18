"use client";

import { useActionState } from "react";
import { correctProgramName } from "@/lib/field/actions";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";

export function ProgramNameForm({ program }: { program: { id: string; name: string } }) {
  const [state, action] = useActionState<FormState, FormData>(correctProgramName, {});
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="program_id" value={program.id} />
      <input type="hidden" name="expected_name" value={program.name} />
      <Field label="Program名">
        <input
          name="name"
          className={inputClass}
          defaultValue={program.name}
          maxLength={200}
          required
        />
      </Field>
      <Field label="訂正理由">
        <input name="reason" className={inputClass} maxLength={2000} required />
      </Field>
      <FormError message={state.error} />
      <SubmitButton>Program名を保存</SubmitButton>
    </form>
  );
}
