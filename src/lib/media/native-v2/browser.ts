"use client";

import { createClient } from "@/lib/supabase/client";
import { createClient as createBoundClient } from "@supabase/supabase-js";
import { getPublicEnv } from "@/lib/env";
import { isTransientAuthError, NamespaceTransportError } from "@/lib/auth/availability";
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { installationRuntime, sameBinding, type ContextToken } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import { uploadResultSchema, type UploadResult } from "./contract";

export class MediaUnavailable extends Error {
  name = "MediaUnavailable";
}

/** Shared installation lock, canonical binding checks and fresh Bearer per request.
 * Neither session claims nor UI state authorize access; U2/M4 decide on the server. */
export async function withNativeMediaContext<T>(
  namespace: ActiveNamespace,
  signal: AbortSignal,
  work: (context: NativeMediaContext) => Promise<T>,
): Promise<T> {
  if (namespace.auth_kind !== "permanent") throw new MediaUnavailable();
  const accepted = await installationRuntime.withDispatchLock(namespace, async (token) => {
    const controller = new AbortController();
    const unregister = installationRuntime.registerAbort(token, () => controller.abort());
    const context = new NativeMediaContext(token, AbortSignal.any([signal, controller.signal]));
    try {
      const result = await work(context);
      context.assertCurrent();
      return { result };
    } finally {
      unregister();
    }
  });
  if (!accepted) throw new MediaUnavailable();
  return accepted.result;
}

export class NativeMediaContext {
  readonly client = createClient();
  // The standard upload API has no per-upload signal. Scope its SDK transport
  // to this operation without mutating the shared browser client's transport.
  readonly storage = createBoundClient(
    getPublicEnv().NEXT_PUBLIC_SUPABASE_URL,
    getPublicEnv().NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      accessToken: async () => (await this.headers()).Authorization.slice(7),
      global: {
        fetch: (input, init) => {
          this.assertCurrent();
          return fetch(input, {
            ...init,
            signal: AbortSignal.any([this.signal, AbortSignal.timeout(240_000)]),
          });
        },
      },
    },
  ).storage;
  constructor(
    readonly token: ContextToken,
    readonly signal: AbortSignal,
  ) {}

  assertCurrent() {
    if (this.signal.aborted || !installationRuntime.isCurrent(this.token))
      throw new MediaUnavailable();
  }

  async headers(expectedAccount?: string): Promise<Record<string, string>> {
    this.assertCurrent();
    const verified = await resolveActiveNamespace(this.signal);
    this.assertCurrent();
    if (!verified || !sameBinding(verified, this.token.namespace)) throw new MediaUnavailable();
    return this.bearerHeaders(expectedAccount);
  }

  /** List authorization checks all six fields on the server in the final transaction. */
  async bearerHeaders(expectedAccount?: string): Promise<Record<string, string>> {
    this.assertCurrent();
    const { data, error } = await this.client.auth.getSession();
    this.assertCurrent();
    if (expectedAccount && isTransientAuthError(error)) throw new NamespaceTransportError();
    if (
      error ||
      !data.session ||
      (expectedAccount && data.session.user.id !== expectedAccount) ||
      !data.session.expires_at ||
      data.session.expires_at * 1000 <= Date.now()
    )
      throw new MediaUnavailable();
    const verified = this.token.namespace;
    return {
      Authorization: `Bearer ${data.session.access_token}`,
      "x-installation-id": verified.installation_id,
      "x-auth-context-id": verified.auth_context_id,
    };
  }

  async call(input: unknown): Promise<UploadResult> {
    const headers = await this.headers();
    const response = await fetch("/api/media/native-v2", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(245_000)]),
    });
    this.assertCurrent();
    if ([400, 401, 403, 404].includes(response.status)) throw new MediaUnavailable();
    if (!response.ok) return { status: "uncertain" };
    const parsed = uploadResultSchema.safeParse(await response.json());
    this.assertCurrent();
    return parsed.success ? parsed.data : { status: "uncertain" };
  }
}
