"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { HOME_PATH } from "@/lib/auth/routes";

const credentialsSchema = z.object({
  email: z.email().max(254),
  password: z.string().min(1).max(256),
});

export interface SignInState {
  error?: string;
}

/**
 * Email/password sign-in. Provider errors are never echoed to the client;
 * a single generic message avoids account enumeration.
 */
export async function signInWithPassword(
  _prev: SignInState,
  formData: FormData,
): Promise<SignInState> {
  const parsed = credentialsSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { error: "メールアドレスとパスワードを入力してください。" };
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.signInWithPassword(parsed.data);
  if (error) {
    return { error: "ログインできませんでした。メールアドレスとパスワードを確認してください。" };
  }

  redirect(HOME_PATH);
}

/** Called only after the client-side installation switch guard reaches a safe terminal state. */
export async function completeGuardedSignOut(): Promise<{ ok: boolean }> {
  const supabase = await createClient();
  const { error } = await supabase.auth.signOut();
  return { ok: !error };
}
