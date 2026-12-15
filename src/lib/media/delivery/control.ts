import "server-only";

// Immediate local hook; cross-instance account stop is enforced by the Auth lease.
const active = new Map<string, Set<() => void>>();
export function registerDelivery(subject: string, stop: () => void) {
  const stops = active.get(subject) ?? new Set();
  stops.add(stop);
  active.set(subject, stops);
  return () => {
    stops.delete(stop);
    if (!stops.size) active.delete(subject);
  };
}
/** Trusted emergency control only; deliberately no browser-accessible control endpoint. */
export function forceStopMediaDeliveries(subject?: string) {
  for (const [id, stops] of active)
    if (!subject || id === subject) for (const stop of [...stops]) stop();
}
