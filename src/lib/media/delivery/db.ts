import "server-only";
import { Client, type ClientConfig } from "pg";
import type { ObservationListRequest } from "../observation-list-contract";
import {
  DELIVERY_LIFETIME_MS,
  type DeliveryDb,
  type Identity,
  type Preparation,
  type Selection,
} from "./protocol";

export const CALLER_CHECK = `select
  session_user = current_user and not r.rolsuper and not r.rolinherit and not r.rolcreaterole
  and not r.rolcreatedb and not r.rolreplication and not r.rolbypassrls and r.rolcanlogin
  and not pg_has_role(r.oid,'media_delivery_server','USAGE')
  and not exists (select 1 from pg_auth_members m where m.member=r.oid and m.admin_option)
  and (select array_agg(x.rolname::text order by x.rolname) from pg_roles x
    where x.oid <> r.oid and pg_has_role(r.oid,x.oid,'MEMBER')) = array['media_delivery_server']::text[]
  and not exists (select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('public','private','auth','storage') and (c.relowner=r.oid or exists
      (select 1 from aclexplode(c.relacl) a where a.grantee=r.oid)))
  and not exists (select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','private','auth','storage') and (p.proowner=r.oid or exists
      (select 1 from aclexplode(p.proacl) a where a.grantee=r.oid))) as safe, pg_backend_pid() pid,
  (select backend_start::text from pg_stat_activity where pid=pg_backend_pid()) backend_start
  from pg_roles r where r.rolname=session_user`;

/** No shared application pool, privileged login, TLS downgrade or URL SSL overrides. */
export function deliveryDbConfig(
  env: Record<string, string | undefined> = process.env,
): ClientConfig {
  const url = new URL(env.MEDIA_DELIVERY_DATABASE_URL ?? "");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.username ||
    !url.password ||
    url.search ||
    [
      "postgres",
      "supabase_admin",
      "service_role",
      "authenticator",
      "authenticated",
      "anon",
      "media_delivery_server",
    ].includes(decodeURIComponent(url.username)) ||
    env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
  )
    throw new Error("media_delivery_unavailable");
  return {
    connectionString: url.toString(),
    ssl: {
      rejectUnauthorized: true,
      ...(env.MEDIA_DELIVERY_DATABASE_CA ? { ca: env.MEDIA_DELIVERY_DATABASE_CA } : {}),
    },
  };
}

/** Exported for local tests with their own synthetic login/transport; the route uses strict TLS config only. */
export function createDeliveryDb(config: ClientConfig): DeliveryDb & {
  confirmObservationList(
    identity: Identity & { authSessionId: string },
    input: ObservationListRequest,
    signal: AbortSignal,
  ): Promise<unknown>;
  originalCustodyInventory(
    identity: Identity & { authSessionId: string },
    survey: string,
    after: string | null,
    signal: AbortSignal,
  ): Promise<unknown>;
} {
  async function transaction(
    sql: string,
    values: unknown[],
    signal?: AbortSignal,
    optionalFunction?: string,
  ) {
    const boundedConfig = {
      ...config,
      options: "-c search_path=pg_catalog",
      connectionTimeoutMillis: DELIVERY_LIFETIME_MS,
      statement_timeout: DELIVERY_LIFETIME_MS,
      idle_in_transaction_session_timeout: DELIVERY_LIFETIME_MS,
    };
    const client = new Client(boundedConfig);
    let backend: { pid: number; backend_start: string } | undefined;
    let interruption: Promise<void> | undefined;
    async function terminateOwnSession() {
      if (!backend) return;
      const cleanup = new Client(boundedConfig);
      cleanup.on("error", () => {});
      try {
        await cleanup.connect();
        // Same dedicated LOGIN over verified TLS. PostgreSQL permits terminating its own sessions.
        // PID + exact backend start + session owner prevent a reused PID targeting another request.
        await cleanup.query(
          "select pg_terminate_backend(pid) from pg_stat_activity where pid=$1 and backend_start=$2::timestamptz and usename=session_user",
          [backend.pid, backend.backend_start],
        );
      } finally {
        await cleanup.end().catch(() => {});
      }
    }
    // Socket failure while COMMIT is outstanding is an uncertain outcome, never success.
    client.on("error", () => {});
    const abort = () => {
      // Closing a socket alone need not wake a PostgreSQL lock wait. No plaintext CancelRequest.
      interruption ??= terminateOwnSession().catch(() => {});
      void client.end().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      await client.connect();
      const caller = (await client.query(CALLER_CHECK)).rows[0];
      if (caller?.safe !== true) throw new Error("unsafe caller");
      backend = caller;
      signal?.throwIfAborted();
      await client.query("begin isolation level read committed");
      await client.query("set local role media_delivery_server");
      const exists =
        !optionalFunction ||
        (
          await client.query("select to_regprocedure($1) is not null as present", [
            optionalFunction,
          ])
        ).rows[0]?.present === true;
      const result = exists ? await client.query(sql, values) : null;
      signal?.throwIfAborted();
      const commit = await client.query("commit");
      if (commit.command !== "COMMIT") throw new Error("unacknowledged commit");
      signal?.throwIfAborted();
      return result ? result.rows[0]?.payload : null;
    } catch {
      // Destroy the dedicated connection; do not return a transaction/role to a pool or retry.
      throw new Error("media_delivery_unavailable");
    } finally {
      signal?.removeEventListener("abort", abort);
      await client.end().catch(() => {});
      await interruption;
    }
  }
  const evidence = (i: Identity) => [i.subject, i.anonymous];
  return {
    originalCustodyInventory(identity, survey, after, signal) {
      return transaction(
        "select private.owner_original_custody_inventory($1,$2,$3,$4,$5,$6) payload",
        [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          survey,
          after,
        ],
        signal,
      );
    },
    confirmObservationList(identity, input, signal) {
      return transaction(
        "select private.confirm_owner_observation_list($1,$2,$3,$4,$5,$6,$7,$8) payload",
        [
          identity.subject,
          identity.expiresAt,
          identity.binding,
          identity.authSessionId,
          input.survey,
          JSON.stringify(
            input.detail
              ? input.rows.map((row) => ({
                  ...row,
                  detail: true,
                  migrated_media: input.migratedMedia,
                }))
              : input.rows,
          ),
          JSON.stringify(input.candidates),
          input.images,
        ],
        signal,
        input.detail
          ? "private.confirm_owner_observation_list(uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean)"
          : undefined,
      );
    },
    async resolve(identity: Identity, selection: Selection, signal: AbortSignal) {
      const value = await transaction(
        "select private.resolve_media_delivery($1,$2,$3,$4,$5,$6) payload",
        [
          ...evidence(identity),
          selection.media,
          selection.objectClass,
          selection.version,
          identity.expiresAt,
        ],
        signal,
      );
      if (
        !value ||
        typeof value.request_id !== "string" ||
        typeof value.storage_bucket !== "string" ||
        typeof value.storage_path !== "string"
      )
        throw new Error("media_delivery_unavailable");
      return value as Preparation;
    },
    async finalize(preparation, identity, selection, signal) {
      const sql =
        selection.objectClass === "original"
          ? "select private.authorize_original_media_delivery($1,$2,$3,$4) payload"
          : "select private.authorize_derivative_media_delivery($1,$2,$3,$4) payload";
      const value = await transaction(
        sql,
        [preparation.request_id, ...evidence(identity), identity.expiresAt],
        signal,
      );
      if (
        value?.request_id !== preparation.request_id ||
        !Number.isFinite(Date.parse(value?.authorized_at))
      )
        throw new Error("media_delivery_unavailable");
    },
    async discard(preparation) {
      await transaction(
        "select private.discard_media_delivery($1) payload",
        [preparation.request_id],
        AbortSignal.timeout(300_000),
      );
    },
  };
}
