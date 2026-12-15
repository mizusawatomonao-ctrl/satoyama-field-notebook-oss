import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sessionPlaceSchema } from "./session-place-contract";

describe("Session place response allowlist", () => {
  it("accepts the shared safe shape and rejects exact or protected additions", () => {
    const fieldId = randomUUID();
    const locationId = randomUUID();
    const safe = {
      field_id: fieldId,
      survey_location_id: locationId,
      fields: [{ id: fieldId, name: "位置非公開" }],
      locations: [
        {
          id: locationId,
          site_id: fieldId,
          parent_location_id: null,
          location_type: null,
          code: null,
          name: "非公開地点",
          archived: false,
          selectable: true,
        },
      ],
    };
    expect(sessionPlaceSchema.safeParse(safe).success).toBe(true);
    expect(
      sessionPlaceSchema.safeParse({
        ...safe,
        locations: [{ ...safe.locations[0], reference_latitude: 35.1 }],
      }).success,
    ).toBe(false);
    expect(
      sessionPlaceSchema.safeParse({
        ...safe,
        fields: [{ ...safe.fields[0], protected_label: "secret" }],
      }).success,
    ).toBe(false);
  });
});
