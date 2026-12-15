import type { AuthError } from "@supabase/supabase-js";

/** No server rejection was established. This is a transport result. */
export class NamespaceTransportError extends Error {
  constructor() {
    super("installation_context_unavailable");
  }
}

export function isTransientAuthError(error: AuthError | null) {
  return (
    error !== null &&
    (error.name === "AuthRetryableFetchError" || error.status === 429 || (error.status ?? 0) >= 500)
  );
}
