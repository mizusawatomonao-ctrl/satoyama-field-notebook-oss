import "server-only";
import { Client } from "pg";
import { z } from "zod";
import { createM6ApprovalIntake } from "./approval-intake";
import { localApprovalDbConfig, manifestReference, type Material } from "./atomic-writer";
import { createIdentityVerifier } from "../media/delivery/identity";
import {
  createLocalStorageTransport,
  prepareByteVerification,
  verifyBytes,
  byteEvidenceAdmission,
} from "../m6-inventory/byte-verification";
import type { buildProvisionalManifests } from "../m6-inventory/manifest";

const commandSchema = z.strictObject({
  phase: z.enum(["seal", "cutover"]),
  request_id: z.uuid(),
  approval: z.unknown(),
});
const syntheticDerivativeSchema = z.strictObject({
  media_id: z.uuid(),
  derivative_kind: z.enum(["preview", "thumbnail", "poster"]),
  profile_version: z.number().int().positive(),
  bucket: z.string().min(1),
  key: z.string().min(1),
  expected_byte_size: z.number().int().positive(),
  expected_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SyntheticDerivativeExpectation = z.infer<typeof syntheticDerivativeSchema>;
/** Local-only backend library. Storage transport is fixed to this same loopback
 * project; no Hosted transport, credential discovery or public route is added.
 */
export function createLocalM6M7Transition(config: {
  projectUrl: string;
  publishableKey: string;
  storageReadCredential: string;
  connectionString: string;
  material: Material;
  isolatedSupabaseDatabase?: boolean;
  /** Disposable loopback fixture only: digest of known bytes BEFORE upload.
   * This is not a production derivative checksum authority or an HTTP input.
   */
  syntheticDerivativeExpectations?: SyntheticDerivativeExpectation[];
}) {
  const base = new URL(config.projectUrl);
  if (
    !["127.0.0.1", "localhost"].includes(base.hostname) ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new Error("local_cutover_configuration_rejected");
  const dbConfig = localApprovalDbConfig(config.connectionString, config.isolatedSupabaseDatabase);
  const material = structuredClone(config.material);
  const derivativeExpectations = z
    .array(syntheticDerivativeSchema)
    .parse(config.syntheticDerivativeExpectations ?? []);
  if (derivativeExpectations.length && config.isolatedSupabaseDatabase !== true)
    throw new Error("synthetic_derivative_configuration_rejected");
  const intake = createM6ApprovalIntake(base.origin, config.publishableKey);
  const auth = createIdentityVerifier(base.origin, config.publishableKey);
  return async (request: Request, signal: AbortSignal) => {
    let client: Client | undefined;
    let committing = false;
    const abort = () => {
      void client?.end().catch(() => undefined);
    };
    try {
      signal.throwIfAborted();
      if (request.method !== "POST" || request.headers.get("content-type") !== "application/json")
        throw new Error();
      const body = await request.text();
      if (Buffer.byteLength(body) > 8192) throw new Error();
      const command = commandSchema.parse(JSON.parse(body));
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      const approvalRequest = new Request(base.origin, {
        method: "POST",
        headers,
        body: JSON.stringify(command.approval),
      });
      const recheck = approvalRequest.clone();
      const intent = await intake(approvalRequest, signal);
      const reference = manifestReference(intent, material);
      const selected = (material.manifests as ReturnType<typeof buildProvisionalManifests>).find(
        (m) => m.manifest.target.survey_id === intent.target.survey_id,
      )!;
      const records = selected.manifest.records;
      const plan = prepareByteVerification(material.inventory, material.index, material.manifests);
      plan.targets = plan.targets.filter((t) =>
        t.manifest_refs.some((r) => r.survey_id === intent.target.survey_id),
      );
      const assigned = new Set();
      for (const expectation of derivativeExpectations) {
        const matches = plan.targets.filter(
          (t) =>
            t.object_class === "derivative" &&
            t.media_id === expectation.media_id &&
            t.derivative_kind === expectation.derivative_kind &&
            t.profile_version === expectation.profile_version &&
            t.bucket === expectation.bucket &&
            t.key === expectation.key &&
            t.expected_byte_size === expectation.expected_byte_size,
        );
        if (matches.length !== 1 || assigned.has(matches[0])) throw new Error();
        assigned.add(matches[0]);
        // Supply an independent fixture expectation BEFORE GET. M6-C still
        // computes the observed digest and decides MATCH/MISMATCH/UNVERIFIED.
        matches[0].expected_sha256 = expectation.expected_sha256;
      }
      client = new Client(dbConfig);
      client.on("error", () => undefined);
      signal.addEventListener("abort", abort, { once: true });
      await client.connect();
      await client.query("begin isolation level read committed");
      await client.query("set local role m6_approval_writer");
      const args = [JSON.stringify(intent), JSON.stringify(reference), JSON.stringify(records)];
      await client.query("select private.prepare_selected_survey_transition($1,$2,$3,$4,$5)", [
        ...args,
        command.phase,
        command.request_id,
      ]);
      const evidence = await verifyBytes(
        plan,
        createLocalStorageTransport({
          origin: base.origin,
          publishableKey: config.publishableKey,
          storageReadCredential: config.storageReadCredential,
          signal,
        }),
        { mode: "storage", concurrency: 2, timeoutMs: 10000 },
      );
      // Keep the second GET: the DB seal does not yet prove immutability of
      // physical Storage bytes through every privileged/in-flight write path.
      if (
        evidence.results.length !== plan.targets.length ||
        evidence.results.some((r, i) => byteEvidenceAdmission(r, plan.targets[i]) === "rejected")
      )
        throw new Error();
      await auth.accountActive(
        recheck,
        {
          subject: intent.actor.auth_subject,
          anonymous: false,
          expiresAt: intent.actor.verified_auth_expires_at,
          binding: "",
        },
        signal,
      );
      const result =
        command.phase === "seal"
          ? await client.query("select private.seal_selected_survey($1,$2,$3,$4,$5) id", [
              ...args,
              JSON.stringify(evidence),
              command.request_id,
            ])
          : await client.query("select private.cutover_selected_survey($1,$2,$3,$4) id", [
              ...args,
              command.request_id,
            ]);
      signal.throwIfAborted();
      committing = true;
      const committed = await client.query("commit");
      if (committed.command !== "COMMIT") throw new Error();
      signal.throwIfAborted();
      return {
        phase: command.phase,
        id: result.rows[0].id as string,
        verified_objects: evidence.results.length,
      };
    } catch {
      if (client && !committing) await client.query("rollback").catch(() => undefined);
      throw new Error(committing ? "local_cutover_outcome_uncertain" : "local_cutover_rejected");
    } finally {
      signal.removeEventListener("abort", abort);
      await client?.end().catch(() => undefined);
    }
  };
}
