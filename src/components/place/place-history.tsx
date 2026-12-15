import type { PlaceChangeEventRow } from "@/lib/supabase/database.types";
import { formatInstant } from "@/lib/time/zoned";

export type PlaceNames = {
  siteName: (id: string | null) => string;
  locationName: (id: string | null) => string;
  userName: (id: string) => string;
};

/** Read-only, append-only history of place corrections. */
export function PlaceHistory({
  events,
  timeZone,
  names,
}: {
  events: PlaceChangeEventRow[];
  timeZone: string;
  names: PlaceNames;
}) {
  if (events.length === 0)
    return <p className="text-sm opacity-70">場所の訂正履歴はありません。</p>;
  return (
    <ul className="divide-y divide-current/10 text-sm">
      {events.map((e) => (
        <li key={e.id} className="py-2">
          <p className="text-xs opacity-60">
            {formatInstant(e.changed_at, timeZone, false)} ・ {names.userName(e.changed_by)} ・{" "}
            {e.entity_type === "survey" ? "調査" : "観察"}
          </p>
          <p>
            {e.old_site_id !== e.new_site_id
              ? `サイト: ${names.siteName(e.old_site_id)} → ${names.siteName(e.new_site_id)}　`
              : null}
            {e.old_location_id !== e.new_location_id
              ? `地点: ${names.locationName(e.old_location_id)} → ${names.locationName(e.new_location_id)}`
              : null}
          </p>
          <p className="opacity-80">理由: {e.reason}</p>
        </li>
      ))}
    </ul>
  );
}
