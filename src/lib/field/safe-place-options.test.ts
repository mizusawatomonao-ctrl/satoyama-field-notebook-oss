import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SessionPlace, SessionSafeLocation } from "./session-place-contract";
import { composeSurveyCorrectionChoices, selectablePlaceOptions } from "./safe-place-options";

const source = randomUUID();
const destination = randomUUID();
const parent = randomUUID();
const child = randomUUID();

function location(overrides: Partial<SessionSafeLocation> = {}): SessionSafeLocation {
  return {
    id: parent,
    site_id: source,
    parent_location_id: null,
    location_type: "area",
    code: "A",
    name: "Safe ancestor",
    archived: true,
    selectable: false,
    ...overrides,
  };
}

function place(): SessionPlace {
  return {
    field_id: source,
    survey_location_id: child,
    fields: [{ id: source, name: "Safe source" }],
    locations: [
      location(),
      location({
        id: child,
        parent_location_id: parent,
        code: "B",
        name: "Safe child",
        archived: false,
        selectable: true,
      }),
    ],
  };
}

describe("safe place choices", () => {
  it("uses archived ancestors for depth but emits only selectable children", () => {
    expect(selectablePlaceOptions(place().locations)).toEqual([
      { id: child, site_id: source, label: "B Safe child", depth: 1 },
    ]);
  });

  it("combines Session and Site choices once without needing protected fields", () => {
    const choices = composeSurveyCorrectionChoices(place(), place(), [
      {
        site: { id: source, name: "Reviewed source" },
        locations: [
          {
            id: child,
            site_id: source,
            parent_location_id: parent,
            code: "B",
            name: "Safe child",
            selectable: true,
          },
        ],
      },
    ]);
    expect(choices.sites).toEqual([{ id: source, name: "Reviewed source" }]);
    expect(choices.locations).toHaveLength(1);
    expect(choices.initialLocationId).toBe(child);
    expect(JSON.stringify(choices)).not.toMatch(/reference_|geometry|protected/i);
  });

  it("gives a manager without Session read only independently authorized destinations", () => {
    const choices = composeSurveyCorrectionChoices(null, null, [
      {
        site: { id: destination, name: "Safe destination" },
        locations: [
          {
            id: child,
            site_id: destination,
            parent_location_id: null,
            code: null,
            name: "Entry",
            selectable: true,
          },
        ],
      },
    ]);
    expect(choices.initialSiteId).toBeNull();
    expect(choices.initialLocationId).toBeNull();
    expect(choices.sites.map((site) => site.id)).toEqual([destination]);
    expect(choices.locations.map((option) => option.site_id)).toEqual([destination]);
    expect(JSON.stringify(choices)).not.toContain(source);
  });

  it("keeps Session entry choices without Site catalog authority", () => {
    const choices = composeSurveyCorrectionChoices(place(), place(), []);
    expect(choices.sites).toEqual([{ id: source, name: "Safe source" }]);
    expect(choices.locations.map((option) => option.id)).toEqual([child]);
  });
});
