import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import type { PlaceNames } from "@/components/place/place-history";
import { locationLabel } from "./locations";
import { z } from "zod";

/** History-authorized reviewed labels; unreviewed or unavailable places use placeholders. */
export async function loadPlaceNames(
  supabase: SupabaseClient<Database>,
  ids: { siteIds: string[]; locationIds: string[]; userIds: string[] },
): Promise<PlaceNames> {
  const [labels, profiles] = await Promise.all([
    supabase.rpc("resolve_safe_place_history_labels", {
      p_site_ids: ids.siteIds,
      p_location_ids: ids.locationIds,
    }),
    ids.userIds.length
      ? supabase.from("profiles").select("id, display_name").in("id", ids.userIds)
      : Promise.resolve({ data: [] as { id: string; display_name: string }[] }),
  ]);
  const parsed = z
    .object({
      sites: z.array(z.object({ id: z.string(), name: z.string() })),
      locations: z.array(
        z.object({ id: z.string(), name: z.string(), code: z.string().nullable() }),
      ),
    })
    .safeParse(labels.data);
  const siteMap = new Map((parsed.success ? parsed.data.sites : []).map((s) => [s.id, s.name]));
  const locMap = new Map(
    (parsed.success ? parsed.data.locations : []).map((l) => [l.id, locationLabel(l)]),
  );
  const userMap = new Map((profiles.data ?? []).map((p) => [p.id, p.display_name]));
  return {
    siteName: (id) => (id ? (siteMap.get(id) ?? "（不明なサイト）") : "（なし）"),
    locationName: (id) => (id ? (locMap.get(id) ?? "（不明な地点）") : "（サイト全体）"),
    userName: (id) => userMap.get(id) ?? "（他のユーザー）",
  };
}
