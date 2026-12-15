import type { SessionPlace, SessionSafeLocation } from "./session-place-contract";
import { locationLabel } from "./locations";

export type SafePlaceOption = {
  id: string;
  site_id: string;
  label: string;
  depth: number;
};

type PlaceNode = Pick<
  SessionSafeLocation,
  "id" | "site_id" | "parent_location_id" | "code" | "name" | "selectable"
>;

/** Archived ancestors contribute depth, but never become form choices. */
export function selectablePlaceOptions(rows: PlaceNode[]): SafePlaceOption[] {
  const nodes = new Map(rows.map((row) => [row.id, row]));
  const depthOf = (row: PlaceNode) => {
    let depth = 0;
    let parentId = row.parent_location_id;
    const seen = new Set([row.id]);
    while (parentId && !seen.has(parentId)) {
      const parent = nodes.get(parentId);
      if (!parent || parent.site_id !== row.site_id) break;
      depth += 1;
      seen.add(parentId);
      parentId = parent.parent_location_id;
    }
    return depth;
  };
  return rows
    .filter((row) => row.selectable)
    .map((row) => ({
      id: row.id,
      site_id: row.site_id,
      label: locationLabel(row),
      depth: depthOf(row),
    }));
}

export function mergePlaceOptions(...sources: SafePlaceOption[][]): SafePlaceOption[] {
  return [...new Map(sources.flat().map((option) => [option.id, option])).values()];
}

/** Receives only independently authorized destinations; it never fetches place data. */
export function composeSurveyCorrectionChoices(
  summary: SessionPlace | null,
  entry: SessionPlace | null,
  destinations: { site: { id: string; name: string }; locations: PlaceNode[] }[],
) {
  const sites = new Map<string, { id: string; name: string }>();
  for (const place of [summary, entry]) {
    if (!place) continue;
    const field = place.fields.find((item) => item.id === place.field_id);
    if (field) sites.set(field.id, field);
  }
  for (const destination of destinations) sites.set(destination.site.id, destination.site);
  const locations = mergePlaceOptions(
    entry ? selectablePlaceOptions(entry.locations) : [],
    ...destinations.map((destination) => selectablePlaceOptions(destination.locations)),
  );
  return {
    sites: [...sites.values()],
    locations,
    initialSiteId: summary?.field_id ?? null,
    initialLocationId:
      summary?.survey_location_id &&
      locations.some((location) => location.id === summary.survey_location_id)
        ? summary.survey_location_id
        : null,
  };
}
