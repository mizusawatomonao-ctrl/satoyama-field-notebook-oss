import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { CurrentParticipant } from "@/lib/supabase/database.types";
import { LOGIN_PATH } from "./routes";

/**
 * Data Access Layer. Authorization decisions live here, not in proxy.ts.
 * `verifySession` calls `auth.getUser()`, which validates the token with the
 * Auth server, and redirects to the login page when there is no user.
 * Memoized per request with React `cache`.
 */
export const verifySession = cache(async () => {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    redirect(LOGIN_PATH);
  }

  return { user, supabase };
});

export const getCurrentProfile = cache(async () => {
  const { user, supabase } = await verifySession();
  const { data, error } = await supabase
    .from("profiles")
    .select("id, display_name, role")
    .eq("id", user.id)
    .maybeSingle();

  if (error) {
    throw new Error("プロフィールの取得に失敗しました");
  }
  return data;
});

/**
 * Explicit operational-administrator check.
 *
 * profiles.role is intentionally not consulted: it remains a legacy display
 * value only. The RPC re-resolves the caller and checks the live explicit
 * administrator grant and its eligibility in one database snapshot.
 */
export const isCurrentGlobalAdministrator = cache(async (): Promise<boolean> => {
  const { supabase } = await verifySession();
  const { data, error } = await supabase.rpc("is_current_global_administrator");

  if (error) {
    throw new Error("管理者権限を確認できませんでした");
  }
  return data === true;
});

/**
 * Canonical scientific actor resolver.
 *
 * Auth.getUser() first validates the credential with Supabase Auth. The DB RPC
 * then resolves the signed subject through the one live binding, verifies the
 * trusted is_anonymous claim against Auth state/binding kind, and requires an
 * active participant. A caller-provided participant id is never accepted.
 */
export const getCurrentParticipant = cache(async (): Promise<CurrentParticipant> => {
  const { supabase } = await verifySession();
  const { data, error } = await supabase.rpc("current_participant");
  const participant = data?.[0];

  if (error || !participant) {
    throw new Error("現在の参加者IDを確認できませんでした");
  }
  return participant;
});
