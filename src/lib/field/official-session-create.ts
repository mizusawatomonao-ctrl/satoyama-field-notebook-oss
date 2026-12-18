import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { LOCATION_TYPES, LOCATION_TYPE_LABELS } from "./schemas";
import {
  officialCreateSchema,
  uncertainCreateMessage,
  type OfficialCreateResult,
} from "./official-session-create-contract";
import { wallTimeToInstant } from "@/lib/time/zoned";

type Client = SupabaseClient<Database>;
const site = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    habitat_types: z.array(z.string()),
    archived_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
const location = z
  .object({
    id: z.uuid(),
    site_id: z.uuid(),
    parent_location_id: z.uuid().nullable(),
    name: z.string(),
    code: z.string().nullable(),
    location_type: z.enum(LOCATION_TYPES),
    archived_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
async function read<T>(
  schema: z.ZodType<T>,
  request: () => PromiseLike<{ data: unknown; error: unknown }>,
) {
  try {
    const { data, error } = await request();
    if (error) return null;
    const parsed = schema.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export async function listOfficialCreationSites(client: Client) {
  const sites = await read(
    z.array(site).refine((rows) => new Set(rows.map((s) => s.id)).size === rows.length),
    () => client.rpc("list_accessible_sites_safe"),
  );
  return (
    sites?.filter((s) => s.archived_at === null).map((s) => ({ id: s.id, name: s.name })) ?? null
  );
}
export async function getOfficialCreationLocations(client: Client, siteId: string) {
  if (!z.uuid().safeParse(siteId).success) return null;
  const catalog = await read(z.object({ site, locations: z.array(location) }).strict(), () =>
    client.rpc("get_site_safe_catalog", { p_site_id: siteId }),
  );
  if (
    !catalog ||
    catalog.site.id !== siteId ||
    catalog.site.archived_at !== null ||
    catalog.locations.some((l) => l.site_id !== siteId) ||
    new Set(catalog.locations.map((l) => l.id)).size !== catalog.locations.length
  )
    return null;
  return catalog.locations
    .filter((l) => l.archived_at === null)
    .map((l) => ({
      id: l.id,
      label: `${l.name}${l.code === null ? "" : ` ・ ${l.code}`} ・ ${LOCATION_TYPE_LABELS[l.location_type]}`,
    }));
}

export async function submitOfficialCreation(
  client: Client,
  raw: unknown,
): Promise<OfficialCreateResult> {
  const parsed = officialCreateSchema.safeParse(raw);
  if (!parsed.success)
    return { kind: "invalid", error: "入力内容・開始日時・タイムゾーンを確認してください。" };
  const input = parsed.data;
  try {
    const { data, error } = await client.rpc("create_official_survey", {
      p_program_id: input.program_id,
      p_site_id: input.site_id,
      p_location_id: input.location_id,
      p_started_at:
        input.start_mode === "server_time"
          ? null
          : wallTimeToInstant(input.started_at, input.time_zone)!.toISOString(),
      p_time_zone: input.time_zone,
      p_weather: input.weather,
      p_air_temperature_c: input.air_temperature_c,
      p_notes: input.notes,
      p_client_sync_id: input.client_sync_id,
    });
    if (error) {
      if (error.code === "P0001" && error.message === "official_session_disposed") {
        return { kind: "disposed", error: "この作成操作の公式セッションは整理済みです。" };
      }
      if (error.code === "42501")
        return { kind: "denied", error: "現在の Program・サイト権限では作成できません。" };
      if (error.code === "22023" && error.message === "official_session_idempotency_conflict")
        return {
          kind: "conflict",
          error: "この操作は異なる入力で送信されています。同じ操作の内容を変更できません。",
        };
      if (error.code === "22023")
        return {
          kind: "invalid",
          error:
            "開始日時・タイムゾーン・設定地点を確認してください。未来の開始日時は指定できません。",
        };
      return { kind: "uncertain", error: uncertainCreateMessage };
    }
    const id = z.uuid().safeParse(data);
    if (!id.success) return { kind: "uncertain", error: uncertainCreateMessage };
    const surveyId = id.data.toLowerCase();
    return { surveyId, redirectTo: `/management/sessions/${surveyId}?created=1` };
  } catch {
    return { kind: "uncertain", error: uncertainCreateMessage };
  }
}
