import type { Identity } from "../delivery/protocol";
import {
  requestSchema,
  type Intent,
  type Reference,
  type Reservation,
  type Receipt,
  type ResumePermit,
} from "./contract";
import type { Evidence } from "./storage";

export interface Snapshot {
  reservation: Reservation;
  receipt: Receipt | null;
  resume_permit?: ResumePermit;
}
export type UploadIdentity = Identity & { authSessionId?: string };
export interface UploadDb {
  deleted?(
    i: UploadIdentity,
    operationId: string,
    reservationId: string | null,
    signal: AbortSignal,
  ): Promise<boolean>;
  reserve(i: UploadIdentity, intent: Intent, signal: AbortSignal): Promise<Reservation>;
  inspect(i: UploadIdentity, ref: Reference, signal: AbortSignal): Promise<Snapshot>;
  finish(
    i: UploadIdentity,
    ref: Reference,
    evidence: Evidence,
    signal: AbortSignal,
  ): Promise<Snapshot>;
  resume?(
    i: UploadIdentity,
    ref: Reference,
    requestId: string,
    signal: AbortSignal,
  ): Promise<Snapshot>;
}
export interface UploadDependencies {
  historicalOnly?: boolean;
  verify(request: Request, signal: AbortSignal): Promise<UploadIdentity>;
  resumeEnabled?: boolean;
  db: UploadDb;
  original(r: Reservation, signal: AbortSignal): Promise<Evidence>;
}
const headers = {
  "Cache-Control": "private, no-store",
  Vary: "Authorization",
  "X-Content-Type-Options": "nosniff",
};
export function uploadRefusal(status = 404) {
  return new Response(null, { status, headers });
}
const json = (value: unknown) => Response.json(value, { headers });

/** Errors never prove upload failure or DB rollback. */
export async function nativeUpload(request: Request, deps: UploadDependencies): Promise<Response> {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(240_000)]);
  try {
    // Bound JSON including chunked requests, without an unbounded request.json().
    const reader = request.body?.getReader();
    if (!reader) return uploadRefusal(400);
    let bytes = 0,
      body = "";
    const decoder = new TextDecoder();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 2048) return uploadRefusal(400);
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
    const parsed = requestSchema.safeParse(JSON.parse(body));
    if (!parsed.success) return uploadRefusal(400);
    const input = parsed.data;
    if (input.action === "resume" && !deps.resumeEnabled) return uploadRefusal();
    const identity = await deps.verify(request, signal);
    if (identity.anonymous) return uploadRefusal(403);
    if (
      deps.db.deleted &&
      (await deps.db.deleted(
        identity,
        input.operationId,
        "reservationId" in input ? input.reservationId : null,
        signal,
      ))
    )
      return json({ status: "deleted" });
    if (input.action === "resume" && !identity.authSessionId) return uploadRefusal(403);
    if (input.action === "reserve") {
      const reservation = await deps.db.reserve(identity, input, signal);
      return json({ status: "reserved", reservation: publicReservation(reservation) });
    }
    const ref = { reservationId: input.reservationId, operationId: input.operationId };
    const snapshot = await deps.db.inspect(identity, ref, signal);
    if (snapshot.receipt) return json({ status: "finalized", receipt: snapshot.receipt });
    const evidence = await deps.original(snapshot.reservation, signal);
    const current = await deps.verify(request, signal);
    if (
      current.subject !== identity.subject ||
      current.binding !== identity.binding ||
      current.authSessionId !== identity.authSessionId ||
      current.anonymous
    )
      return uploadRefusal(403);
    // Reconcile matched bytes without registering Media. Finalize is explicit.
    if ((input.action === "reconcile" || deps.historicalOnly) && evidence.outcome === "matched") {
      await deps.db.inspect(current, ref, signal);
      return json({ status: "matched", reservation: publicReservation(snapshot.reservation) });
    }
    if (deps.historicalOnly) return json({ status: "uncertain" });
    if (input.action === "resume" && evidence.outcome === "missing") {
      if (!deps.db.resume) return uploadRefusal(503);
      const result = await deps.db.resume(current, ref, input.requestId, signal);
      signal.throwIfAborted();
      if (result.receipt) return json({ status: "finalized", receipt: result.receipt });
      const p = result.resume_permit;
      if (!p || p.request_id !== input.requestId || p.reservation_id !== ref.reservationId)
        return json({ status: "uncertain" });
      const expires = Date.parse(p.expires_at);
      if (!Number.isFinite(expires)) return json({ status: "uncertain" });
      return json({
        status: expires > Date.now() ? "resumable" : "resume_expired",
        reservation: publicReservation(result.reservation),
        permit: {
          id: p.id,
          request_id: p.request_id,
          reservation_id: p.reservation_id,
          issued_at: p.issued_at,
          expires_at: p.expires_at,
        },
      });
    }
    const result = await deps.db.finish(current, ref, evidence, signal);
    signal.throwIfAborted();
    if (result.receipt) return json({ status: "finalized", receipt: result.receipt });
    if (evidence.outcome === "missing") {
      // Expiration closes INSERT, not the owner's ability to inspect matching
      // bytes. Never turn an expired reservation into upload permission.
      const expires = Date.parse(result.reservation.expires_at);
      if (!Number.isFinite(expires)) return json({ status: "uncertain" });
      if (Number.isFinite(expires) && expires <= Date.now()) return json({ status: "expired" });
      if (result.reservation.state === "reserved")
        return json({ status: "missing", reservation: publicReservation(result.reservation) });
    }
    return json({ status: "uncertain" });
  } catch {
    // Includes unknown COMMIT acknowledgment: recover only through a new,
    // authenticated inspect; never assume success, delete, overwrite or rebook.
    return new Response(JSON.stringify({ status: "uncertain" }), {
      status: 503,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }
}
export function publicReservation(r: Reservation): Reservation {
  return {
    id: r.id,
    operation_id: r.operation_id,
    observation_id: r.observation_id,
    storage_bucket: r.storage_bucket,
    storage_path: r.storage_path,
    expected_size_bytes: Number(r.expected_size_bytes),
    expected_mime_type: r.expected_mime_type,
    expected_sha256: r.expected_sha256,
    expires_at: r.expires_at,
    state: r.state,
  };
}
