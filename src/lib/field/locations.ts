import type { LocationRow } from "@/lib/supabase/database.types";

export type LocationNode = LocationRow & { depth: number; children: LocationNode[] };

/** Build a depth-first ordered tree from an adjacency list (for display and selects). */
export function buildLocationTree(rows: LocationRow[]): LocationNode[] {
  const byId = new Map<string, LocationNode>();
  for (const row of rows) byId.set(row.id, { ...row, depth: 0, children: [] });
  const roots: LocationNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parent_location_id ? byId.get(node.parent_location_id) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (nodes: LocationNode[], depth: number) => {
    nodes.sort((a, b) => (a.code ?? a.name).localeCompare(b.code ?? b.name, "ja"));
    for (const n of nodes) {
      n.depth = depth;
      sortNodes(n.children, depth + 1);
    }
  };
  sortNodes(roots, 0);
  return roots;
}

export function flattenLocationTree(roots: LocationNode[]): LocationNode[] {
  const out: LocationNode[] = [];
  const walk = (nodes: LocationNode[]) => {
    for (const n of nodes) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(roots);
  return out;
}

export function locationLabel(location: Pick<LocationRow, "code" | "name">): string {
  return location.code ? `${location.code} ${location.name}` : location.name;
}
