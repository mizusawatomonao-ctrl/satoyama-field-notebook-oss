import type { DrainAssessment, DrainTarget, RetirementDependencies } from "./workflow";

type Evidence = {
  reference: string;
  work: readonly (
    | { state: "settled" }
    | { state: "capability_active"; until: number }
    | { state: "unsettled" | "contradiction" | "unknown" }
  )[];
};

type DrainDependencies = {
  // Inspect the available target records and current capabilities. Include
  // concrete pending transfers, writers, derivative generation and prior
  // DELETEs even when an associated capability already expired.
  observe(
    targets: readonly DrainTarget[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, Evidence>>;
  // Use the existing management receipt path. Revalidate the staged operation,
  // fixed identity and last attempt at the write and return the committed receipt.
  record(
    target: DrainTarget,
    evidenceReference: string,
    signal: AbortSignal,
  ): Promise<Extract<DrainAssessment, { state: "ready" }>["receipt"]>;
  now?: () => number;
};

export function createDrainReviewer(
  deps: DrainDependencies,
): NonNullable<RetirementDependencies["reviewDrain"]> {
  const now = deps.now ?? Date.now;
  return async (targets, signal) => {
    const observations = await deps.observe(targets, signal);
    const assessments = new Map<string, DrainAssessment>();
    for (const target of targets) {
      if (signal.aborted) break;
      const evidence = observations.get(target.operation);
      if (!evidence?.reference || evidence.reference.length > 200) {
        assessments.set(target.operation, { state: "hold", reason: "availability_unknown" });
        continue;
      }
      let until = 0;
      let reason:
        "availability_unknown" | "unsettled_operation" | "contradictory_evidence" | undefined;
      for (const item of evidence.work) {
        if (item.state === "contradiction") {
          reason = "contradictory_evidence";
          break;
        }
        if (item.state === "unsettled") reason = "unsettled_operation";
        if (item.state === "unknown") reason ??= "availability_unknown";
        if (item.state === "capability_active") {
          if (Number.isFinite(item.until) && item.until > now())
            until = Math.max(until, item.until);
          else reason ??= "availability_unknown";
        }
      }
      if (reason) {
        assessments.set(target.operation, { state: "hold", reason });
      } else if (until) {
        assessments.set(target.operation, { state: "wait", until });
      } else {
        try {
          const receipt = await deps.record(target, evidence.reference, signal);
          assessments.set(target.operation, { state: "ready", receipt });
        } catch {
          assessments.set(target.operation, { state: "hold", reason: "availability_unknown" });
        }
      }
    }
    return assessments;
  };
}
