import { randomUUID } from "node:crypto";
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
import type { createTestDeleteDb } from "../../src/lib/test-delete/server";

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

const dbView = z.object({
  reason: z.string().nullable().optional(),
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
  external(row: CustodyRow): Promise<ExternalProof | null>;
};

function result(target: Target, state: string, hold?: string | null) {
  return {
    id: target.id,
    operation: target.operation,
    state,
    hold: hold ?? null,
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
  async function read(action: Action, target: Target, input?: Input) {
    const view = dbView.parse(await deps.entry(action, target, input));
    if (view.row && !sameTarget(view.row, target)) return { reason: "plan_changed" };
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
    const checked = { external: false, display: false, metadata: false };
    if (view.reason || !view.row || !view.manifest)
      return { checked, reason: view.reason ?? "target_unavailable" };
    const { row, manifest } = view;
    const proof = await deps.external(row).catch(() => null);
    checked.external = proof?.digest === manifest.sha256 && proof.size === manifest.size;
    checked.metadata =
      manifest.type === "video"
        ? !!(row.width && row.height && row.durationMs != null)
        : ["stored", "extracted", "no_exif"].includes(proof?.metadataState ?? "");
    const displays = await deps.storage.displays(manifest, signal).catch(() => null);
    checked.display = !!displays;
    if (!checked.external || !proof) return { checked, reason: "external_readback" };
    if (!checked.display || !displays) return { checked, reason: "display_unverified" };
    if (!checked.metadata) return { checked, reason: "metadata_unverified" };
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
        checkedAt: new Date().toISOString(),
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
    if (view.reason || !view.manifest) return result(target, view.state ?? "hold", view.reason);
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
    return result(target, final.state ?? "retirement_uncertain", final.reason);
  }

  return {
    async plan(target: Target, signal: AbortSignal): Promise<Target> {
      try {
        const view = await read("plan", target);
        const checked = await checks(view, signal);
        return {
          ...target,
          checks: checked.checked,
          hold: checked.reason ?? null,
          label: view.row?.label,
          observedAt: view.row?.observedAt,
          displayKinds: view.row?.derivatives,
          fingerprint: checked.proof ? (view.fingerprint ?? null) : null,
        };
      } catch {
        return { ...target, hold: "authorization_or_storage_unknown" };
      }
    },
    async process(
      mode: "stage" | "execute" | "recover" | "reconcile",
      target: Target,
      approval: string,
      signal: AbortSignal,
    ) {
      if (!target.fingerprint || target.hold) return result(target, "hold", target.hold);
      let attempting = false;
      let claim: string | undefined;
      try {
        if (mode === "reconcile") return await reconcile(target, signal);
        const view = await read(mode === "stage" ? "plan" : "read", target);
        if (view.reason || !view.manifest || view.fingerprint !== target.fingerprint)
          return result(target, view.state ?? "hold", view.reason ?? "plan_changed");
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
        if (!checked.proof) return result(target, view.state ?? "hold", checked.reason);
        const input = { approval, fingerprint: target.fingerprint, proof: checked.proof };
        if (mode === "stage") {
          attempting = true;
          const started = await read("start", target, input);
          return result(target, started.state ?? "hold", started.reason);
        }
        attempting = true;
        claim = randomUUID();
        const claimed = await read(mode === "recover" ? "recover" : "claim", target, {
          ...input,
          claim,
          priorAttempt: view.priorAttempt,
        });
        if (claimed.reason || !claimed.claimed)
          return result(target, claimed.state ?? "hold", claimed.reason ?? "delete_not_claimed");
        const validUntil = Date.parse(claimed.validUntil ?? "");
        const timeLeft = validUntil - Date.now();
        // A DB result is only delivered after acknowledged COMMIT. An expired
        // release is never reusable, even if the fixed operation is readable.
        if (
          !claimed.manifest ||
          claimed.fingerprint !== target.fingerprint ||
          !Number.isFinite(timeLeft) ||
          timeLeft < 1_000
        )
          throw new Error("claim_expired");
        await deps.storage.removeOriginal(
          claimed.manifest,
          claim,
          AbortSignal.any([signal, AbortSignal.timeout(timeLeft)]),
        );
        return await reconcile(target, signal);
      } catch {
        if (claim) await read("uncertain", target, { claim }).catch(() => {});
        return result(
          target,
          attempting || mode !== "stage" ? "retirement_uncertain" : "hold",
          "outcome_unknown",
        );
      }
    },
  };
}
