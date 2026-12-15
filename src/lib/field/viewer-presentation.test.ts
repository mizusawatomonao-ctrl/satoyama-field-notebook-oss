import { describe, expect, it } from "vitest";
import { participantIdentificationLabel, viewerPlaceLabel } from "./viewer-presentation";

describe("viewer presentation", () => {
  it("preserves participant provenance for every identification value", () => {
    expect(participantIdentificationLabel("confirmed")).toBe("同定状態（参加者入力）：確定");
    for (const status of ["provisional", "unidentified"] as const) {
      expect(participantIdentificationLabel(status)).toContain("参加者入力");
    }
  });
  it("formats only reviewed ID-free place values", () => {
    expect(
      viewerPlaceLabel({
        field_name: "Field",
        location: { name: "Area", code: "A", location_type: "area", archived: true },
      }),
    ).toBe("Field ・ A Area（アーカイブ済み）");
    expect(viewerPlaceLabel({ field_name: "位置非公開", location: null })).toBe("位置非公開");
  });
});
