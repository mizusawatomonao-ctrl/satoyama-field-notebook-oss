import "server-only";
import { Client, type ClientConfig } from "pg";
import { deliveryDbConfig } from "../delivery/db";
import type { Identity } from "../delivery/protocol";
import type { Reservation } from "./contract";
import type { UploadDb, Snapshot, UploadIdentity } from "./protocol";
import { thumbnailSource, type ThumbnailEvidence } from "../thumbnail/contract";
const UPLOAD_DEADLINE_MS = 240_000;
export const CALLER_CHECK = `select
  session_user = current_user and not r.rolsuper and not r.rolinherit and not r.rolcreaterole
  and not r.rolcreatedb and not r.rolreplication and not r.rolbypassrls and r.rolcanlogin
  and not pg_has_role(r.oid,'media_upload_server','USAGE')
  and not exists (select 1 from pg_auth_members m where m.member=r.oid and m.admin_option)
  and (select array_agg(x.rolname::text order by x.rolname) from pg_roles x
    where x.oid <> r.oid and pg_has_role(r.oid,x.oid,'MEMBER')) = array['media_upload_server']::text[]
  and not exists (select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('public','private','auth','storage','media_upload') and (c.relowner=r.oid or exists
      (select 1 from aclexplode(c.relacl) a where a.grantee=r.oid)))
  and not exists (select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','private','auth','storage') and (p.proowner=r.oid or exists
      (select 1 from aclexplode(p.proacl) a where a.grantee=r.oid))) as safe, pg_backend_pid() pid,
  (select backend_start::text from pg_stat_activity where pid=pg_backend_pid()) backend_start
  from pg_roles r where r.rolname=session_user`;

export function uploadDbConfig(
  env: Record<string, string | undefined> = process.env,
): ClientConfig {
  return deliveryDbConfig({
    MEDIA_DELIVERY_DATABASE_URL: env.NATIVE_MEDIA_UPLOAD_DATABASE_URL,
    MEDIA_DELIVERY_DATABASE_CA: env.NATIVE_MEDIA_UPLOAD_DATABASE_CA,
    NODE_TLS_REJECT_UNAUTHORIZED: env.NODE_TLS_REJECT_UNAUTHORIZED,
  });
}
/** Separate connection and role; no transaction spans Storage reads. */
export function createUploadDb(config: ClientConfig, historicalOnly = false) {
  async function transaction(sql: string, values: unknown[], signal?: AbortSignal) {
    const boundedConfig = {
      ...config,
      options: "-c search_path=pg_catalog",
      connectionTimeoutMillis: UPLOAD_DEADLINE_MS,
      statement_timeout: UPLOAD_DEADLINE_MS,
      idle_in_transaction_session_timeout: UPLOAD_DEADLINE_MS,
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
      await client.query("set local role media_upload_server");
      let statement = sql,
        parameters = values;
      if (sql.includes("_native_media_upload_bound(")) {
        const capability = (
          await client.query(
            "select to_regclass('private.media_upload_resume_permits') is not null as installed",
          )
        ).rows[0];
        if (capability?.installed === false) {
          // A historical DB has no permits. After migration, even this legacy
          // entry itself denies resumed operations without the private gate.
          statement = sql.includes("inspect_")
            ? "select private.inspect_native_media_upload($1,$2,$3,$4,$5) payload"
            : "select private.finish_native_media_upload($1,$2,$3,$4,$5,$6,$7,$8,$9) payload";
          parameters = values.slice(0, -1);
        } else if (capability?.installed !== true) throw new Error("native_media_unavailable");
      }
      const result = await client.query(statement, parameters);
      signal?.throwIfAborted();
      const commit = await client.query("commit");
      if (commit.command !== "COMMIT") throw new Error("unacknowledged commit");
      signal?.throwIfAborted();
      return result.rows[0]?.payload;
    } catch {
      // Destroy the dedicated connection; do not return a transaction/role to a pool or retry.
      throw new Error("native_media_unavailable");
    } finally {
      signal?.removeEventListener("abort", abort);
      await client.end().catch(() => {});
      await interruption;
    }
  }

  const identity = (i: Identity) => [i.subject, i.expiresAt, i.binding];
  const thumbnailIdentity = (i: UploadIdentity) => [...identity(i), i.authSessionId ?? null];
  const ref = (r: { reservationId: string; operationId: string }) => [
    r.reservationId,
    r.operationId,
  ];
  const snapshot = (value: unknown): Snapshot => {
    const v = value as Snapshot;
    if (!v?.reservation?.id || !v.reservation.operation_id || !("receipt" in v))
      throw new Error("native_media_unavailable");
    return v;
  };
  const uploads: UploadDb = {
    async deleted(i, operationId, reservationId, signal) {
      // Historical staged CI databases have no photo capability yet.
      const installed = await transaction(
        "select to_regprocedure('private.native_media_photo_terminal(uuid,timestamptz,jsonb,uuid,uuid,uuid)') is not null payload",
        [],
        signal,
      );
      if (!installed) return false;
      return (
        (await transaction(
          "select private.native_media_photo_terminal($1,$2,$3,$4,$5,$6) payload",
          [...identity(i), i.authSessionId ?? null, operationId, reservationId],
          signal,
        )) === true
      );
    },
    async reserve(i, input, signal) {
      const r = (await transaction(
        historicalOnly
          ? "select private.find_native_media_reservation($1,$2,$3,$4,$5,$6,$7,$8) payload"
          : "select private.reserve_native_media_upload($1,$2,$3,$4,$5,$6,$7,$8) payload",
        [
          ...identity(i),
          input.observationId,
          input.operationId,
          input.size,
          input.mime,
          input.sha256,
        ],
        signal,
      )) as Reservation;
      if (
        !r?.id ||
        r.operation_id !== input.operationId ||
        r.observation_id !== input.observationId
      )
        throw new Error("native_media_unavailable");
      return r;
    },
    async inspect(i, r, signal) {
      return snapshot(
        await transaction(
          "select private.inspect_native_media_upload_bound($1,$2,$3,$4,$5,$6) payload",
          [...identity(i), ...ref(r), i.authSessionId ?? null],
          signal,
        ),
      );
    },
    async finish(i, r, e, signal) {
      return snapshot(
        await transaction(
          "select private.finish_native_media_upload_bound($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) payload",
          [
            ...identity(i),
            ...ref(r),
            e.outcome,
            e.outcome === "matched" ? e.size : null,
            e.outcome === "matched" ? e.mime : null,
            e.outcome === "matched" ? e.sha256 : null,
            i.authSessionId ?? null,
          ],
          signal,
        ),
      );
    },
    async resume(i, r, requestId, signal) {
      return snapshot(
        await transaction(
          "select private.resume_native_media_upload($1,$2,$3,$4,$5,$6,$7) payload",
          [...identity(i), ...ref(r), requestId, i.authSessionId ?? null],
          signal,
        ),
      );
    },
  };
  return {
    ...uploads,
    preview(
      i: UploadIdentity,
      observationId: string,
      action:
        | "list"
        | "read"
        | "release"
        | "authorize"
        | "prepare"
        | "inspect"
        | "finish"
        | "grant"
        | "confirm",
      data: unknown,
      signal: AbortSignal,
    ): Promise<unknown> {
      return transaction(
        "select private.owner_preview_operation($1,$2,$3,$4,$5,$6,$7) payload",
        [...thumbnailIdentity(i), observationId, action, data],
        signal,
      );
    },
    async thumbnailSource(i: UploadIdentity, mediaId: string, signal: AbortSignal) {
      return thumbnailSource.parse(
        await transaction(
          "select private.native_v2_thumbnail_source($1,$2,$3,$4,$5) payload",
          [...thumbnailIdentity(i), mediaId],
          signal,
        ),
      );
    },
    async registerThumbnail(
      i: UploadIdentity,
      mediaId: string,
      path: string,
      evidence: ThumbnailEvidence,
      signal: AbortSignal,
    ) {
      const result = await transaction(
        "select private.register_native_v2_thumbnail($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) payload",
        [
          ...thumbnailIdentity(i),
          mediaId,
          path,
          evidence.width,
          evidence.height,
          evidence.size,
          evidence.sha256,
        ],
        signal,
      );
      if (result !== true) throw new Error("native_v2_thumbnail_unavailable");
    },
  };
}
