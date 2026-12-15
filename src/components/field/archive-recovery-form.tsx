"use client";

import { useActionState, useRef, useState } from "react";
import {
  archiveObservation,
  restoreObservation,
  archiveSurvey,
  restoreSurvey,
} from "@/lib/field/actions";
import {
  ARCHIVE_REASON_CHOICES,
  ARCHIVE_RETRY_MESSAGE,
  canonicalArchiveReason,
  type ArchiveOperation,
} from "@/lib/field/archive-recovery";
import type { FormState } from "@/lib/field/schemas";
import { Field, FormError, inputClass } from "@/components/ui";
import { SubmitButton } from "@/components/form-bits";

const actions = {
  archive_observation: archiveObservation,
  restore_observation: restoreObservation,
  archive_survey: archiveSurvey,
  restore_survey: restoreSurvey,
};

export function ArchiveRecoveryForm({
  operation,
  targetId,
  requestId,
}: {
  operation: ArchiveOperation;
  targetId: string;
  requestId: string;
}) {
  const archive = operation.startsWith("archive_");
  const label = archive ? "アーカイブ" : "復元";
  const receipt = useRef({ id: requestId, fingerprint: "" });
  const [choice, setChoice] = useState("");
  const [other, setOther] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [state, action, pending] = useActionState<FormState, FormData>(async (previous, form) => {
    const reason = canonicalArchiveReason(
      operation,
      form.get("reason_choice"),
      form.get("reason_other"),
    );
    if ("error" in reason) return reason;
    const fingerprint = JSON.stringify([operation, targetId, reason.reason]);
    // A changed reason is a new logical operation. Lost-response retries retain the receipt.
    if (receipt.current.fingerprint && receipt.current.fingerprint !== fingerprint)
      receipt.current.id = crypto.randomUUID();
    receipt.current.fingerprint = fingerprint;
    form.set("request_id", receipt.current.id);
    try {
      return await actions[operation](previous, form);
    } catch (error) {
      // Preserve successful Server Action navigation, but bound transport failures.
      if (
        typeof error === "object" &&
        error !== null &&
        "digest" in error &&
        typeof error.digest === "string" &&
        error.digest.startsWith("NEXT_REDIRECT")
      )
        throw error;
      return { error: ARCHIVE_RETRY_MESSAGE };
    }
  }, {});
  return (
    <form
      action={action}
      data-testid={`${operation}-form`}
      className="space-y-3"
      // React resets native form controls even when an action returns an error.
      // Keep the operator's confirmed intent intact for a lost-response retry.
      onReset={(event) => event.preventDefault()}
    >
      <input type="hidden" name="target_id" value={targetId} />
      <input type="hidden" name="request_id" value={requestId} />
      <p className="text-sm">
        {archive
          ? "一覧から分けて保存します。記録・写真・訂正履歴は残り、理由を付けて復元できます。"
          : "この記録だけを復元します。調査を復元しても、アーカイブ済みの観察は復元されません。"}
      </p>
      <fieldset disabled={pending} className="space-y-3">
        <Field label={`${label}理由（必須）`}>
          <select
            name="reason_choice"
            required
            value={choice}
            onChange={(event) => setChoice(event.target.value)}
            className={inputClass}
          >
            <option value="" disabled>
              理由を選択
            </option>
            {ARCHIVE_REASON_CHOICES[operation].map((reason) => (
              <option key={reason} value={reason}>
                {reason}
              </option>
            ))}
          </select>
        </Field>
        {choice === "その他" ? (
          <Field label="その他の具体的な理由（必須）">
            <textarea
              name="reason_other"
              required
              rows={2}
              maxLength={1995}
              value={other}
              onChange={(event) => setOther(event.target.value)}
              className={inputClass}
            />
          </Field>
        ) : (
          <input type="hidden" name="reason_other" value="" />
        )}
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="confirmed"
            required
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          内容を確認し、理由を記録して{label}する
        </label>
        <SubmitButton
          pendingLabel={`${label}中…`}
          disabled={!confirmed || "error" in canonicalArchiveReason(operation, choice, other)}
        >
          {label}して理由を記録
        </SubmitButton>
      </fieldset>
      <FormError message={state.error} />
    </form>
  );
}
