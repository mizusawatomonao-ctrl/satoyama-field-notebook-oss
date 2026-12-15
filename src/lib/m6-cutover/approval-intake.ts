import "server-only";
import { z } from "zod";
import { createIdentityVerifier } from "../media/delivery/identity";

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid();
const timestamp = z
  .string()
  .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/)
  .refine((value) => Number.isFinite(Date.parse(value)));
const targetSchema = z.strictObject({
  consent: z.literal("approve_this_survey_only"),
  operation_id: uuid,
  approval_revision: positive,
  survey_id: uuid,
  intended_program_id: uuid,
  site_id: uuid,
  source_survey_updated_at: timestamp,
  site_role_generation: positive,
  intended_manifest_revision: positive,
  manifest_format_version: positive,
  manifest_digest_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const bindingSchema = z.tuple([uuid, uuid, uuid, uuid, positive, z.literal("permanent")]);

/** An authenticated request is NOT a registered approval, readiness or capability.
 * No route, DB caller, credentials, writer or Storage access is installed here.
 */
export function createM6ApprovalIntake(
  projectUrl: string,
  publishableKey: string,
  transport: typeof fetch = fetch,
) {
  // Reuse Auth + installation/binding verification, never M4's database role.
  const verify = createIdentityVerifier(projectUrl, publishableKey, transport);
  return async (request: Request, signal: AbortSignal) => {
    try {
      signal.throwIfAborted();
      if (request.method !== "POST" || request.headers.get("content-type") !== "application/json")
        throw new Error();
      const reader = request.body?.getReader();
      if (!reader) throw new Error();
      const abortRead = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", abortRead, { once: true });
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          signal.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4096) throw new Error();
          chunks.push(value);
        }
      } finally {
        signal.removeEventListener("abort", abortRead);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      signal.throwIfAborted();
      const target = targetSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const identity = await verify(request, signal);
      if (identity.anonymous) throw new Error();
      const [installation, context, participant, binding, epoch] = bindingSchema.parse(
        JSON.parse(identity.binding),
      );
      signal.throwIfAborted();
      return Object.freeze({
        status: "authenticated_intent_only" as const,
        target: Object.freeze(target),
        actor: Object.freeze({
          auth_subject: identity.subject,
          participant_id: participant,
          binding_id: binding,
          binding_epoch: epoch,
          installation_id: installation,
          auth_context_id: context,
          verified_auth_expires_at: identity.expiresAt,
        }),
      });
    } catch {
      // Never propagate private body, token, paths or upstream diagnostics.
      throw new Error("m6_approval_request_rejected");
    }
  };
}
