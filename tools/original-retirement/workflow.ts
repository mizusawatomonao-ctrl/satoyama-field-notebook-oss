import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { retirementState } from "../../src/lib/media/original-availability";
import {
  custodyMetadata,
  custodyRow,
  sha256,
  type CustodyRow,
} from "../../src/lib/media/original-custody/contract";
import {
  retirementManifest,
  type createRetirementStorage,
} from "../../src/lib/media/original-custody/retirement-storage";
import { TestDeleteRejected, type createTestDeleteDb } from "../../src/lib/test-delete/server";

const check = z.enum(["not_checked", "passed", "failed", "unknown"]);
const checkStatus = z.strictObject({ external: check, display: check, metadata: check });
type CheckStatus = z.infer<typeof checkStatus>;

const target = z.strictObject({
  id: z.uuid(),
  survey: z.uuid(),
  observation: z.uuid(),
  lineage: z.enum(["native", "legacy", "preview_only", "unresolved"]),
  size: z.number().int().nonnegative().nullable(),
  mime: z.string().nullable(),
  sha256: sha256.nullable(),
  operation: z.uuid(),
  fingerprint: sha256.nullable(),
  label: z.string().nullable().optional(),
  observedAt: z.string().optional(),
  displayKinds: z.array(z.enum(["thumbnail", "preview", "poster"])).optional(),
  checks: z.strictObject({
    external: z.boolean(),
    display: z.boolean(),
    metadata: z.boolean(),
  }),
  hold: z.string().nullable(),
  holdDetail: z.string().nullable().optional(),
  checkStatus: checkStatus.optional(),
});
export const retirementPlan = z.strictObject({
  schema: z.literal("satoyama-original-retirement-plan"),
  version: z.literal(1),
  project: z.string(),
  targets: z.array(target).min(1).max(10000),
});
export type Target = z.infer<typeof target>;
type Action = Parameters<ReturnType<typeof createTestDeleteDb>["retireOriginal"]>[1];
type Input = Parameters<ReturnType<typeof createTestDeleteDb>["retireOriginal"]>[5];

const timestamp = z.iso.datetime({ offset: true });
const storageIdentity = z.object({
  id: z.uuid(),
  version: z.string().min(1),
  size: z.string(),
  mime: z.string(),
});
const operation = z.object({
  id: z.uuid(),
  storageIdentity,
  startedAt: timestamp,
  catalogueMatches: z.boolean(),
  deliveryUntil: timestamp.nullable(),
  priorClaimUntil: timestamp.nullable(),
  deleteUntil: timestamp.nullable(),
  drain: z
    .object({
      storageIdentity: z.record(z.string(), z.unknown()),
      afterAttempt: z.number().int().nonnegative(),
      verifiedAt: timestamp,
      validUntil: timestamp,
      evidenceReference: z.string(),
    })
    .nullable(),
});
const dbView = z.object({
  reason: z.string().nullable().optional(),
  detail: z.string().nullable().optional(),
  operation: operation.optional(),
  row: custodyRow.nullable().optional(),
  state: z
    .union([retirementState, z.literal("original_available")])
    .nullable()
    .optional(),
  manifest: retirementManifest.optional(),
  fingerprint: sha256.optional(),
  cataloguePresent: z.boolean().optional(),
  deleteStarted: z.boolean().optional(),
  priorAttempt: z.number().int().positive().nullish(),
  displayHashes: z.record(z.string(), sha256).nullish(),
  claimed: z.boolean().optional(),
  validUntil: z.string().optional(),
});

export type ExternalProof = {
  digest: string;
  size: number;
  metadata?: z.infer<typeof custodyMetadata>;
  metadataState: string;
};
export type RetirementDependencies = {
  entry(action: Action, target: Target, input?: Input): Promise<unknown>;
  storage: ReturnType<typeof createRetirementStorage>;
  external(row: CustodyRow): Promise<ExternalProof | { state: "mismatch" } | null>;
  reviewDrain?(
    targets: readonly DrainTarget[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, DrainAssessment>>;
  now?: () => number;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

export type DrainTarget = {
  operation: string;
  media: string;
  approval: string;
  bucket: "media" | "v2-media";
  path: string;
  storageIdentity: z.infer<typeof storageIdentity>;
  stagedAt: string;
  afterAttempt: number;
  deliveryUntil: string | null;
  priorClaimUntil: string | null;
  deleteUntil: string;
  receipt: z.infer<typeof operation>["drain"];
};

// ready means the reviewer checked the known capabilities, transfers, writers,
// derivatives and prior DELETE for this target, then committed its existing
// management receipt. A time bound only schedules a fresh review.
export type DrainAssessment =
  | {
      state: "ready";
      receipt: { verifiedAt: string; validUntil: string; evidenceReference: string };
    }
  | {
      state: "hold";
      reason: "unsettled_operation" | "contradictory_evidence" | "availability_unknown";
    }
  | { state: "wait"; until: number };

type ReviewedDrain = Extract<DrainAssessment, { state: "ready" }>["receipt"] & {
  afterAttempt: number;
};

const claimMarginMs = 1_000;
const notChecked = (): CheckStatus => ({
  external: "not_checked",
  display: "not_checked",
  metadata: "not_checked",
});

function holdDetail(hold?: string | null) {
  switch (hold) {
    case "display_missing":
      return "independent_display_missing";
    case "display_unverified":
      return "display_readback_failed";
    case "metadata_missing":
    case "metadata_unverified":
      return "original_metadata_missing";
    case "provenance":
      return "canonical_provenance_unverified";
    case "upload_operation":
    case "prior_claim_active":
    case "prior_delete_unverified":
      return "unsettled_operation";
    case "existing_operation":
      return "existing_retirement_operation";
    case "authorization_or_target_unavailable":
    case "authorization_or_storage_unknown":
    case "storage_identity_unverified":
    case "target_unavailable":
      return "availability_unknown";
    default:
      return hold ?? null;
  }
}

function result(target: Target, state: string, hold?: string | null, detail?: string | null) {
  const reason = detail ?? holdDetail(hold);
  const outcome =
    hold === "outcome_unknown" || hold === "absence_unverified" || hold === "original_reappeared"
      ? "unknown"
      : reason === "drain_expired" ||
          hold === "admission_closed" ||
          hold === "delete_window_closed" ||
          hold === "claim_window_too_short"
        ? "expired"
        : hold === "no_operation"
          ? "not_started"
          : hold
            ? "held"
            : state === "server_original_retired"
              ? "succeeded"
              : state === "retirement_pending"
                ? "started"
                : state === "retirement_uncertain"
                  ? "unknown"
                  : "not_started";

  return {
    id: target.id,
    operation: target.operation,
    state,
    hold: hold ?? null,
    holdDetail: reason,
    outcome,
    retiredLogicalBytes: state === "server_original_retired" && !hold ? (target.size ?? 0) : 0,
  };
}

function sameTarget(row: CustodyRow, target: Target) {
  return (
    row.id === target.id &&
    row.observation === target.observation &&
    row.survey === target.survey &&
    row.lineage === target.lineage &&
    row.sha256 === target.sha256 &&
    row.size === target.size &&
    row.mime === target.mime
  );
}

export function createRetirementWorkflow(deps: RetirementDependencies) {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));

  async function read(action: Action, target: Target, input?: Input) {
    const view = dbView.parse(await deps.entry(action, target, input));
    if (view.operation && view.operation.id !== target.operation)
      throw new Error("operation_mismatch");
    if (!view.reason && view.row && !sameTarget(view.row, target))
      return { reason: "plan_changed" };
    if (
      view.manifest &&
      (view.manifest.media !== target.id ||
        view.manifest.observation !== target.observation ||
        view.manifest.survey !== target.survey ||
        view.manifest.lineage !== target.lineage ||
        view.manifest.sha256 !== target.sha256 ||
        view.manifest.size !== target.size ||
        view.manifest.mime !== target.mime)
    )
      throw new Error("target_mismatch");
    return view;
  }

  async function checks(
    view: Awaited<ReturnType<typeof read>>,
    signal: AbortSignal,
    originalMatched = false,
  ) {
    const checked = notChecked();
    if (view.reason || !view.row || !view.manifest) {
      if (view.reason === "display_missing" || view.reason === "display_unverified")
        checked.display = "failed";
      if (view.reason === "metadata_missing") checked.metadata = "failed";
      return { checked, reason: view.reason ?? "target_unavailable", detail: view.detail };
    }
    const { row, manifest } = view;
    let proof;
    try {
      proof = await deps.external(row);
    } catch {
      checked.external = "unknown";
      return { checked, reason: "external_readback", detail: "external_not_verified" };
    }
    if (!proof) return { checked, reason: "external_readback", detail: "external_not_verified" };
    if ("state" in proof || proof.digest !== manifest.sha256 || proof.size !== manifest.size) {
      checked.external = "failed";
      return { checked, reason: "external_readback", detail: "external_mismatch" };
    }
    checked.external = "passed";

    const displays = await deps.storage.displays(manifest, signal).catch(() => null);
    checked.display = displays ? "passed" : "failed";
    if (!displays) return { checked, reason: "display_unverified" };
    const metadata = proof.metadata;
    const metadataPresent =
      manifest.type === "video"
        ? !!(row.width && row.height && row.durationMs != null)
        : ["stored", "extracted", "no_exif"].includes(proof.metadataState) &&
          metadata?.extractor === "client/exifreader" &&
          /^\d+\.\d+\.\d+/.test(metadata.version) &&
          typeof metadata.width === "number" &&
          typeof metadata.height === "number";
    checked.metadata = metadataPresent ? "passed" : "failed";
    if (!metadataPresent) return { checked, reason: "metadata_unverified" };
    if (
      !view.cataloguePresent ||
      (!originalMatched && (await deps.storage.original(manifest, signal)) !== "match")
    )
      return { checked, reason: "storage_identity_unverified" };
    return {
      checked,
      proof: {
        sha256: proof.digest,
        size: proof.size,
        checkedAt: new Date(now()).toISOString(),
        displays,
        metadataState: manifest.type === "video" ? "asset_recorded" : proof.metadataState,
        ...(proof.metadata ? { metadata: proof.metadata } : {}),
      },
    };
  }

  async function reconcile(
    target: Target,
    signal: AbortSignal,
    view?: Awaited<ReturnType<typeof read>>,
    observed?: Awaited<ReturnType<RetirementDependencies["storage"]["original"]>>,
  ) {
    view ??= await read("read", target);
    if (view.reason || !view.manifest)
      return result(target, view.state ?? "hold", view.reason ?? "target_unavailable", view.detail);
    const present = observed ?? (await deps.storage.original(view.manifest, signal));
    if (present !== "absent" && view.state === "server_original_retired") {
      const marked = await read("reappeared", target);
      return result(target, marked.state ?? "retirement_uncertain", "original_reappeared");
    }
    if (present !== "absent" || view.cataloguePresent || !view.deleteStarted)
      return result(
        target,
        view.state ?? "hold",
        view.deleteStarted ? "absence_unverified" : "no_delete_started",
      );
    const displays = await deps.storage.displays(view.manifest, signal);
    if (
      !view.displayHashes ||
      Object.entries(displays).some(([kind, digest]) => view.displayHashes?.[kind] !== digest)
    )
      throw new Error("display_changed");
    if (view.state === "server_original_retired") return result(target, view.state);
    const final = await read("finish", target, { absence: "authorized_storage_get", displays });
    return result(target, final.state ?? "retirement_uncertain", final.reason, final.detail);
  }

  const workflow = {
    async plan(target: Target, signal: AbortSignal): Promise<Target> {
      try {
        const view = await read("plan", target);
        const checked = await checks(view, signal);
        return {
          ...target,
          checks: {
            external: checked.checked.external === "passed",
            display: checked.checked.display === "passed",
            metadata: checked.checked.metadata === "passed",
          },
          checkStatus: checked.checked,
          hold: checked.reason ?? null,
          holdDetail: checked.detail ?? holdDetail(checked.reason),
          label: view.row?.label,
          observedAt: view.row?.observedAt,
          displayKinds: view.row?.derivatives,
          fingerprint: checked.proof ? (view.fingerprint ?? null) : null,
        };
      } catch (error) {
        const hold =
          error instanceof TestDeleteRejected
            ? "authorization_not_current"
            : "authorization_or_storage_unknown";
        return {
          ...target,
          checks: { external: false, display: false, metadata: false },
          checkStatus: notChecked(),
          fingerprint: null,
          hold,
          holdDetail: holdDetail(hold),
        };
      }
    },
    async process(
      mode: "stage" | "execute" | "recover" | "reconcile",
      target: Target,
      approval: string,
      signal: AbortSignal,
      drain?: ReviewedDrain,
    ) {
      if (!target.fingerprint || target.hold)
        return result(target, "hold", target.hold ?? "plan_changed", target.holdDetail);
      let attempting = false;
      let claim: string | undefined;
      try {
        signal.throwIfAborted();
        const view = await read(mode === "stage" ? "plan" : "read", target, { approval });
        if (view.reason || !view.manifest || view.fingerprint !== target.fingerprint)
          return result(target, view.state ?? "hold", view.reason ?? "plan_changed", view.detail);
        if (mode === "reconcile") return await reconcile(target, signal, view);
        if (mode === "execute" && view.deleteStarted) return await reconcile(target, signal, view);
        let originalMatched = false;
        if (mode === "recover") {
          if (!view.priorAttempt) return result(target, view.state ?? "hold", "no_delete_started");
          const present = await deps.storage.original(view.manifest, signal);
          if (present === "absent" || view.state === "server_original_retired")
            return await reconcile(target, signal, view, present);
          if (present !== "match")
            return result(target, view.state ?? "hold", "storage_identity_unverified");
          originalMatched = true;
        }

        const checked = await checks(view, signal, originalMatched);
        if (!checked.proof)
          return result(target, view.state ?? "hold", checked.reason, checked.detail);
        signal.throwIfAborted();
        const input = { approval, fingerprint: target.fingerprint, proof: checked.proof };
        if (mode === "stage") {
          attempting = true;
          const started = await read("start", target, input);
          return result(target, started.state ?? "hold", started.reason, started.detail);
        }
        attempting = true;
        claim = randomUUID();
        const claimed = await read(mode === "recover" ? "recover" : "claim", target, {
          ...input,
          claim,
          priorAttempt: view.priorAttempt,
          ...(drain ? { drain } : {}),
        });
        if (claimed.reason || !claimed.claimed)
          return result(
            target,
            claimed.state ?? "hold",
            claimed.reason ?? "delete_not_claimed",
            claimed.detail,
          );
        const validUntil = Date.parse(claimed.validUntil ?? "");
        const timeLeft = validUntil - now();
        // A DB result is only delivered after acknowledged COMMIT. An expired
        // release is never reusable, even if the fixed operation is readable.
        if (
          !claimed.manifest ||
          claimed.manifest.bucket !== view.manifest.bucket ||
          claimed.manifest.path !== view.manifest.path ||
          (view.operation &&
            (!claimed.operation ||
              Object.entries(view.operation.storageIdentity).some(
                ([key, value]) =>
                  claimed.operation?.storageIdentity[key as keyof typeof storageIdentity.shape] !==
                  value,
              ))) ||
          claimed.fingerprint !== target.fingerprint ||
          !Number.isFinite(timeLeft) ||
          timeLeft < claimMarginMs ||
          timeLeft > 15_000
        )
          throw new Error("claim_expired");
        await deps.storage.removeOriginal(
          claimed.manifest,
          claim,
          AbortSignal.any([signal, AbortSignal.timeout(timeLeft)]),
        );
        return await reconcile(target, signal);
      } catch (error) {
        if (error instanceof TestDeleteRejected)
          return result(target, "hold", "authorization_not_current");
        if (claim) await read("uncertain", target, { claim }).catch(() => {});
        return result(
          target,
          attempting || mode !== "stage" ? "retirement_uncertain" : "hold",
          "outcome_unknown",
        );
      }
    },
  };

  type BatchResult = ReturnType<typeof result> & { drainTarget?: DrainTarget };

  async function inspect(target: Target, approval: string, signal: AbortSignal) {
    let view = await read("read", target, { approval });
    if (view.reason === "no_operation") {
      if (!deps.reviewDrain)
        return { result: result(target, "hold", "no_operation", "availability_unknown") };
      const staged = await workflow.process("stage", target, approval, signal);
      if (staged.outcome !== "started") return { result: staged };
      view = await read("read", target, { approval });
    }
    const { operation: op, manifest } = view;
    if (view.reason || !op || !manifest || view.fingerprint !== target.fingerprint)
      return {
        result: result(target, view.state ?? "hold", view.reason ?? "plan_changed", view.detail),
      };

    const original = await deps.storage.original(manifest, signal);
    if (view.state === "server_original_retired" || (view.deleteStarted && original === "absent"))
      return { result: await reconcile(target, signal, view, original) };
    if (!op.catalogueMatches || original !== "match")
      return { result: result(target, view.state ?? "hold", "storage_identity_unverified") };
    if (!op.deleteUntil || Date.parse(op.deleteUntil) - now() <= claimMarginMs)
      return { result: result(target, view.state ?? "hold", "delete_window_closed") };

    const drainTarget: DrainTarget = {
      operation: op.id,
      media: target.id,
      approval,
      bucket: manifest.bucket,
      path: manifest.path,
      storageIdentity: op.storageIdentity,
      stagedAt: op.startedAt,
      afterAttempt: view.priorAttempt ?? 0,
      priorClaimUntil: op.priorClaimUntil,
      deliveryUntil: op.deliveryUntil,
      deleteUntil: op.deleteUntil,
      receipt: op.drain,
    };
    return { drainTarget, state: view.state ?? "hold" };
  }

  return {
    ...workflow,

    // This is an operator-side API. The caller provides the approved file bytes,
    // existing DB/Storage adapters and a target-scoped management evidence reviewer.
    async runBatch(planBytes: Uint8Array, approval: string, signal: AbortSignal) {
      if (createHash("sha256").update(planBytes).digest("hex") !== approval)
        throw new Error("plan_changed");
      const { targets } = retirementPlan.parse(JSON.parse(new TextDecoder().decode(planBytes)));
      if (
        new Set(targets.map((item) => item.id)).size !== targets.length ||
        new Set(targets.map((item) => item.operation)).size !== targets.length
      )
        throw new Error("duplicate_target");

      const results = new Map<string, BatchResult>();
      const observations = new Map<string, { drainTarget: DrainTarget; state: string }>();
      const pending = new Map(targets.map((target) => [target, 0]));

      while (pending.size && !signal.aborted) {
        const ready: { target: Target; context: DrainTarget; state: string }[] = [];
        function defer(target: Target, state: string, context: DrainTarget, until: number) {
          if (until >= Date.parse(context.deleteUntil) - claimMarginMs) {
            results.set(target.id, {
              ...result(target, state, "delete_window_closed"),
              drainTarget: context,
            });
            pending.delete(target);
          } else {
            pending.set(target, until);
          }
        }

        for (const [target, due] of pending) {
          if (signal.aborted) break;
          if (due > now()) continue;
          if (!target.fingerprint || target.hold) {
            results.set(
              target.id,
              result(target, "hold", target.hold ?? "plan_changed", target.holdDetail),
            );
            pending.delete(target);
            continue;
          }
          try {
            const inspected = await inspect(target, approval, signal);
            if (inspected.result) {
              results.set(target.id, inspected.result);
              pending.delete(target);
              continue;
            }
            const { drainTarget: context, state } = inspected;
            observations.set(target.id, inspected);
            const until = Math.max(
              Date.parse(context.deliveryUntil ?? "") || 0,
              Date.parse(context.priorClaimUntil ?? "") || 0,
            );
            if (until > now()) defer(target, state, context, until);
            else ready.push({ target, context, state });
          } catch (error) {
            results.set(
              target.id,
              error instanceof TestDeleteRejected
                ? result(target, "hold", "authorization_not_current")
                : result(target, "retirement_uncertain", "outcome_unknown"),
            );
            pending.delete(target);
          }
        }

        const reviews = ready.length
          ? await Promise.resolve()
              .then(() =>
                deps.reviewDrain?.(
                  ready.map(({ context }) => context),
                  signal,
                ),
              )
              .catch(() => undefined)
          : undefined;
        for (const { target, context, state } of ready) {
          if (signal.aborted) break;
          const review = reviews?.get(context.operation);
          if (review?.state === "wait" && Number.isFinite(review.until) && review.until > now()) {
            defer(target, state, context, review.until);
            continue;
          }
          let receipt = context.receipt;
          let decision: ReturnType<typeof result>;
          if (review?.state === "ready") {
            try {
              const current = await read("read", target, { approval });
              receipt = current.operation?.drain ?? null;
              const verifiedAt = Date.parse(review.receipt.verifiedAt);
              const validUntil = Date.parse(review.receipt.validUntil);
              if (
                !receipt ||
                receipt.afterAttempt !== context.afterAttempt ||
                receipt.evidenceReference !== review.receipt.evidenceReference ||
                Date.parse(receipt.verifiedAt) !== verifiedAt ||
                Date.parse(receipt.validUntil) !== validUntil
              ) {
                decision = result(
                  target,
                  state,
                  "drain_unverified",
                  current.detail ?? "drain_review_changed",
                );
              } else if (validUntil - now() <= claimMarginMs) {
                decision = result(target, state, "drain_unverified", "drain_expired");
              } else {
                decision = await workflow.process(
                  context.afterAttempt ? "recover" : "execute",
                  target,
                  approval,
                  signal,
                  { ...review.receipt, afterAttempt: context.afterAttempt },
                );
              }
            } catch (error) {
              decision =
                error instanceof TestDeleteRejected
                  ? result(target, "hold", "authorization_not_current")
                  : result(target, state, "drain_unverified", "availability_unknown");
            }
          } else {
            decision = result(
              target,
              state,
              "drain_unverified",
              review?.state === "hold" ? review.reason : "availability_unknown",
            );
          }
          results.set(target.id, { ...decision, drainTarget: { ...context, receipt } });
          pending.delete(target);
        }

        if (pending.size && !signal.aborted) {
          let earliest = Infinity;
          for (const due of pending.values()) earliest = Math.min(earliest, due);
          try {
            await wait(Math.min(2_147_483_647, Math.max(0, earliest - now())), signal);
          } catch {
            break;
          }
        }
      }
      return targets.map((target) => {
        const known = results.get(target.id);
        if (known) return known;
        const last = observations.get(target.id);
        return {
          ...result(target, last?.state ?? "hold", "batch_interrupted"),
          ...(last ? { drainTarget: last.drainTarget } : {}),
        };
      });
    },
  };
}
