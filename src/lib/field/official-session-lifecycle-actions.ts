"use server";

import { verifySession } from "@/lib/auth/dal";
import { revalidatePath } from "next/cache";
import { submitOfficialLifecycle } from "./official-session-lifecycle";
import type { LifecycleKind, LifecycleResult } from "./official-session-lifecycle-contract";

async function submit(kind: LifecycleKind, request: unknown): Promise<LifecycleResult> {
  const { supabase } = await verifySession();
  const result = await submitOfficialLifecycle(supabase, kind, request);
  if ("receipt" in result) {
    revalidatePath("/");
    revalidatePath("/management/sessions");
    revalidatePath(`/management/sessions/${result.receipt.survey_id}`, "layout");
  }
  return result;
}
export async function endOfficialSession(request: unknown): Promise<LifecycleResult> {
  return submit("end", request);
}
export async function correctOfficialSessionFieldEnd(request: unknown): Promise<LifecycleResult> {
  return submit("correct", request);
}
