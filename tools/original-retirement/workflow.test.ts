import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createDrainReviewer } from "./drain";
import {
  createRetirementWorkflow,
  type DrainTarget,
  type RetirementDependencies,
  type Target,
} from "./workflow";

vi.mock("server-only", () => ({}));

const sha = "a".repeat(64);
const fingerprint = "b".repeat(64);
const signal = () => new AbortController().signal;

function fixture() {
  let now = Date.parse("2026-12-17T00:00:00Z");
  const stamp = (ms = now) => new Date(ms).toISOString();
  const identity = { id: randomUUID(), version: randomUUID(), size: "10", mime: "video/mp4" };
  const existing = new Map<
    string,
    {
      operation: string;
      approved: string;
      context: DrainTarget;
      claimUntil: string | null;
      retired: boolean;
      absent: boolean;
      attempt: number;
    }
  >();
  const specimen = (): Target => ({
    id: randomUUID(),
    operation: randomUUID(),
    survey: randomUUID(),
    observation: randomUUID(),
    lineage: "native",
    size: 10,
    mime: "video/mp4",
    sha256: sha,
    fingerprint,
    checks: { external: true, display: true, metadata: true },
    hold: null,
  });
  const display = { poster: sha };
  const transport: RetirementDependencies["storage"] = {
    original: vi.fn(async (manifest) =>
      existing.get(manifest.media)?.absent ? "absent" : "match",
    ),
    inspectExact: vi.fn(),
    isAbsent: vi.fn(),
    removeDisposal: vi.fn(),
    displays: vi.fn(async () => display),
    removeOriginal: vi.fn(async (manifest) => {
      existing.get(manifest.media)!.absent = true;
    }),
  };
  function stage(target: Target, approval: string) {
    const context = {
      operation: target.operation,
      media: target.id,
      approval,
      bucket: "v2-media",
      path: `original/${target.id}`,
      storageIdentity: identity,
      stagedAt: stamp(),
      afterAttempt: 0,
      deleteUntil: stamp(now + 60_000),
      deliveryUntil: null,
      priorClaimUntil: null,
      receipt: null,
    } satisfies DrainTarget;
    const item = {
      operation: target.operation,
      approved: approval,
      context,
      claimUntil: null,
      retired: false,
      absent: false,
      attempt: 0,
    };
    existing.set(target.id, item);
    return item;
  }
  const entry = vi.fn<RetirementDependencies["entry"]>(async (action, target, input) => {
    const data = input as { approval?: string };
    let item = existing.get(target.id);
    if (!item && action === "start") item = stage(target, data.approval!);
    if (item && item.operation !== target.operation)
      return { reason: "existing_operation", state: "retirement_pending" };
    if (item && data?.approval && item.approved !== data.approval)
      return { reason: "plan_changed" };
    if (!item && action !== "plan") return { reason: "no_operation" };

    let state = item?.retired
      ? "server_original_retired"
      : item
        ? "retirement_pending"
        : "original_available";
    let claim;
    if (item && (action === "claim" || action === "recover")) {
      item.attempt++;
      item.claimUntil = stamp(now + 15_000);
      claim = { claimed: true, validUntil: item.claimUntil };
    }
    if (item && action === "finish") {
      state = "server_original_retired";
      item.retired = true;
    }
    const path = `original/${target.id}`;
    return {
      state,
      fingerprint,
      cataloguePresent: !item?.absent,
      deleteStarted: !!item?.attempt,
      priorAttempt: item?.attempt || null,
      displayHashes: item?.attempt ? display : null,
      row: {
        id: target.id,
        observation: target.observation,
        survey: target.survey,
        label: null,
        observedAt: stamp(),
        lineage: target.lineage,
        size: target.size,
        mime: target.mime,
        availability: "catalog_present",
        name: null,
        sha256: target.sha256,
        metadata: null,
        derivatives: ["poster"],
        holds: [],
        capturedAt: null,
        captureSource: null,
        width: 10,
        height: 10,
        durationMs: 10,
      },
      manifest: {
        media: target.id,
        observation: target.observation,
        survey: target.survey,
        bucket: "v2-media",
        path,
        lineage: target.lineage,
        size: target.size,
        mime: target.mime,
        sha256: target.sha256,
        type: "video",
        displays: [
          {
            bucket: "v2-media",
            path: "poster.webp",
            kind: "poster",
            size: 8,
            width: 10,
            height: 10,
          },
        ],
      },
      ...(item && {
        operation: {
          id: item.operation,
          storageIdentity: identity,
          startedAt: item.context.stagedAt,
          deleteUntil: item.context.deleteUntil,
          deliveryUntil: item.context.deliveryUntil,
          priorClaimUntil: item.claimUntil,
          drain: item.context.receipt,
          catalogueMatches: !item.absent,
        },
      }),
      ...claim,
    };
  });
  const external = vi.fn<RetirementDependencies["external"]>(async () => ({
    digest: sha,
    size: 10,
    metadataState: "asset_recorded",
  }));
  const wait = vi.fn(async (ms: number) => {
    now += ms;
  });
  const record = vi.fn(async (target: DrainTarget, reference: string) => {
    const recorded = {
      evidenceReference: reference,
      verifiedAt: stamp(),
      validUntil: stamp(now + 10_000),
    };
    existing.get(target.media)!.context.receipt = {
      ...recorded,
      storageIdentity: target.storageIdentity,
      afterAttempt: target.afterAttempt,
    };
    return recorded;
  });
  function fixed(targets: Target[]) {
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        schema: "satoyama-original-retirement-plan",
        version: 1,
        project: "synthetic",
        targets,
      }),
    );
    return { bytes, approval: createHash("sha256").update(bytes).digest("hex") };
  }
  return {
    now: () => now,
    stamp,
    stage,
    existing,
    specimen,
    fixed,
    entry,
    external,
    storage: transport,
    wait,
    record,
  };
}

describe("original retirement batch", () => {
  it("reviews bounded capabilities again, holds concrete pending work, and retires eligible siblings", async () => {
    const f = fixture();
    const [pending, bounded, ready] = [f.specimen(), f.specimen(), f.specimen()];
    const until = f.now() + 2500;
    const observe = vi.fn(
      async (targets: readonly DrainTarget[]) =>
        new Map(
          targets.map((target) => [
            target.operation,
            {
              reference: "synthetic observation",
              work:
                target.media === pending.id
                  ? [
                      { state: "capability_active" as const, until },
                      { state: "unsettled" as const },
                    ]
                  : target.media === bounded.id && f.now() < until
                    ? [{ state: "capability_active" as const, until }]
                    : [{ state: "settled" as const }],
            },
          ]),
        ),
    );
    const workflow = createRetirementWorkflow({
      ...f,
      reviewDrain: createDrainReviewer({ ...f, observe }),
    });
    const { bytes, approval } = f.fixed([pending, bounded, ready]);
    const results = await workflow.runBatch(bytes, approval, signal());
    expect(results.map((r) => [r.operation, r.outcome, r.holdDetail])).toEqual([
      [pending.operation, "held", "unsettled_operation"],
      [bounded.operation, "succeeded", null],
      [ready.operation, "succeeded", null],
    ]);
    expect(results[1]).toMatchObject({
      drainTarget: {
        operation: bounded.operation,
        receipt: { evidenceReference: "synthetic observation", verifiedAt: f.stamp(until) },
      },
    });
    expect(f.wait.mock.calls).toEqual([[2500, expect.any(AbortSignal)]]);
    expect(observe.mock.calls.map(([targets]) => targets.map((t) => t.operation))).toEqual([
      [pending.operation, bounded.operation, ready.operation],
      [bounded.operation],
    ]);
    expect(vi.mocked(f.storage.removeOriginal).mock.calls.map(([m]) => m.media)).toEqual([
      ready.id,
      bounded.id,
    ]);
    await workflow.runBatch(bytes, approval, signal());
    expect(f.storage.removeOriginal).toHaveBeenCalledTimes(2);
  });

  it("reconciles an unknown result only through the fixed operation and refuses committed-claim loss", async () => {
    const f = fixture();
    const target = f.specimen();
    const { bytes, approval } = f.fixed([target]);
    const entry: RetirementDependencies["entry"] = async (action, item, input) => {
      const reply = await f.entry(action, item, input);
      if (action === "claim") throw new Error("synthetic lost commit acknowledgement");
      return reply;
    };
    const observe = vi.fn(
      async (targets: readonly DrainTarget[]) =>
        new Map(
          targets.map((t) => [
            t.operation,
            {
              reference: "synthetic operation status",
              work: t.afterAttempt ? [{ state: "unsettled" as const }] : [],
            },
          ]),
        ),
    );
    const workflow = createRetirementWorkflow({
      ...f,
      entry,
      reviewDrain: createDrainReviewer({ ...f, observe }),
    });
    expect(await workflow.runBatch(bytes, approval, signal())).toMatchObject([
      { operation: target.operation, outcome: "unknown" },
    ]);
    expect(f.storage.removeOriginal).not.toHaveBeenCalled();
    expect(await workflow.runBatch(bytes, approval, signal())).toMatchObject([
      { operation: target.operation, outcome: "held", holdDetail: "unsettled_operation" },
    ]);
    expect(f.wait).toHaveBeenCalledWith(15_000, expect.any(AbortSignal));
    expect(f.storage.removeOriginal).not.toHaveBeenCalled();
    vi.mocked(f.storage.removeOriginal).mockImplementationOnce(async (manifest) => {
      f.existing.get(manifest.media)!.absent = true;
      throw new Error("synthetic lost Storage response");
    });
    observe.mockImplementation(
      async (targets) =>
        new Map(
          targets.map((t) => [
            t.operation,
            { reference: "synthetic previous attempt ended", work: [] },
          ]),
        ),
    );
    expect(await workflow.runBatch(bytes, approval, signal())).toMatchObject([
      { operation: target.operation, outcome: "unknown" },
    ]);
    expect(await workflow.runBatch(bytes, approval, signal())).toMatchObject([
      { operation: target.operation, outcome: "succeeded" },
    ]);
    expect(f.storage.removeOriginal).toHaveBeenCalledTimes(1);
    expect(
      f.entry.mock.calls
        .filter(([action]) => ["start", "claim", "recover", "finish"].includes(action))
        .map(([action, item]) => [action, item.operation]),
    ).toEqual(["start", "claim", "recover", "finish"].map((action) => [action, target.operation]));
  });

  it("rejects plan changes, duplicate targets, late windows and a conflicting exact key", async () => {
    const f = fixture();
    const target = f.specimen();
    const { bytes, approval } = f.fixed([target]);
    const duplicate = f.fixed([target, { ...target, operation: randomUUID() }]);
    const entry: RetirementDependencies["entry"] = async (action, item, input) => {
      const reply = await f.entry(action, item, input);
      if (action !== "claim") return reply;
      const view = reply as { manifest: { path: string } };
      return { ...view, manifest: { ...view.manifest, path: "wrong/exact/key" } };
    };
    const workflow = createRetirementWorkflow({ ...f, entry });
    await expect(workflow.runBatch(bytes, sha, signal())).rejects.toThrow("plan_changed");
    await expect(workflow.runBatch(duplicate.bytes, duplicate.approval, signal())).rejects.toThrow(
      "duplicate_target",
    );
    expect(f.entry).not.toHaveBeenCalled();

    const staged = f.stage(target, approval);
    staged.context.deleteUntil = f.stamp(f.now() + 400);
    expect(await workflow.runBatch(bytes, approval, signal())).toMatchObject([
      { outcome: "expired" },
    ]);
    expect(await workflow.process("execute", target, approval, signal())).toMatchObject({
      outcome: "unknown",
    });
    expect(f.storage.removeOriginal).not.toHaveBeenCalled();
  });

  it("reports the actual failed check and leaves its successors untested", async () => {
    const f = fixture();
    const target = f.specimen();
    const workflow = createRetirementWorkflow(f);
    f.external.mockResolvedValueOnce(null).mockResolvedValueOnce({ state: "mismatch" });
    expect(await workflow.plan(target, signal())).toMatchObject({
      holdDetail: "external_not_verified",
      checkStatus: { external: "not_checked", display: "not_checked", metadata: "not_checked" },
    });
    expect(await workflow.plan(target, signal())).toMatchObject({
      holdDetail: "external_mismatch",
      checkStatus: { external: "failed", display: "not_checked", metadata: "not_checked" },
    });
    expect(f.storage.displays).not.toHaveBeenCalled();
    vi.mocked(f.storage.displays).mockRejectedValueOnce(
      new Error("synthetic missing WebP response"),
    );
    expect(await workflow.plan(target, signal())).toMatchObject({
      holdDetail: "display_readback_failed",
      checkStatus: { external: "passed", display: "failed", metadata: "not_checked" },
    });
  });
});
