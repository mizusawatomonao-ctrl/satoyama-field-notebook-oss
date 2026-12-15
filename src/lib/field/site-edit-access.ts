import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";

export const SITE_V1_REFERENCE_MESSAGE =
  "このサイトは旧v1調査またはその履歴の保全対象のため、名前・説明は参照専用です。既存の記録と履歴は保持されています。";
export const SITE_EDIT_NOTICE =
  "旧v1調査・履歴の保全対象サイトは通常編集できません。保存時に権限と保全状態を再確認します。";
export const SITE_EDIT_REFUSED_MESSAGE =
  "このサイトは現在編集できません。入力内容は保存されていません。";
export const SITE_SAVE_FAILED_MESSAGE =
  "サイトを更新できませんでした。入力内容は保存されていません。";

/** UI hint from caller-readable evidence only, never an assertion of write authority.
 * Hidden references and concurrent changes remain subject to the final DB guard.
 * Call only after obtaining the caller's existing Site catalog; no privileged lookup.
 */
export async function hasVisibleV1SiteReference(
  client: SupabaseClient<Database>,
  siteId: string,
): Promise<boolean> {
  const references = await Promise.all([
    client.from("surveys").select("id").eq("site_id", siteId).eq("authz_version", 1).limit(1),
    client
      .from("place_change_events")
      .select("id, surveys!inner(authz_version)")
      .or(`old_site_id.eq.${siteId},new_site_id.eq.${siteId}`)
      .eq("surveys.authz_version", 1)
      .limit(1),
    client
      .from("place_change_events")
      .select("id, observations!inner(surveys!inner(authz_version))")
      .or(`old_site_id.eq.${siteId},new_site_id.eq.${siteId}`)
      .eq("observations.surveys.authz_version", 1)
      .limit(1),
  ]);
  return references.some(({ data, error }) => !error && !!data?.length);
}
