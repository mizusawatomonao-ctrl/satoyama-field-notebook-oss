import "server-only";
import type { SessionViewer } from "@/lib/field/session-viewer-contract";
import { viewerPlaceLabel } from "@/lib/field/viewer-presentation";
import { OBSERVED_AT_SOURCE_LABELS } from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";

/** Accept only the approved safe history shape, never raw rows or name resolvers. */
export function ViewerChangeHistory({
  placeEvents,
  timeEvents,
  timeZone,
}: {
  placeEvents: SessionViewer["place_history"];
  timeEvents: SessionViewer["time_history"];
  timeZone: string;
}) {
  const rows = [
    ...placeEvents.map((event) => ({ kind: "place" as const, event })),
    ...timeEvents.map((event) => ({ kind: "time" as const, event })),
  ].sort((a, b) => Date.parse(b.event.changed_at) - Date.parse(a.event.changed_at));
  if (rows.length === 0) return <p className="text-sm opacity-70">訂正履歴はありません。</p>;
  return (
    <ul className="divide-y divide-current/10 text-sm" data-testid="viewer-change-history">
      {rows.map((row, index) => (
        <li key={`${row.kind}-${index}`} className="py-2">
          <p className="text-xs opacity-60">
            {formatInstant(row.event.changed_at, timeZone, false)} ・{" "}
            {row.kind === "time"
              ? "観察日時"
              : row.event.target_kind === "survey"
                ? "調査の場所"
                : "観察の地点"}
          </p>
          {row.kind === "place" ? (
            <p>
              {viewerPlaceLabel(row.event.old_place)} → {viewerPlaceLabel(row.event.new_place)}
            </p>
          ) : (
            <p>
              {formatInstant(row.event.old_observed_at, timeZone, true, true)}（
              {OBSERVED_AT_SOURCE_LABELS[row.event.old_source]}）→{" "}
              {formatInstant(row.event.new_observed_at, timeZone, true, true)}（
              {OBSERVED_AT_SOURCE_LABELS[row.event.new_source]}）
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}
