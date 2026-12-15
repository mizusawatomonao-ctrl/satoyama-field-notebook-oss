import { describe, expect, it } from "vitest";
import type { LocationRow } from "@/lib/supabase/database.types";
import { buildLocationTree, flattenLocationTree, locationLabel } from "./locations";

const base = {
  site_id: "s",
  location_type: "other" as const,
  reference_latitude: null,
  reference_longitude: null,
  geometry_note: null,
  archived_at: null,
  created_at: "",
  updated_at: "",
};

function row(id: string, code: string | null, name: string, parent: string | null): LocationRow {
  return { ...base, id, code, name, parent_location_id: parent };
}

describe("buildLocationTree", () => {
  it("nests children under parents, sorts by code, and records depth", () => {
    const rows = [
      row("b", "B", "Area B", null),
      row("a1", "A-1", "Sub A-1", "a"),
      row("a", "A", "Area A", null),
      row("a2", "A-2", "Sub A-2", "a"),
      row("a11", "A-1-1", "Point", "a1"),
    ];
    const flat = flattenLocationTree(buildLocationTree(rows));
    expect(flat.map((n) => [n.id, n.depth])).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a11", 2],
      ["a2", 1],
      ["b", 0],
    ]);
  });

  it("treats a missing parent as a root and labels with code when present", () => {
    const flat = flattenLocationTree(buildLocationTree([row("x", null, "Orphan", "missing")]));
    expect(flat.map((n) => n.depth)).toEqual([0]);
    expect(locationLabel({ code: null, name: "Orphan" })).toBe("Orphan");
    expect(locationLabel({ code: "A-1", name: "北の田" })).toBe("A-1 北の田");
  });
});
