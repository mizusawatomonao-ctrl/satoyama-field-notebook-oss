import "server-only";
import { Client, type ClientConfig } from "pg";
import { deliveryDbConfig } from "../media/delivery/db";
import { createUploadIdentityVerifier } from "../media/native-v2/identity";
import type { UploadIdentity } from "../media/native-v2/protocol";
import type { ObservationSearchInput } from "../field/owner-observation-search-contract";
import type { UpperInput } from "./upper-contract";

export const DELETE_CALLER_CHECK = `select session_user=current_user and
  not r.rolsuper and not r.rolinherit and not r.rolcreaterole and not r.rolcreatedb
  and not r.rolreplication and not r.rolbypassrls and r.rolcanlogin
  and not pg_has_role(r.oid,'test_delete_server','USAGE')
  and (select array_agg(x.rolname::text order by x.rolname) from pg_roles x
    where x.oid<>r.oid and pg_has_role(r.oid,x.oid,'MEMBER'))=array['test_delete_server']::text[] as safe
  from pg_roles r where r.rolname=session_user`;

export function testDeleteDbConfig(env: Record<string, string | undefined> = process.env) {
  return deliveryDbConfig({
    MEDIA_DELIVERY_DATABASE_URL: env.TEST_DELETE_DATABASE_URL,
    MEDIA_DELIVERY_DATABASE_CA: env.TEST_DELETE_DATABASE_CA,
    NODE_TLS_REJECT_UNAUTHORIZED: env.NODE_TLS_REJECT_UNAUTHORIZED,
  });
}

export class TestDeleteRejected extends Error {}

type ListStage = "identity" | "connection" | "caller" | "query" | "response";

export class TestDeleteListError extends Error {
  readonly reason?: "tls" | "login" | "network" | "permission";

  constructor(
    readonly stage: ListStage,
    error?: unknown,
  ) {
    super("test_delete_list_unavailable");
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (typeof code !== "string") return;
    if (
      [
        "ERR_TLS_CERT_ALTNAME_INVALID",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "CERT_HAS_EXPIRED",
      ].includes(code)
    ) {
      this.reason = "tls";
    } else if (["28000", "28P01"].includes(code)) {
      this.reason = "login";
    } else if (
      ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"].includes(code)
    ) {
      this.reason = "network";
    } else if (code === "42501") {
      this.reason = "permission";
    }
  }
}

/** Transport failure, including COMMIT response loss, is always UNKNOWN.
 * Retain the original request ID; the owner UI uses the limited self reader.
 * Internal recovery capabilities remain server-only.
 * Never retry a mutation here. Media/observation Storage orchestration reads the same
 * durable job first and remains in its separate server-only adapter.
 */
export function createTestDeleteDb(config: ClientConfig) {
  async function transaction(sql: string, values: unknown[], observationList = false) {
    const db = new Client({
      ...config,
      options: "-c search_path=pg_catalog",
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      lock_timeout: 500,
      idle_in_transaction_session_timeout: 5000,
    });
    db.on("error", () => {});
    let began = false;
    let committing = false;
    let stage: ListStage = "connection";
    try {
      await db.connect();
      stage = "caller";
      if ((await db.query(DELETE_CALLER_CHECK)).rows[0]?.safe !== true)
        throw new Error("unsafe caller");
      await db.query("begin isolation level read committed");
      began = true;
      await db.query("set local role test_delete_server");
      stage = "query";
      const result = await db.query(sql, values);
      committing = true;
      const commit = await db.query("commit");
      if (commit.command !== "COMMIT") throw new Error("unknown commit");
      return result.rows[0]?.payload as Record<string, unknown>;
    } catch (error) {
      if (observationList) throw new TestDeleteListError(stage, error);
      if (
        began &&
        !committing &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["42501", "P0002", "55P03"].includes(String(error.code))
      ) {
        // Only a PostgreSQL refusal followed by acknowledged ROLLBACK is known
        // not to have admitted a job. COMMIT errors never enter this branch.
        const rollback = await db.query("rollback").catch(() => null);
        if (rollback?.command === "ROLLBACK")
          throw new TestDeleteRejected("test_delete_unavailable");
      }
      throw new Error("test_delete_unknown_or_unavailable");
    } finally {
      await db.end().catch(() => {});
    }
  }
  return {
    retireOriginal(
      identity: UploadIdentity,
      action:
        "plan" | "start" | "read" | "claim" | "recover" | "finish" | "uncertain" | "reappeared",
      survey: string,
      media: string,
      operation: string,
      input: unknown = null,
    ) {
      if (identity.anonymous || !identity.authSessionId)
        throw new TestDeleteRejected("original_retirement_unavailable");
      return transaction("select private.retire_original($1,$2,$3,$4,$5,$6,$7,$8,$9) payload", [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
        action,
        survey,
        media,
        operation,
        input,
      ]);
    },
    searchWithoutAttachments(identity: UploadIdentity, input: ObservationSearchInput) {
      if (identity.anonymous || !identity.authSessionId) throw new TestDeleteRejected();
      return transaction(
        "select private.search_own_observations_without_attachments($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) payload",
        [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          input.surveyId ?? null,
          input.from ?? null,
          input.through ?? null,
          input.unnamed,
          input.cursor?.at ?? null,
          input.cursor?.id ?? null,
        ],
      );
    },
    bundleUi(
      identity: UploadIdentity,
      action: "list" | "preview" | "request" | "inspect" | "stop",
      observationId: string | null = null,
      requestId: string | null = null,
      preview: unknown = null,
    ) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction(
        "select private.test_delete_bundle_ui($1,$2,$3,$4,$5,$6,$7,$8) payload",
        [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          action,
          observationId,
          requestId,
          preview,
        ],
        action === "list",
      );
    },
    upperUi(identity: UploadIdentity, input: UpperInput, config: unknown, digest: string | null) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      const actor = [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
      ];
      if (input.action === "programs") {
        return transaction("select private.upper_cleanup_programs($1,$2,$3,$4,$5) payload", [
          ...actor,
          config,
        ]);
      }
      return transaction("select private.upper_cleanup($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) payload", [
        ...actor,
        input.action,
        input.kind,
        input.targetId,
        input.requestId,
        digest,
        config,
      ]);
    },
    candidate(identity: UploadIdentity, observationId: string, marked: boolean | undefined) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      if (marked === undefined)
        return transaction(
          "select private.test_delete_candidate_for_display($1,$2,$3,$4,$5) payload",
          [
            identity.subject,
            identity.expiresAt,
            identity.binding,
            identity.authSessionId,
            observationId,
          ],
        );
      return transaction("select private.test_delete_candidate($1,$2,$3,$4,$5,$6) payload", [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
        observationId,
        marked,
      ]);
    },
    mediaDisposalUi(
      identity: UploadIdentity,
      action: "preview" | "confirm" | "inspect",
      observationId: string,
      mediaId: string | null,
      requestId: string,
      input: unknown = null,
    ) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction("select private.media_disposal_ui($1,$2,$3,$4,$5,$6,$7,$8,$9) payload", [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
        action,
        observationId,
        mediaId,
        requestId,
        input,
      ]);
    },
    stopDisposal(identity: UploadIdentity, observationId: string) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction("select private.media_disposal_stop($1,$2,$3,$4,$5) payload", [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
        observationId,
      ]);
    },
    mediaDisposalStep(
      identity: UploadIdentity,
      parent: string,
      action: "read" | "begin" | "absent" | "claim" | "finalize",
      child: string | null = null,
      input: unknown = null,
    ) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction("select private.media_disposal_step($1,$2,$3,$4,$5,$6,$7,$8) payload", [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
        parent,
        action,
        child,
        input,
      ]);
    },
    bundleInternal(jobId: string, action: "read" | "begin_delete" | "finalize") {
      return transaction("select private.test_delete_bundle_internal($1,$2) payload", [
        jobId,
        action,
      ]);
    },
    bundleSteps(identity: UploadIdentity, parent: string) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      const step = (child: string | null, action: string, evidence: unknown = null) =>
        transaction("select private.test_delete_bundle_step($1,$2,$3,$4,$5,$6,$7,$8) payload", [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          parent,
          child,
          action,
          evidence,
        ]);
      return {
        bundleInternal(job: string, action: "read" | "begin_delete" | "finalize") {
          if (job !== parent) throw new Error("test_delete_target_mismatch");
          return step(null, action);
        },
        photoInternal(
          child: string,
          action: "read" | "begin_delete" | "evidence" | "finalize",
          evidence?: unknown,
        ) {
          return step(child, action, evidence);
        },
      };
    },
    async photoLease<T>(
      jobId: string,
      work: (signal: AbortSignal) => Promise<T>,
    ): Promise<T | null> {
      const db = new Client({
        ...config,
        options: "-c search_path=pg_catalog",
        connectionTimeoutMillis: 5000,
        statement_timeout: 5000,
      });
      const controller = new AbortController();
      db.on("error", () => controller.abort());
      try {
        await db.connect();
        if ((await db.query(DELETE_CALLER_CHECK)).rows[0]?.safe !== true)
          throw new Error("unsafe caller");
        await db.query("begin isolation level read committed; set local role test_delete_server");
        const locked = (await db.query("select private.test_delete_photo_lock($1) locked", [jobId]))
          .rows[0]?.locked;
        const commit = await db.query("commit");
        if (commit.command !== "COMMIT") throw new Error("unknown lease");
        if (locked !== true) return null;
        controller.signal.throwIfAborted();
        return await work(controller.signal);
      } finally {
        controller.abort();
        await db.end().catch(() => {});
      }
    },
    photoUi(
      identity: UploadIdentity,
      action: "preview" | "request" | "inspect" | "history",
      observationId: string,
      mediaId: string | null = null,
      requestId: string | null = null,
      preview: unknown = null,
    ) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction(
        "select private.test_delete_photo_ui($1,$2,$3,$4,$5,$6,$7,$8,$9) payload",
        [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          action,
          observationId,
          mediaId,
          requestId,
          preview,
        ],
      );
    },
    photoInternal(
      jobId: string,
      action: "read" | "begin_delete" | "evidence" | "finalize",
      evidence: unknown = null,
    ) {
      return transaction("select private.test_delete_photo_internal($1,$2,$3) payload", [
        jobId,
        action,
        evidence,
      ]);
    },
    ui(
      identity: UploadIdentity,
      action: "list" | "preview" | "request" | "inspect",
      observationId: string | null = null,
      requestId: string | null = null,
      preview: unknown = null,
    ) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction("select private.test_delete_ui($1,$2,$3,$4,$5,$6,$7,$8) payload", [
        identity.subject,
        identity.expiresAt,
        identity.binding,
        identity.authSessionId,
        action,
        observationId,
        requestId,
        preview,
      ]);
    },
    async request(
      identity: UploadIdentity,
      scopeId: string,
      observationId: string,
      requestId: string | null,
      preview: unknown,
      previewOnly: boolean,
    ) {
      if (identity.anonymous || !identity.authSessionId) throw new Error("test_delete_unavailable");
      return transaction(
        "select private.test_delete_request_or_inspect($1,$2,$3,$4,$5,$6,$7,$8,$9) payload",
        [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          scopeId,
          observationId,
          requestId,
          preview,
          previewOnly,
        ],
      );
    },
    inspectInternal(requestId: string) {
      return transaction("select private.test_delete_find_job($1) payload", [requestId]);
    },
    reconcileInternal(jobId: string, finalize = false) {
      return transaction("select private.test_delete_reconcile($1,$2) payload", [jobId, finalize]);
    },
  };
}

/** Core PR1 library. PR2's owner adapter exposes only the limited self surface.
 * Production LOGIN issuance and enabling this flag/scope are separate actions.
 */
export function createTestDeleteServer(env: Record<string, string | undefined> = process.env) {
  const db = createTestDeleteDb(testDeleteDbConfig(env));
  const verify = createUploadIdentityVerifier(
    env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
  );
  return {
    async previewOrRequest(
      request: Request,
      scopeId: string,
      observationId: string,
      requestId: string | null,
      preview: unknown,
      previewOnly = true,
    ) {
      if (env.TEST_DELETE_NO_MEDIA_ENABLED !== "true") throw new Error("test_delete_unavailable");
      const identity = await verify(request, AbortSignal.timeout(5000));
      return db.request(identity, scopeId, observationId, requestId, preview, previewOnly);
    },
    inspectInternal: db.inspectInternal,
    reconcileInternal: db.reconcileInternal,
  };
}
