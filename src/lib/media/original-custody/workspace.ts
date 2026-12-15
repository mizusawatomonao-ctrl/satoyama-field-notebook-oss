"use client";

import { canonical } from "@/lib/custody/inventory";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { confirmLocalCustody } from "@/lib/original-vault/custody-authorization";
import {
  openCustodyBlob,
  readLocalCustodyInventory,
  type LocalCustodyRow,
} from "@/lib/original-vault/custody-inventory";
import type { LocalCustodyOriginal } from "@/lib/original-vault/custody-manifest";
import {
  available,
  capturePhotoBytes,
  checkedLocalExport,
  CustodyRetryableError,
  exportName,
  individualLimit,
  readInventory,
  sameOriginal,
  transferOriginal,
} from "./browser";
import type { CustodyRow } from "./contract";

export type CustodySurvey = {
  id: string;
  name?: string | null;
  started_at: string;
  ended_at?: string | null;
  time_zone: string;
};

export type CustodyTarget =
  { source: "server"; row: CustodyRow } | { source: "device"; row: LocalCustodyRow };

export const targetKey = ({ source, row }: CustodyTarget) => source + ":" + row.id;
export const targetSize = ({ row }: CustodyTarget) => row.size ?? 0;
export const targetName = ({ row }: CustodyTarget) => row.name;
export const targetSurveys = (target: CustodyTarget) =>
  target.source === "server" ? [target.row.survey] : target.row.surveys;
export const targetAssociation = (target: CustodyTarget) =>
  target.source === "server"
    ? { survey: target.row.survey, observation: target.row.observation, media: target.row.id }
    : target.row.original?.associations[0];
export const targetAvailable = (target: CustodyTarget) =>
  target.source === "server" ? available(target.row) : !!target.row.original;
export const targetExportName = (target: CustodyTarget) =>
  target.source === "server" ? exportName(target.row) : target.row.original!.exportName;
export const targetDigest = (target: CustodyTarget) =>
  target.source === "server" ? target.row.sha256 : (target.row.original?.digest.value ?? null);
export const targetHistoryKey = (target: CustodyTarget) =>
  target.source === "server"
    ? [target.row.id, target.row.survey, target.row.observation].join(":")
    : target.row.id;

export function sameTarget(before: CustodyTarget, after: CustodyTarget) {
  if (targetKey(before) !== targetKey(after)) return false;
  if (before.source === "server" && after.source === "server")
    return (
      sameOriginal(before.row, after.row) && before.row.availability === after.row.availability
    );
  if (before.source !== "device" || after.source !== "device") return false;
  return (
    before.row.availability === after.row.availability &&
    before.row.state === after.row.state &&
    canonical(before.row.original) === canonical(after.row.original)
  );
}

export function discoveryTarget(target: CustodyTarget) {
  const association = targetAssociation(target);
  // A preview receipt does not identify a server original. Only a receipt
  // for original bytes can correspond to a separately authorized server row.
  const canonicalMedia =
    association &&
    (target.source === "server"
      ? target.row.lineage === "native"
      : target.row.original?.associations.every(({ receipt }) => receipt.kind === "original"))
      ? [association.survey, association.observation, association.media].join(":")
      : undefined;
  return {
    id: targetKey(target),
    name: targetName(target),
    exportName: targetExportName(target),
    size: targetSize(target),
    sha256: targetDigest(target),
    capturePhotoBytes: target.source === "server" && capturePhotoBytes(target.row),
    correspondence: canonicalMedia,
  };
}

export type CanonicalObservation = {
  id: string;
  survey_id: string;
  client_sync_id: string | null;
  current_vernacular_name: string | null;
  current_scientific_name: string | null;
  observed_at: string | null;
  observed_at_source: string | null;
};

export type CustodyInventory = {
  targets: CustodyTarget[];
  observations: Map<string, CanonicalObservation>;
  failedSurveys: string[];
  deviceUnavailable: boolean;
  observationsUnavailable: boolean;
};

type InventoryScope = {
  serverSurveys: string[];
  device: boolean;
};

export class CustodyExportError extends Error {
  constructor(readonly stage: "authorization" | "source" | "bytes" | "file" | "size") {
    super(stage);
  }
}

/** Local Vault locks and the shared dispatch lock are acquired separately.
 * In particular, never await a Vault read inside a dispatch-lock callback. */
export function custodyJob(token: ContextToken, signal: AbortSignal, account: string) {
  const owner = token.namespace;
  const check = () => {
    signal.throwIfAborted();
    if (!installationRuntime.isCurrent(token)) throw new CustodyExportError("authorization");
  };
  const native = <T>(work: Parameters<typeof withNativeMediaContext<T>>[2]) =>
    withNativeMediaContext(owner, signal, async (context) => {
      check();
      await context.bearerHeaders(account);
      return work(context);
    });

  async function checkAccount() {
    await native((context) => context.headers(account));
    check();
  }

  function confirmLocal(original: LocalCustodyOriginal) {
    return native((context) => confirmLocalCustody(context, account, original));
  }

  async function inventory(options: InventoryScope, metadata: boolean) {
    await checkAccount();
    const failedSurveys: string[] = [];
    const targets: CustodyTarget[] = [];
    if (options.serverSurveys.length)
      await native(async (context) => {
        for (const survey of options.serverSurveys) {
          try {
            const rows = await readInventory(context, account, survey);
            targets.push(...rows.map((row): CustodyTarget => ({ source: "server", row })));
          } catch {
            check();
            failedSurveys.push(survey);
          }
        }
      });
    let deviceUnavailable = false;
    if (options.device) {
      try {
        const rows = await readLocalCustodyInventory(owner, token, signal);
        targets.push(...rows.map((row): CustodyTarget => ({ source: "device", row })));
      } catch {
        check();
        deviceUnavailable = true;
      }
    }
    const observations = new Map<string, CanonicalObservation>();
    let observationsUnavailable = false;
    if (metadata) {
      const ids = [
        ...new Set(targets.flatMap((target) => targetAssociation(target)?.observation ?? [])),
      ];
      try {
        if (ids.length)
          await native(async (context) => {
            await context.headers();
            for (let offset = 0; offset < ids.length; offset += 40) {
              const requested = ids.slice(offset, offset + 40);
              const { data, error } = await context.client
                .from("observations")
                .select(
                  "id, survey_id, client_sync_id, creator_participant_id, current_vernacular_name, current_scientific_name, observed_at, observed_at_source, surveys!inner(authz_version)",
                )
                .in("id", requested)
                .eq("creator_participant_id", owner.participant_id)
                .eq("surveys.authz_version", 2)
                .is("archived_at", null)
                .abortSignal(AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]));
              context.assertCurrent();
              if (
                error ||
                data.some(
                  ({ id, creator_participant_id }) =>
                    creator_participant_id !== owner.participant_id || !requested.includes(id),
                )
              )
                throw new Error("observations_unavailable");
              for (const row of data) observations.set(row.id, row);
            }
          });
      } catch {
        check();
        observationsUnavailable = true;
      }
    }
    check();
    return { targets, observations, failedSurveys, deviceUnavailable, observationsUnavailable };
  }

  async function currentTargets(selected: CustodyTarget[]) {
    const current = await inventory(
      {
        device: selected.some((target) => target.source === "device"),
        serverSurveys: [
          ...new Set(
            selected.flatMap((target) => (target.source === "server" ? [target.row.survey] : [])),
          ),
        ],
      },
      false,
    );
    if (current.failedSurveys.length) throw new CustodyRetryableError();
    if (current.deviceUnavailable) throw new CustodyExportError("authorization");
    const byId = new Map(current.targets.map((target) => [targetKey(target), target]));
    return selected.flatMap((target) => {
      const fresh = byId.get(targetKey(target));
      return fresh && sameTarget(target, fresh) ? [fresh] : [];
    });
  }

  async function requireCurrent(target: CustodyTarget) {
    if (!(await currentTargets([target])).length) throw new CustodyExportError("authorization");
    if (target.source === "device") await confirmLocal(target.row.original!);
    check();
  }

  async function deviceBlob(row: LocalCustodyRow) {
    const original = row.original!;
    try {
      await confirmLocal(original);
    } catch {
      check();
      throw new CustodyExportError("authorization");
    }
    let blob: Blob;
    try {
      blob = await openCustodyBlob(owner, token, row.id, original);
    } catch {
      check();
      throw new CustodyExportError("source");
    }
    try {
      return await checkedLocalExport(blob, original.size, original.digest.value, check);
    } catch {
      check();
      throw new CustodyExportError("bytes");
    }
  }

  async function file(target: CustodyTarget) {
    if (!targetAvailable(target)) throw new CustodyExportError("authorization");
    if (target.source === "server" && targetSize(target) > individualLimit)
      throw new CustodyExportError("size");
    let parts: BlobPart[];
    if (target.source === "server") {
      parts = [];
      await native((context) =>
        transferOriginal(context, target.row, async (part) => {
          parts.push(part);
        }),
      );
    } else {
      parts = [await deviceBlob(target.row)];
    }
    await requireCurrent(target);
    try {
      const mime = target.source === "server" ? target.row.mime! : target.row.original!.mime;
      const instance = new File(parts, targetExportName(target), { type: mime });
      if (instance.size !== targetSize(target) || instance.type !== mime) throw new Error();
      return instance;
    } catch {
      throw new CustodyExportError("file");
    }
  }

  return {
    check,
    native,
    inventory,
    currentTargets,
    requireCurrent,
    confirmLocal,
    deviceBlob,
    file,
  };
}

export type CustodyJob = ReturnType<typeof custodyJob>;
