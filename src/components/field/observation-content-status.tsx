"use client";

import { hasSubstantiveObservationContent } from "@/lib/field/observation-content";
import type { ObservationRow, UploadStatus } from "@/lib/supabase/database.types";
import { useObservationMediaQueueState } from "./use-observation-media-queue-state";

export function ObservationContentStatus({
  observation,
  mediaStatuses,
}: {
  observation: ObservationRow;
  mediaStatuses: UploadStatus[];
}) {
  const queued = useObservationMediaQueueState(observation.id);
  if (
    hasSubstantiveObservationContent(
      observation,
      mediaStatuses.some((status) => status === "uploaded"),
    )
  ) {
    return null;
  }

  const failed = queued.hasFailedMedia || mediaStatuses.includes("failed");
  const waiting = queued.hasQueuedMedia || mediaStatuses.includes("pending");
  if (failed || waiting) {
    return (
      <span
        className={`mt-1 inline-flex rounded px-2 py-1 text-xs font-medium ${
          failed ? "bg-red-600/15 text-red-700" : "bg-sky-600/15 text-sky-800"
        }`}
        data-testid={`observation-media-state-${observation.id}`}
      >
        {failed ? "写真の送信に失敗（再送を確認）" : "写真を送信中（端末に保持）"}
      </span>
    );
  }
  if (queued.loading) return null;

  return (
    <span
      className="mt-1 inline-flex rounded bg-amber-500/20 px-2 py-1 text-xs font-semibold text-amber-900"
      data-testid={`observation-content-review-${observation.id}`}
    >
      内容を確認
    </span>
  );
}
