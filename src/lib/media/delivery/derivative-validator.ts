import "server-only";
import { createHmac } from "node:crypto";
import type { Identity, Preparation, Selection } from "./protocol";
import { DERIVATIVE_MIME } from "../derivative-cache-contract";

export function configuredDerivativeValidator(
  env: Record<string, string | undefined> = process.env,
) {
  return env.MEDIA_DERIVATIVE_CACHE_ENABLED === "true"
    ? createDerivativeValidator(env.MEDIA_DELIVERY_STORAGE_KEY ?? "")
    : undefined;
}

/** Bind an opaque validator to the authorized subject, complete binding and
 * exact registered representation. Never expose a Storage path/validator. */
export function createDerivativeValidator(secret: string) {
  if (!secret) throw new Error("media_delivery_unavailable");
  return (identity: Identity, object: Preparation, selection: Selection, response: Response) => {
    const source = response.headers.get("etag");
    if (
      selection.range !== null ||
      !["thumbnail", "poster"].includes(selection.objectClass) ||
      object.storage_bucket !== "v2-media" ||
      !DERIVATIVE_MIME.test(
        response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "",
      ) ||
      !source ||
      !/^"[\x21\x23-\x7e]{1,256}"$/.test(source)
    )
      return null;
    const digest = createHmac("sha256", secret)
      .update(
        JSON.stringify([
          "sfn-registered-derivative-v1",
          identity.subject,
          identity.binding,
          object.storage_bucket,
          object.storage_path,
          selection.media,
          selection.objectClass,
          selection.version,
          response.headers.get("content-type"),
          response.headers.get("content-length"),
          source,
        ]),
      )
      .digest("base64url");
    return `"sfn1-${digest}"`;
  };
}
