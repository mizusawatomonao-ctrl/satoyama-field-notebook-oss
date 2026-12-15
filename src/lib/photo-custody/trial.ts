import "server-only";

/** Runtime server setting only. Absent, malformed and public/client flags stay OFF. */
export function photoCustodyTrialEnabled(): boolean {
  return process.env.PHOTO_CUSTODY_TRIAL_ENABLED === "true";
}
