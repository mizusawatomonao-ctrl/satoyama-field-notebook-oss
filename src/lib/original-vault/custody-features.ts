import "server-only";
import { getCurrentParticipant, verifySession } from "@/lib/auth/dal";

export async function canUseLocalOriginalCustody(): Promise<boolean> {
  if (process.env.LOCAL_ORIGINAL_CUSTODY_ENABLED !== "true") return false;
  const { user } = await verifySession();
  if (user.is_anonymous !== false) return false;
  try {
    const participant = await getCurrentParticipant();
    return participant.auth_kind === "permanent" && participant.current_kind === "account";
  } catch {
    return false;
  }
}
