"use server";

import { verifySession } from "@/lib/auth/dal";
import { revalidatePath } from "next/cache";
import {
  officialCreateFields,
  type OfficialCreateResult,
} from "./official-session-create-contract";
import { submitOfficialCreation } from "./official-session-create";

export async function createOfficialSession(formData: FormData): Promise<OfficialCreateResult> {
  const { supabase } = await verifySession();
  const raw = Object.fromEntries(officialCreateFields.map((key) => [key, formData.get(key)]));
  const result = await submitOfficialCreation(supabase, raw);
  if ("surveyId" in result) {
    revalidatePath("/");
    revalidatePath("/management/sessions");
  }
  // An explicit success result lets the client distinguish a lost response from
  // navigation, retain the operation until arrival, and redirect to this exact URL.
  return result;
}
