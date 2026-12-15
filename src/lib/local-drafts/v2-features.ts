import "server-only";

/** Independent runtime opt-in; never inferred from existing R3 or LF flags. */
export function vaultFirstCaptureEnabled() {
  return (
    process.env.V2_VAULT_FIRST_CAPTURE_ENABLED === "true" ||
    process.env.V2_PREVIEW_ONLY_ENABLED === "true"
  );
}
