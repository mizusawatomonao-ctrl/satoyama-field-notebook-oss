import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database, LocationRow } from "@/lib/supabase/database.types";
import { LOCATION_TYPES } from "./schemas";
import {
  hasVisibleV1SiteReference,
  SITE_EDIT_REFUSED_MESSAGE,
  SITE_SAVE_FAILED_MESSAGE,
  SITE_V1_REFERENCE_MESSAGE,
} from "./site-edit-access";

type Client = SupabaseClient<Database>;
const siteSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  habitat_types: z.array(z.string()),
  archived_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
const locationSchema = z.object({
  id: z.string(),
  site_id: z.string(),
  parent_location_id: z.string().nullable(),
  name: z.string(),
  code: z.string().nullable(),
  location_type: z.enum(LOCATION_TYPES),
  archived_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
const catalogSchema = z.object({ site: siteSchema, locations: z.array(locationSchema) });

function safeCatalog(data: unknown) {
  const parsed = catalogSchema.safeParse(data);
  if (!parsed.success) return null;
  return {
    site: {
      ...parsed.data.site,
      authz_version: 2,
      reference_latitude: null,
      reference_longitude: null,
    },
    locations: parsed.data.locations
      .filter((l) => !l.archived_at)
      .map((l): LocationRow => ({
        ...l,
        reference_latitude: null,
        reference_longitude: null,
        geometry_note: null,
      })),
  };
}

/** All callers use their own authenticated client; no service-role fallback. */
export async function listSites(supabase: Client) {
  const [legacy, safe] = await Promise.all([
    supabase
      .from("sites")
      .select("id, name, description, habitat_types, archived_at, created_at, updated_at")
      .eq("authz_version", 1)
      .is("archived_at", null),
    supabase.rpc("list_accessible_sites_safe"),
  ]);
  const reviewed = z.array(siteSchema).safeParse(safe.data);
  return [
    ...(legacy.data ?? []),
    ...(reviewed.success ? reviewed.data.filter((s) => !s.archived_at) : []),
  ].sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

export async function getSiteCatalog(supabase: Client, siteId: string) {
  const { data: site } = await supabase
    .from("sites")
    .select("*")
    .eq("authz_version", 1)
    .eq("id", siteId)
    .maybeSingle();
  if (site) {
    const { data: locations } = await supabase
      .from("locations")
      .select("*")
      .eq("site_id", siteId)
      .is("archived_at", null);
    return { site, locations: locations ?? [] };
  }
  const { data } = await supabase.rpc("get_site_safe_catalog", { p_site_id: siteId });
  return safeCatalog(data);
}

/** Transition entry/read surface is independently authorized by the v1 Survey. */
export async function getSurveyPlaceCatalog(
  supabase: Client,
  survey: { id: string; site_id: string },
) {
  const catalog = await getSiteCatalog(supabase, survey.site_id);
  if (catalog) return catalog;
  const { data } = await supabase.rpc("get_legacy_survey_place_catalog", {
    p_survey_id: survey.id,
  });
  return safeCatalog(data);
}

/** A v1 Survey on a v2 Site has its own owner-only transition RPC. A v1 Site
 * can only be the current Site of a v1 Survey, and its owner can read its
 * legacy catalog. Neither signal grants a v2 Survey access to v1 destinations.
 */
export async function isLegacySurveyCorrectionFlow(
  supabase: Client,
  surveyId: string,
  currentSiteId: string,
) {
  const { error } = await supabase.rpc("get_legacy_survey_place_catalog", {
    p_survey_id: surveyId,
  });
  if (!error) return true;
  const currentSite = await getSiteCatalog(supabase, currentSiteId);
  return currentSite?.site.authz_version === 1;
}

export async function saveSite(
  supabase: Client,
  input: { site_id: string; name: string; description: string | null },
): Promise<string | null> {
  const catalog = await getSiteCatalog(supabase, input.site_id);
  if (!catalog) return SITE_SAVE_FAILED_MESSAGE;
  if (await hasVisibleV1SiteReference(supabase, input.site_id)) return SITE_V1_REFERENCE_MESSAGE;
  if (catalog.site.authz_version === 2) {
    const { error } = await supabase.rpc("update_site_safe", {
      p_site_id: input.site_id,
      p_name: input.name,
      p_description: input.description,
      p_habitat_types: catalog.site.habitat_types,
    });
    return error
      ? error.code === "42501"
        ? SITE_EDIT_REFUSED_MESSAGE
        : SITE_SAVE_FAILED_MESSAGE
      : null;
  }
  const { data, error } = await supabase
    .from("sites")
    .update({ name: input.name, description: input.description })
    .eq("id", input.site_id)
    .eq("authz_version", 1)
    .select("id")
    .maybeSingle();
  if (error?.code === "42501" || (!error && !data)) return SITE_EDIT_REFUSED_MESSAGE;
  return error ? SITE_SAVE_FAILED_MESSAGE : null;
}

export async function addLocation(
  supabase: Client,
  input: Pick<LocationRow, "site_id" | "name" | "code" | "location_type" | "parent_location_id">,
) {
  const catalog = await getSiteCatalog(supabase, input.site_id);
  if (!catalog) return { error: { code: "42501" } };
  if (catalog.site.authz_version === 2) {
    return supabase.rpc("create_location_v2", {
      p_site_id: input.site_id,
      p_name: input.name,
      p_code: input.code,
      p_location_type: input.location_type,
      p_parent_location_id: input.parent_location_id,
    });
  }
  return supabase.from("locations").insert(input);
}
