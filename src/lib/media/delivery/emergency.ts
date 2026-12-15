import { randomUUID } from "node:crypto";

// Existing project Auth is the authority. No new admin endpoint, credential or shared store.
export const ACCOUNT_CHECK_INTERVAL_MS = 2_000;
export const ACCOUNT_CHECK_TIMEOUT_MS = 2_000;
export const ACCOUNT_LEASE_MS = 4_000;
type Event = {
  event: "m4_account_watch";
  id: string;
  state: "started" | "stop_requested" | "closed" | "upstream_canceled";
};

/** A stopped/unreachable Auth account cannot renew a stream's short, fail-closed lease. */
export function watchAccount(
  check: (signal: AbortSignal) => Promise<void>,
  stop: () => void,
  signal: AbortSignal,
  now = () => performance.now(),
  record: (event: Event) => void = (event) => console.info(JSON.stringify(event)),
) {
  const id = randomUUID();
  let closed = false;
  let cancellationRecorded = false;
  let validUntil = -Infinity;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  const emit = (state: Event["state"]) => {
    // Diagnostics must not prevent cancellation; absent records are NOT an acknowledgment.
    try {
      record({ event: "m4_account_watch", id, state });
    } catch {
      /* best effort */
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(poll);
    clearTimeout(expiry);
    pending?.abort();
    signal.removeEventListener("abort", close);
    emit("closed");
  };
  const fail = () => {
    if (closed) return;
    emit("stop_requested");
    close();
    stop();
  };
  const assertActive = () => {
    if (closed || signal.aborted || now() >= validUntil) {
      fail();
      throw new Error("media_delivery_unavailable");
    }
  };
  const checkOnce = async () => {
    if (closed || signal.aborted) throw new Error("media_delivery_unavailable");
    const started = now();
    pending = new AbortController();
    const current = pending;
    // Enforce timeout even if the transport ignores AbortSignal.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        check(current.signal),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            current.abort();
            reject(new Error("media_delivery_unavailable"));
          }, ACCOUNT_CHECK_TIMEOUT_MS);
        }),
      ]);
      if (
        closed ||
        signal.aborted ||
        now() >= started + ACCOUNT_LEASE_MS ||
        (validUntil !== -Infinity && now() >= validUntil)
      )
        throw new Error("media_delivery_unavailable");
      // Round-trip latency cannot extend authority from a stale successful check.
      validUntil = started + ACCOUNT_LEASE_MS;
      clearTimeout(expiry);
      expiry = setTimeout(fail, Math.max(0, validUntil - now()));
      poll = setTimeout(
        () => {
          void checkOnce().catch(fail);
        },
        Math.max(0, started + ACCOUNT_CHECK_INTERVAL_MS - now()),
      );
    } finally {
      clearTimeout(timeout);
      if (pending === current) pending = undefined;
    }
  };
  signal.addEventListener("abort", close, { once: true });
  emit("started");
  const ready = checkOnce().catch((error) => {
    fail();
    throw error;
  });
  return {
    ready,
    assertActive,
    close,
    acknowledgeUpstreamCancellation() {
      if (cancellationRecorded) return;
      cancellationRecorded = true;
      emit("upstream_canceled");
    },
  };
}
