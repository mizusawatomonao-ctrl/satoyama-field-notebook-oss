"use client";

import { canonical } from "@/lib/custody/inventory";
import {
  localManifestMatchesResults,
  localManifestTargets,
  makeLocalCustodyManifest,
  pendingResult,
  readbackMatchesLocalManifest,
  readLocalCustodyManifest,
  verifyLocalCustodyManifest,
  type LocalCustodyManifest,
  type LocalCustodyResult,
} from "@/lib/original-vault/custody-manifest";
import type { createExportWriter } from "@/lib/original-vault/export-directory";
import {
  checkExternalBytes,
  describeReadback,
  discoverExternalFiles,
  externalFileScan,
  makeManifest,
  manifestFile,
  manifestTargets,
  readBack,
  readManifestJson,
  transferOriginal,
  type CustodyResult,
  type Readback,
} from "./browser";
import {
  discoveryTarget,
  targetDigest,
  targetExportName,
  targetKey,
  targetSize,
  type CustodyJob,
  type CustodyTarget,
} from "./workspace";

export type BackupResults = {
  server: Record<string, CustodyResult>;
  device: Record<string, LocalCustodyResult>;
};
export type BackupManifests = {
  server?: ReturnType<typeof makeManifest>;
  device?: LocalCustodyManifest;
};
export type CheckedManifests = { server: boolean; device: boolean };
export const emptyBackup = (): BackupResults => ({ server: {}, device: {} });
export const uncheckedManifests: CheckedManifests = { server: false, device: false };

export function readbackState(target: CustodyTarget, results: BackupResults) {
  return target.source === "server"
    ? results.server[target.row.id]?.readback?.state
    : results.device[target.row.id]?.readback;
}

export function makeBackupManifests(
  targets: CustodyTarget[],
  results: BackupResults,
  location: string,
): BackupManifests {
  const server = targets.flatMap((target) => (target.source === "server" ? [target.row] : []));
  const device = targets.flatMap((target) =>
    target.source === "device" ? [target.row.original!] : [],
  );
  return {
    server: server.length ? makeManifest(server, results.server) : undefined,
    device: device.length
      ? makeLocalCustodyManifest(crypto.randomUUID(), location, device, results.device)
      : undefined,
  };
}

export function backupManifestFiles(manifests: BackupManifests) {
  return [
    ...(manifests.server
      ? [
          {
            source: "server" as const,
            file: manifestFile(manifests.server, `satoyama-custody-${crypto.randomUUID()}.json`),
          },
        ]
      : []),
    ...(manifests.device
      ? [
          {
            source: "device" as const,
            file: manifestFile(
              manifests.device,
              `satoyama-vault-${manifests.device.operationId}.json`,
            ),
          },
        ]
      : []),
  ];
}

/** Read management files independently of any buffers used for writing.
 * A failed or duplicate file can never replace evidence from the other format. */
export async function checkBackupManifests(
  job: CustodyJob,
  targets: CustodyTarget[],
  files: File[],
  expected: BackupManifests,
  results: BackupResults,
  readbackLocation?: string,
) {
  const checked = { ...uncheckedManifests };
  const invalid = new Set<keyof CheckedManifests>();
  let localManifest: LocalCustodyManifest | undefined;
  const local = targets.flatMap((target) =>
    target.source === "device" ? [target.row.original!] : [],
  );
  const server = targets.flatMap((target) => (target.source === "server" ? [target.row] : []));
  let unknown = 0;
  for (const file of files) {
    let source: keyof CheckedManifests | undefined;
    try {
      const value = await readManifestJson(file);
      if (value && typeof value === "object" && "schema" in value) {
        if (value.schema === "satoyama-local-vault-external-custody") source = "device";
        if (value.schema === "satoyama-owner-original-custody") source = "server";
      }
      if (!source) throw new Error("unknown_manifest");
      if (checked[source] || invalid.has(source)) throw new Error("unexpected_manifest");
      if (source === "device") {
        const external = await readLocalCustodyManifest(file);
        if (expected.device) {
          verifyLocalCustodyManifest(external, expected.device);
          localManifestTargets(external, local);
          if (!localManifestMatchesResults(external, results.device)) {
            if (!readbackLocation) throw new Error("readback_changed");
            readbackMatchesLocalManifest(external, local, results.device, readbackLocation);
          }
        } else {
          if (!readbackLocation) throw new Error("unexpected_manifest");
          const ids = readbackMatchesLocalManifest(
            external,
            local,
            results.device,
            readbackLocation,
          );
          // This screen presents a single management confirmation for the
          // selected Vault set. A subset can't confirm the remaining rows.
          if (ids.length !== local.length) throw new Error("manifest_target_count");
        }
        localManifest = external;
      } else {
        if (!expected.server) throw new Error("unexpected_manifest");
        const ids = await manifestTargets(file, server);
        if (
          ids.length !== expected.server.files.length ||
          canonical(value) !== canonical(expected.server)
        )
          throw new Error("manifest_mismatch");
      }
      job.check();
      checked[source] = true;
    } catch {
      job.check();
      if (source) {
        invalid.add(source);
        checked[source] = false;
      } else {
        unknown++;
      }
    }
  }
  return {
    checked,
    rejected: unknown + invalid.size,
    localManifest: checked.device ? localManifest : undefined,
  };
}

export async function discoverBackupFiles(
  job: CustodyJob,
  targets: CustodyTarget[],
  files: File[],
  location: string,
  previous: BackupResults,
  progress: (done: number, total: number) => void,
  checkpoint = backupFileScan(),
) {
  const eligible: CustodyTarget[] = [];
  const held = new Set<string>();
  const results = { server: { ...previous.server }, device: { ...previous.device } };
  for (const target of targets) {
    try {
      if (target.source === "device") await job.confirmLocal(target.row.original!);
      eligible.push(target);
    } catch {
      job.check();
      held.add(targetKey(target));
      if (target.source === "device")
        results.device[target.row.id] = { ...pendingResult, source: "hold", readback: "recheck" };
    }
  }
  const server = new Map(
    eligible.flatMap((target) =>
      target.source === "server" ? [[targetKey(target), target.row] as const] : [],
    ),
  );
  const scope = JSON.stringify(eligible.map(targetKey));
  if (checkpoint.scope !== scope) {
    checkpoint.scope = scope;
    checkpoint.scan = externalFileScan();
    checkpoint.proofs.clear();
  }
  const { proofs, scan } = checkpoint;
  const candidates = await discoverExternalFiles(
    eligible.map(discoveryTarget),
    files,
    job.check,
    progress,
    async (key, file, digest, bytes) => {
      const row = server.get(key);
      if (row)
        proofs.set(key, await describeReadback(row, file, digest, location, job.check, bytes));
    },
    scan,
  );
  for (const target of eligible) {
    const key = targetKey(target);
    const candidate = candidates.get(key);
    if (!candidate || candidate.state === "recheck") continue;
    const id = target.row.id;
    try {
      if (target.source === "device") await job.requireCurrent(target);
      job.check();
      if (candidate.state === "ambiguous") held.add(key);
      const state = candidate.state === "ambiguous" ? "recheck" : candidate.state;
      if (target.source === "server") {
        results.server[id] = {
          ...results.server[id],
          readback: state === "match" ? proofs.get(key)! : { state },
        };
      } else {
        // Keep the L2 contract: even an external match is insufficient when
        // the currently held device original cannot be verified.
        if (state !== "recheck") await job.deviceBlob(target.row);
        results.device[id] = {
          ...pendingResult,
          ...results.device[id],
          source: state === "recheck" ? "hold" : "verified",
          readback: state,
          checkedAt: state === "recheck" ? null : new Date().toISOString(),
          externalFilename: candidate.state === "match" ? candidate.file.name : null,
        };
      }
    } catch {
      job.check();
      held.add(key);
      if (target.source === "server")
        results.server[id] = { ...results.server[id], readback: { state: "recheck" } };
      else results.device[id] = { ...pendingResult, source: "hold", readback: "recheck" };
    }
  }
  return { results, held };
}

export function backupFileScan() {
  return { scope: "", scan: externalFileScan(), proofs: new Map<string, Readback>() };
}

type Writer = Awaited<ReturnType<typeof createExportWriter>>;
export async function saveAndReadback(
  job: CustodyJob,
  writer: Writer,
  target: CustodyTarget,
  backup: boolean,
  onWriting: () => void,
) {
  const name = targetExportName(target);
  job.check();
  if (target.source === "server") {
    onWriting();
    await job.native((context) =>
      writer(
        name,
        (sink) => transferOriginal(context, target.row, sink),
        () => context.assertCurrent(),
      ),
    );
  } else {
    const blob = await job.deviceBlob(target.row);
    await job.requireCurrent(target);
    onWriting();
    await writer(name, blob, job.check);
  }
  const external = await writer.read(name, job.check);
  const serverReadback =
    backup && target.source === "server"
      ? await readBack(target.row, external, writer.directoryName, job.check)
      : undefined;
  const state =
    serverReadback?.state ??
    (await checkExternalBytes(external, targetSize(target), targetDigest(target)!, job.check));
  if (target.source === "device") await job.requireCurrent(target);
  job.check();
  return { state, serverReadback, externalName: external.name };
}
