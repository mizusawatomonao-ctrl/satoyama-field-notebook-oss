import type {
  ObservationTimeChangeEventRow,
  PlaceChangeEventRow,
} from "@/lib/supabase/database.types";
import { OBSERVED_AT_SOURCE_LABELS } from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";
import type { PlaceNames } from "./place-history";

/** Append-only history of place AND time corrections, one timeline. */
export function ChangeHistory({
  placeEvents,
  timeEvents,
  timeZone,
  names,
}: {
  placeEvents: PlaceChangeEventRow[];
  timeEvents: ObservationTimeChangeEventRow[];
  timeZone: string;
  names: PlaceNames;
}) {
  const rows = [
    ...placeEvents.map((e) => ({ kind: "place" as const, at: e.changed_at, e })),
    ...timeEvents.map((e) => ({ kind: "time" as const, at: e.changed_at, e })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  if (rows.length === 0) return <p className="text-sm opacity-70">訂正履歴はありません。</p>;
  return (
    <ul className="divide-y divide-current/10 text-sm" data-testid="change-history">
      {rows.map((r) => (
        <li key={`${r.kind}-${r.e.id}`} className="py-2">
          <p className="text-xs opacity-60">
            {formatInstant(r.at, timeZone, false)} ・ {names.userName(r.e.changed_by)} ・{" "}
            {r.kind === "time"
              ? "観察日時"
              : r.e.entity_type === "survey"
                ? "調査の場所"
                : "観察の地点"}
          </p>
          {r.kind === "time" ? (
            <p>
              日時: {formatInstant(r.e.old_observed_at, timeZone, true, true)}（
              {OBSERVED_AT_SOURCE_LABELS[r.e.old_source]}）→{" "}
              {formatInstant(r.e.new_observed_at, timeZone, true, true)}（
              {OBSERVED_AT_SOURCE_LABELS[r.e.new_source]}）
            </p>
          ) : (
            <p>
              {r.e.old_site_id !== r.e.new_site_id
                ? `サイト: ${names.siteName(r.e.old_site_id)} → ${names.siteName(r.e.new_site_id)}　`
                : null}
              {r.e.old_location_id !== r.e.new_location_id
                ? `地点: ${names.locationName(r.e.old_location_id)} → ${names.locationName(r.e.new_location_id)}`
                : null}
            </p>
          )}
          <p className="opacity-80">理由: {r.e.reason}</p>
        </li>
      ))}
    </ul>
  );
}
