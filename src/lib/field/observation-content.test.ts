import { describe, expect, it } from "vitest";
import { hasSubstantiveObservationContent } from "./observation-content";

describe("hasSubstantiveObservationContent", () => {
  it("does not treat defaults, time, or place as substantive content", () => {
    expect(hasSubstantiveObservationContent({ presence: "present" }, false)).toBe(false);
  });

  it.each([
    [{ current_vernacular_name: "アカネ" }, false],
    [{ current_scientific_name: "Sympetrum" }, false],
    [{ taxonomic_group: "トンボ" }, false],
    [{ abundance_text: "多数" }, false],
    [{ notes: "鳴き声" }, false],
    [{ count_value: 0 }, false],
    [{ presence: "absent" }, false],
    [{ presence: "present" }, true],
  ])("accepts a real clue (%j, attachment=%s)", (candidate, attachment) => {
    expect(hasSubstantiveObservationContent(candidate, attachment)).toBe(true);
  });
});
