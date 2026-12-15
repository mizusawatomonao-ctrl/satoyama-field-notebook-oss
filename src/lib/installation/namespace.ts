"use client";

import { createClient } from "@/lib/supabase/client";
import { isTransientAuthError, NamespaceTransportError } from "@/lib/auth/availability";
import type { ActiveNamespace } from "@/lib/queue/db";

const INSTALLATION_STORAGE_KEY = "satoyama.installation-id.v1";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export { NamespaceTransportError } from "@/lib/auth/availability";

export function isValidInstallationId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** Non-secret bootstrap identifier. Auth tokens and claim material never use this store. */
export function getOrCreateInstallationId(
  storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
): string {
  const existing = storage.getItem(INSTALLATION_STORAGE_KEY);
  if (isValidInstallationId(existing)) return existing;
  const created = crypto.randomUUID();
  storage.setItem(INSTALLATION_STORAGE_KEY, created);
  return created;
}

export async function resolveActiveNamespace(
  signal?: AbortSignal,
): Promise<ActiveNamespace | null> {
  if (typeof navigator !== "undefined" && navigator.onLine === false)
    throw new NamespaceTransportError();
  const supabase = createClient();
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (!signal?.aborted && isTransientAuthError(sessionError)) throw new NamespaceTransportError();
  if (sessionError || signal?.aborted) throw new Error("installation_context_unavailable");
  if (!sessionData.session) return null;

  const installationId = getOrCreateInstallationId();
  const request = supabase.rpc("ensure_device_installation_context", {
    p_installation_id: installationId,
  });
  const { data, error, status } = await (signal ? request.abortSignal(signal) : request);
  if (!signal?.aborted && error && (status === 0 || status === 429 || status >= 500))
    throw new NamespaceTransportError();
  const context = data?.[0];
  if (error || !context || context.context_state !== "active") {
    throw new Error("installation_context_unavailable");
  }
  return Object.freeze({
    installation_id: context.installation_id,
    auth_context_id: context.auth_context_id,
    participant_id: context.participant_id,
    binding_id: context.binding_id,
    binding_epoch: context.binding_epoch,
    auth_kind: context.auth_kind,
  });
}
