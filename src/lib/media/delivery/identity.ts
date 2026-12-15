import "server-only";
import { DeliveryError, UUID, type Identity } from "./protocol";

/** The same incoming credential is verified, with no cookie refresh/substitution. */
export function createIdentityVerifier(
  projectUrl: string,
  publishableKey: string,
  transport: typeof fetch = fetch,
) {
  const base = new URL(projectUrl);
  if (
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password ||
    (base.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(base.hostname))
  )
    throw new Error("media_delivery_unavailable");
  const originalCredentials = new WeakMap<Request, string>();
  const account = async (request: Request, signal: AbortSignal) => {
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
      request.headers.get("authorization") ?? "",
    );
    if (!match) throw new DeliveryError(401);
    const token = match[1];
    const original = originalCredentials.get(request);
    if (original !== undefined && original !== token) throw new DeliveryError(401);
    originalCredentials.set(request, token);
    const headers = { apikey: publishableKey, Authorization: `Bearer ${token}` };
    const auth = await transport(`${base.origin}/auth/v1/user`, {
      headers,
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (auth.status !== 200) throw new DeliveryError(401);
    const user = await auth.json();
    // Decode only AFTER this exact credential has been successfully verified by project Auth.
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (
      !UUID.test(user.id) ||
      claims.sub !== user.id ||
      claims.iss !== `${base.origin}/auth/v1` ||
      claims.aud !== "authenticated" ||
      claims.role !== "authenticated" ||
      typeof claims.is_anonymous !== "boolean" ||
      claims.is_anonymous !== user.is_anonymous ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp * 1000 <= Date.now()
    )
      throw new DeliveryError(401);
    const expiresAt = new Date(claims.exp * 1000).toISOString();
    return {
      subject: user.id as string,
      anonymous: user.is_anonymous as boolean,
      expiresAt,
      headers,
    };
  };
  const verify = async (request: Request, signal: AbortSignal): Promise<Identity> => {
    if (
      !/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.test(
        request.headers.get("authorization") ?? "",
      )
    )
      throw new DeliveryError(401);
    const installation = request.headers.get("x-installation-id"),
      context = request.headers.get("x-auth-context-id");
    if (!installation || !context || !UUID.test(installation) || !UUID.test(context))
      throw new DeliveryError(403);
    const { subject, anonymous, expiresAt, headers } = await account(request, signal);
    const response = await transport(
      `${base.origin}/rest/v1/rpc/ensure_device_installation_context`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_installation_id: installation }),
        cache: "no-store",
        redirect: "error",
        signal,
      },
    );
    if (!response.ok) throw new DeliveryError(403);
    const rows = await response.json();
    const row = rows?.[0];
    if (
      rows.length !== 1 ||
      row.installation_id !== installation ||
      row.auth_context_id !== context ||
      row.context_state !== "active" ||
      !UUID.test(row.participant_id) ||
      !UUID.test(row.binding_id) ||
      !Number.isSafeInteger(row.binding_epoch) ||
      row.binding_epoch < 1 ||
      row.auth_kind !== (anonymous ? "anonymous" : "permanent")
    )
      throw new DeliveryError(403);
    return {
      subject,
      anonymous,
      expiresAt,
      binding: JSON.stringify([
        row.installation_id,
        row.auth_context_id,
        row.participant_id,
        row.binding_id,
        row.binding_epoch,
        row.auth_kind,
      ]),
    };
  };
  return Object.assign(verify, {
    // An existing binding can be verified without touching the installation RPC.
    // The private C entry point validates every edge of this supplied binding.
    async verifiedAccount(request: Request, signal: AbortSignal) {
      const { subject, anonymous, expiresAt } = await account(request, signal);
      return { subject, anonymous, expiresAt };
    },
    async accountActive(request: Request, identity: Identity, signal: AbortSignal) {
      const current = await account(request, signal);
      if (
        current.subject !== identity.subject ||
        current.anonymous !== identity.anonymous ||
        current.expiresAt !== identity.expiresAt
      )
        throw new DeliveryError(401);
      // Deliberately no binding RPC or Media resolution after L. Ordinary post-L
      // membership/binding revocation keeps its Accepted one-response semantics.
    },
  });
}
