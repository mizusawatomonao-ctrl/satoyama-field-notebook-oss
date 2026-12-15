import "server-only";
import { getCurrentParticipant, verifySession } from "@/lib/auth/dal";
import { photoCustodyTrialEnabled } from "./trial";

/** Reuse Auth-server verification and the existing canonical Account resolver. */
export async function canUsePhotoCustodyTrial(): Promise<boolean> {
  if (!photoCustodyTrialEnabled()) return false;
  // Keep the existing unauthenticated redirect outside the fail-closed RPC catch.
  const { user } = await verifySession();
  if (user.is_anonymous !== false) return false;
  try {
    const participant = await getCurrentParticipant();
    return participant.auth_kind === "permanent" && participant.current_kind === "account";
  } catch {
    return false;
  }
}
