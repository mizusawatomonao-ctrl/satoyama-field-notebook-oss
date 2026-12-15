import "server-only";
import { Client, type ClientConfig } from "pg";
import { z } from "zod";
import { createM6ApprovalIntake } from "./approval-intake";
import { prepareByteVerification } from "../m6-inventory/byte-verification";
import type { buildProvisionalManifests } from "../m6-inventory/manifest";
import { createIdentityVerifier } from "../media/delivery/identity";

export type Material = { inventory: unknown; index: unknown; manifests: unknown[] };
type Intent = Awaited<ReturnType<ReturnType<typeof createM6ApprovalIntake>>>;
const receiptSchema = z.strictObject({
  status: z.enum(["registered", "replayed"]),
  operation_id: z.uuid(),
  survey_id: z.uuid(),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  approval_audit_id: z.uuid(),
});

/** Deliberately local-only. No environment credential discovery, production
 * route, shared pool or M4/R3 LOGIN. Explicit complete loopback DSN only.
 */
export function localApprovalDbConfig(
  connectionString: string,
  isolatedSupabaseDatabase = false,
): ClientConfig {
  const url = new URL(connectionString);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.port ||
    !url.username ||
    !url.password ||
    url.search ||
    url.hash ||
    (!/^\/[A-Za-z0-9_]+_test$/.test(url.pathname) &&
      !(isolatedSupabaseDatabase && url.pathname === "/postgres"))
  )
    throw new Error("m6_local_writer_unavailable");
  return {
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ssl: false,
    options: "-c search_path=pg_catalog -c timezone=UTC",
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    idle_in_transaction_session_timeout: 15000,
  };
}

export function manifestReference(intent: Intent, material: Material) {
  // Reuse unchanged A/B/C reconstruction and equality checks. This only builds
  // the byte-verification plan; it NEVER fetches/hashes Storage originals.
  const plan = prepareByteVerification(material.inventory, material.index, material.manifests);
  const reference = plan.manifests.find((m) => m.survey_id === intent.target.survey_id);
  const selected = (material.manifests as ReturnType<typeof buildProvisionalManifests>).find(
    (m) => m.manifest.target.survey_id === intent.target.survey_id,
  );
  if (
    !reference ||
    !selected ||
    reference.manifest_digest_sha256 !== intent.target.manifest_digest_sha256 ||
    selected.manifest.format_version !== intent.target.manifest_format_version
  )
    throw new Error("m6_manifest_mismatch");
  return {
    survey_id: reference.survey_id,
    manifest_format_version: selected.manifest.format_version,
    manifest_digest_sha256: reference.manifest_digest_sha256,
    source_survey: selected.manifest.records.surveys![0],
  };
}

/** Public input is the incoming Request, never a caller-asserted actor object.
 * Dedicated LOGIN is checked again INSIDE the SQL function. Its credential is
 * the trusted-server boundary; test credentials are not production operators.
 */
export function createLocalM6AtomicWriter(config: {
  projectUrl: string;
  publishableKey: string;
  connectionString: string;
  material: Material;
  transport?: typeof fetch;
  isolatedSupabaseDatabase?: boolean;
}) {
  const auth = new URL(config.projectUrl);
  if (!["localhost", "127.0.0.1"].includes(auth.hostname))
    throw new Error("m6_local_writer_unavailable");
  const dbConfig = localApprovalDbConfig(config.connectionString, config.isolatedSupabaseDatabase);
  const intake = createM6ApprovalIntake(config.projectUrl, config.publishableKey, config.transport);
  const accountVerifier = createIdentityVerifier(
    config.projectUrl,
    config.publishableKey,
    config.transport,
  );
  const material = structuredClone(config.material);
  return async (request: Request, signal: AbortSignal) => {
    let client: Client | undefined;
    let committing = false;
    const abort = () => {
      void client?.end().catch(() => undefined);
    };
    try {
      signal.throwIfAborted();
      // Snapshot the exact credential/body once, before any asynchronous work.
      const first = request.clone(),
        second = request.clone();
      const intent = await intake(first, signal);
      const manifest = manifestReference(intent, material);
      client = new Client(dbConfig);
      client.on("error", () => undefined);
      signal.addEventListener("abort", abort, { once: true });
      signal.throwIfAborted();
      await client.connect();
      await client.query("begin isolation level read committed");
      await client.query("set local role m6_approval_writer");
      const register = async (verified: Intent) => {
        const result = await client!.query(
          "select private.register_m6_survey_approval($1::jsonb,$2::jsonb) receipt",
          [JSON.stringify(verified), JSON.stringify(manifest)],
        );
        const receipt = receiptSchema.parse(result.rows[0]?.receipt);
        if (
          receipt.operation_id !== intent.target.operation_id ||
          receipt.survey_id !== intent.target.survey_id ||
          receipt.revision !== intent.target.approval_revision
        )
          throw new Error();
        return receipt;
      };
      const receipt = await register(intent);
      // SQL has acquired/retained the authority locks. Verify the SAME credential
      // at Auth again before COMMIT; any failure rolls back audit AND ledger.
      // accountActive performs only Auth /user. Re-running the installation RPC
      // here would try to update last_activity_at behind our own row SHARE lock.
      await accountVerifier.accountActive(
        second,
        {
          subject: intent.actor.auth_subject,
          anonymous: false,
          expiresAt: intent.actor.verified_auth_expires_at,
          binding: JSON.stringify([
            intent.actor.installation_id,
            intent.actor.auth_context_id,
            intent.actor.participant_id,
            intent.actor.binding_id,
            intent.actor.binding_epoch,
            "permanent",
          ]),
        },
        signal,
      );
      const checked = await register(intent);
      if (checked.status !== "replayed" || checked.approval_audit_id !== receipt.approval_audit_id)
        throw new Error();
      signal.throwIfAborted();
      committing = true;
      const commit = await client.query("commit");
      if (commit.command !== "COMMIT") throw new Error();
      signal.throwIfAborted();
      return receipt;
    } catch {
      // Never retry a possibly committed operation, expose credentials or claim
      // rollback after a lost COMMIT response. Same-operation retry reconciles it.
      if (client && !committing) await client.query("rollback").catch(() => undefined);
      throw new Error(committing ? "m6_approval_outcome_uncertain" : "m6_approval_rejected");
    } finally {
      signal.removeEventListener("abort", abort);
      await client?.end().catch(() => undefined);
    }
  };
}
