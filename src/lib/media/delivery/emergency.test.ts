import { afterEach, expect, it, vi } from "vitest";
import {
  watchAccount,
  ACCOUNT_CHECK_INTERVAL_MS,
  ACCOUNT_CHECK_TIMEOUT_MS,
  ACCOUNT_LEASE_MS,
} from "./emergency";

afterEach(() => vi.useRealTimers());
function fixture(check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {})) {
  vi.useFakeTimers();
  const stop = vi.fn(),
    record = vi.fn(),
    abort = new AbortController();
  const watch = watchAccount(check, stop, abort.signal, () => performance.now(), record);
  return { check, stop, record, abort, watch };
}
it("renews only live account checks and leaves no timer after a completed response", async () => {
  const f = fixture();
  await f.watch.ready;
  await vi.advanceTimersByTimeAsync(ACCOUNT_LEASE_MS * 3);
  expect(f.check).toHaveBeenCalledTimes(7);
  f.watch.assertActive();
  f.watch.close();
  await vi.advanceTimersByTimeAsync(ACCOUNT_LEASE_MS * 2);
  expect(f.check).toHaveBeenCalledTimes(7);
  expect(f.stop).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("account refusal cancels without waiting for a stream pull and cannot revive", async () => {
  const f = fixture();
  await f.watch.ready;
  f.check.mockRejectedValue(new Error("private upstream error"));
  await vi.advanceTimersByTimeAsync(ACCOUNT_CHECK_INTERVAL_MS);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(() => f.watch.assertActive()).toThrow("media_delivery_unavailable");
  expect(f.record.mock.calls.map(([e]) => e.state)).toEqual([
    "started",
    "stop_requested",
    "closed",
  ]);
  expect(JSON.stringify(f.record.mock.calls)).not.toContain("private upstream error");
  f.check.mockResolvedValue();
  await vi.advanceTimersByTimeAsync(ACCOUNT_LEASE_MS);
  expect(f.check).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
it("a hung transport that ignores abort fails closed by lease expiry", async () => {
  const f = fixture();
  await f.watch.ready;
  f.check.mockImplementation(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(ACCOUNT_CHECK_INTERVAL_MS + ACCOUNT_CHECK_TIMEOUT_MS);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.check.mock.calls[1][0].aborted).toBe(true);
  expect(() => f.watch.assertActive()).toThrow();
  expect(vi.getTimerCount()).toBe(0);
});
it("an initial refusal never grants a lease", async () => {
  const f = fixture(
    vi.fn(async () => {
      throw new Error("denied");
    }),
  );
  await expect(f.watch.ready).rejects.toThrow();
  expect(f.stop).toHaveBeenCalledOnce();
  expect(() => f.watch.assertActive()).toThrow();
});
it("a delayed event loop cannot renew or emit bytes using an expired lease", async () => {
  let time = 0;
  const check = vi.fn(async () => {}),
    stop = vi.fn();
  const f = watchAccount(
    check,
    stop,
    new AbortController().signal,
    () => time,
    () => {},
  );
  await f.ready;
  time = ACCOUNT_LEASE_MS;
  expect(() => f.assertActive()).toThrow();
  expect(stop).toHaveBeenCalledOnce();
});
it("abort cancels pending authority checks and does not leave renewal timers", async () => {
  const f = fixture();
  await f.watch.ready;
  f.abort.abort();
  expect(() => f.watch.assertActive()).toThrow();
  await vi.advanceTimersByTimeAsync(ACCOUNT_LEASE_MS);
  expect(f.check).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
