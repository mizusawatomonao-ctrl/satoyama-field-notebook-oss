import "server-only";
import { createIdentityVerifier } from "../delivery/identity";
import { UUID } from "../delivery/protocol";
import type { UploadIdentity } from "./protocol";

/** Session claim is read only after the exact Bearer was verified by Auth. */
export function createUploadIdentityVerifier(url: string, key: string, transport?: typeof fetch) {
  const verify = createIdentityVerifier(url, key, transport);
  return async (request: Request, signal: AbortSignal): Promise<UploadIdentity> => {
    const identity = await verify(request, signal);
    const token = request.headers.get("authorization")!.slice(7);
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return {
      ...identity,
      ...(typeof claims.session_id === "string" && UUID.test(claims.session_id)
        ? { authSessionId: claims.session_id }
        : {}),
    };
  };
}
