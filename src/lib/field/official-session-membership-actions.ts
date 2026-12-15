"use server";
import { verifySession } from "@/lib/auth/dal";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  verifyMembershipParticipant,
  prepareMembership,
  submitMembership,
  reconcileMembership,
  readMembershipRoster,
} from "./official-session-membership";
import { membershipSnapshotSchema } from "./official-session-membership-contract";

export async function verifyOfficialSessionParticipant(raw: unknown) {
  const { supabase } = await verifySession();
  return verifyMembershipParticipant(supabase, raw);
}
export async function prepareOfficialSessionMembership(raw: unknown) {
  const { supabase } = await verifySession();
  return prepareMembership(supabase, raw);
}
export async function mutateOfficialSessionMembership(raw: unknown) {
  const { supabase } = await verifySession();
  const result = await submitMembership(supabase, raw);
  if (result.kind === "success") {
    const s = membershipSnapshotSchema.parse(raw);
    revalidatePath("/");
    revalidatePath("/management/sessions");
    revalidatePath(`/management/sessions/${s.survey_id}`, "layout");
    revalidatePath(`/surveys/${s.survey_id}`, "layout");
  }
  return result;
}
export async function reconcileOfficialSessionMembership(raw: unknown) {
  const { supabase } = await verifySession();
  return reconcileMembership(supabase, raw);
}
export async function refreshOfficialSessionRoster(raw: unknown) {
  const parsed = z.object({ survey_id: z.uuid() }).strict().safeParse(raw);
  if (!parsed.success) return null;
  const { supabase } = await verifySession();
  return readMembershipRoster(supabase, parsed.data.survey_id);
}
