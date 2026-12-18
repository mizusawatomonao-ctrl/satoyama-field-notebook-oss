import "server-only";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";
import type { UploadIdentity } from "../media/native-v2/protocol";
import { upperKinds } from "./upper-contract";

function sealKey(databaseUrl: string, domain: string) {
  const password = decodeURIComponent(new URL(databaseUrl).password);
  if (password.length < 32) throw new Error("test_delete_unavailable");
  return Buffer.from(hkdfSync("sha256", password, domain, "aes-256-gcm", 32));
}

const upperProof = z.strictObject({
  kind: z.enum(upperKinds),
  targetId: z.uuid(),
  requestId: z.uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.number().int(),
});

export function createUpperPreviewSeal(databaseUrl: string, identity: UploadIdentity) {
  const domain = "satoyama/test-delete/upper-preview/v1";
  const key = sealKey(databaseUrl, domain);
  const aad = Buffer.from(
    JSON.stringify([domain, identity.subject, identity.binding, identity.authSessionId]),
  );
  return {
    seal(
      target: Pick<z.infer<typeof upperProof>, "kind" | "targetId" | "requestId">,
      digest: unknown,
    ) {
      const value = upperProof.parse({
        kind: target.kind,
        targetId: target.targetId,
        requestId: target.requestId,
        digest,
        expires: Date.now() + 10 * 60_000,
      });
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
    },
    open(
      input: Pick<z.infer<typeof upperProof>, "kind" | "targetId" | "requestId"> & {
        proof: string;
      },
    ) {
      const bytes = Buffer.from(input.proof, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(aad);
      decipher.setAuthTag(bytes.subarray(12, 28));
      const value = upperProof.parse(
        JSON.parse(
          Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
        ),
      );
      if (
        value.expires <= Date.now() ||
        value.kind !== input.kind ||
        value.targetId !== input.targetId ||
        value.requestId !== input.requestId
      ) {
        throw new Error("test_delete_unavailable");
      }
      return value.digest;
    },
  };
}

const proof = z
  .object({
    observationId: z.uuid(),
    requestId: z.uuid(),
    mediaId: z.uuid().optional(),
    scopeId: z.uuid(),
    subject: z.uuid(),
    binding: z.string(),
    session: z.uuid(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    expires: z.number().int(),
    owner: z
      .strictObject({
        surveyId: z.uuid(),
        revision: z.string().regex(/^[1-9][0-9]*$/),
        confirmationVersion: z.literal(1),
      })
      .optional(),
  })
  .strict();
// Reuse the dedicated server credential, with domain separation, rather than
// issuing a Production secret or trusting a key supplied in a browser cookie.
// Rotation invalidates outstanding previews and requires fresh confirmation.
export function createPreviewSeal(
  databaseUrl: string,
  ownerObservation = false,
  migratedObservation = false,
  mediaDisposal = false,
) {
  const domain = mediaDisposal
    ? "satoyama/test-delete/media-disposal-preview/v4"
    : migratedObservation
      ? "satoyama/test-delete/migrated-observation-preview/v3"
      : ownerObservation
        ? "satoyama/test-delete/owner-observation-preview/v2"
        : "satoyama/test-delete/preview/v1";
  const prefix = mediaDisposal
    ? "d4."
    : migratedObservation
      ? "m1."
      : ownerObservation
        ? "v2."
        : "";
  const key = sealKey(databaseUrl, domain);
  return {
    seal(
      identity: UploadIdentity,
      observationId: string,
      requestId: string,
      manifest: Record<string, unknown>,
    ) {
      const scope = manifest.scope as Record<string, unknown> | undefined;
      const value = proof.parse({
        observationId,
        requestId,
        ...(mediaDisposal &&
          typeof manifest.media_id === "string" && { mediaId: manifest.media_id }),
        scopeId: manifest.scope_id,
        subject: identity.subject,
        binding: identity.binding,
        session: identity.authSessionId,
        digest: manifestDigest(manifest),
        expires: Date.now() + 10 * 60_000,
        ...(ownerObservation && {
          owner: {
            surveyId: manifest.survey_id,
            revision: scope?.account_revision,
            confirmationVersion: scope?.confirmation_version,
          },
        }),
      });
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(domain));
      const encrypted = Buffer.concat([
        cipher.update(JSON.stringify(value), "utf8"),
        cipher.final(),
      ]);
      return `${prefix}${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
    },
    open(token: string, identity: UploadIdentity) {
      if ((prefix && !token.startsWith(prefix)) || (!prefix && token.includes(".")))
        throw new Error("test_delete_unavailable");
      const bytes = Buffer.from(token.slice(prefix.length), "base64url");
      const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(domain));
      cipher.setAuthTag(bytes.subarray(12, 28));
      const value = proof.parse(
        JSON.parse(
          Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"),
        ),
      );
      if (
        value.expires <= Date.now() ||
        value.subject !== identity.subject ||
        value.binding !== identity.binding ||
        value.session !== identity.authSessionId ||
        Boolean(value.owner) !== ownerObservation
      )
        throw new Error("test_delete_unavailable");
      return value;
    },
  };
}
export function manifestDigest(manifest: unknown): string {
  // pg jsonb key order is stable at its boundary. Canonicalize recursively as
  // well, so object insertion order never affects consent equality in JS.
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, canonical(v)]),
          )
        : value;
  return createHash("sha256")
    .update(JSON.stringify(canonical(manifest)))
    .digest("hex");
}
