import { z } from "zod";
import { createObservationSchema } from "@/lib/field/schemas";
import { OriginalVaultError } from "@/lib/original-vault/vault";
import type { DraftOriginalLink, ObservationDraft } from "./types";

/** Validate local acceptance without inventing a legacy Queue/server receipt. */
export function validateV2Capture(row: ObservationDraft, links: DraftOriginalLink[]) {
  const capture = row.v2_capture;
  if (!capture) return;
  const fail = () => {
    throw new OriginalVaultError("INTEGRITY");
  };
  if (
    capture.version !== 1 ||
    (capture.media_custody !== undefined && capture.media_custody !== "owner_preview") ||
    row.state !== (capture.commit ? "local_saved" : "editing") ||
    !z.uuid().safeParse(capture.observation_local_id).success ||
    capture.observation_local_id === row.draft_id
  )
    fail();
  const commit = capture.commit;
  if (commit === null) return;
  if (
    !commit ||
    !z.uuid().safeParse(commit.operation_id).success ||
    !z.uuid().safeParse(commit.runtime_id).success ||
    !Number.isSafeInteger(commit.generation) ||
    commit.generation < 0 ||
    !Number.isSafeInteger(commit.committed_at) ||
    commit.committed_at < 0
  )
    fail();
  const selected = links
    .filter((l) => l.detached_at === null)
    .sort((a, b) => a.display_order - b.display_order);
  if (
    JSON.stringify(commit.link_operation_ids) !==
    JSON.stringify(selected.map((l) => l.link_operation_id))
  )
    fail();
  const parsed = createObservationSchema.safeParse({
    ...row.form_values,
    survey_id: row.survey_id,
  });
  if (!parsed.success || JSON.stringify(parsed.data) !== JSON.stringify(commit.payload)) fail();
}
