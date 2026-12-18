"use client";

import Dexie from "dexie";
import { canonical } from "@/lib/custody/inventory";
import { assertCustodyWritable } from "@/lib/custody/protection";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { withCapturedSync } from "@/lib/local-drafts/split-sync-store";
import { validateDiscardTerminals } from "@/lib/local-drafts/discard-terminal";
import { type NativeMediaContext, withNativeMediaContext } from "@/lib/media/native-v2/browser";
import {
  hashBytes,
  metadataReview,
  readInventory,
  verifyDerivative,
} from "@/lib/media/original-custody/browser";
import { sha256Hex } from "@/lib/media/metadata/checksum";
import { namespacedRecordId, type ActiveNamespace, type FieldQueueDb } from "@/lib/queue/db";
import { confirmLocalCustody } from "./custody-authorization";
import { openCustodyBlob, readLocalCustodyInventory } from "./custody-inventory";
import {
  localManifestTargets,
  readLocalCustodyManifest,
  type LocalCustodyOriginal,
} from "./custody-manifest";
import {
  permitOriginalCleanup,
  readCleanup,
  referencesCleanup,
  type OriginalCleanup,
} from "./cleanup-terminal";
import { parseLocalOriginalId } from "./vault";

function hold(): never {
  throw new Error("local_original_cleanup_unavailable");
}

export async function confirmCleanupTarget(
  context: NativeMediaContext,
  account: string,
  original: LocalCustodyOriginal,
) {
  const response = await fetch("/api/media/local-original-cleanup", {
    headers: await context.headers(account),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]),
  });
  context.assertCurrent();
  if (response.status !== 204) hold();
  const [relation] = original.associations;
  // Preview-only inventory does not return the same provenance/protection and
  // independent metadata evidence. Keep it until the safe reader supplies it.
  if (original.associations.length !== 1 || relation?.receipt.kind !== "original") hold();
  await confirmLocalCustody(context, account, original);
  const inventory = await readInventory(context, account, relation.survey);
  const matches = inventory.filter(
    (row) => row.id === relation.media && row.observation === relation.observation,
  );
  const [row] = matches;
  if (
    matches.length !== 1 ||
    !row ||
    row.lineage !== "native" ||
    row.holds.length ||
    (row.availability !== "catalog_present" && row.availability !== "server_original_retired") ||
    row.sha256 !== original.digest.value ||
    row.size !== original.size ||
    row.mime !== original.mime
  )
    hold();
  const video = original.mime.startsWith("video/");
  if (
    video
      ? ![row.width, row.height, row.durationMs].every(
          (part) => typeof part === "number" && Number.isFinite(part) && part > 0,
        )
      : metadataReview(row).state !== "stored"
  )
    hold();
  const derivative = await verifyDerivative(context, row);
  if (
    typeof derivative === "string" ||
    !derivative ||
    (video ? derivative.kind !== "poster" : !["thumbnail", "preview"].includes(derivative.kind))
  )
    hold();
  context.assertCurrent();
}

async function candidate(
  db: FieldQueueDb,
  owner: ActiveNamespace,
  token: ContextToken,
  original: LocalCustodyOriginal,
) {
  await validateDiscardTerminals(db, owner);
  const inventory = await readLocalCustodyInventory(owner, token, undefined, false, db);
  const fresh = inventory.find((row) => row.id === original.id);
  if (
    !fresh ||
    fresh.state !== "finalized" ||
    fresh.availability !== "present" ||
    !fresh.original ||
    canonical(fresh.original) !== canonical(original)
  )
    return hold();
  const [relation] = fresh.original.associations;
  if (
    fresh.original.associations.length !== 1 ||
    relation.receipt.kind !== "original" ||
    relation.links.length !== 1 ||
    relation.commit.linkIds.length !== 1
  )
    return hold();
  const key = namespacedRecordId(owner, original.id);
  if (await db.local_photo_state.get(key)) return hold();
  const links = await db.draft_original_links.where("original_key").equals(key).toArray();
  if (links.length !== 1 || links[0].id !== namespacedRecordId(owner, relation.linkId))
    return hold();
  const proposed: OriginalCleanup = {
    version: 1,
    id: key,
    installation_id: owner.installation_id,
    auth_context_id: owner.auth_context_id,
    participant_id: owner.participant_id,
    binding_id: owner.binding_id,
    binding_epoch: owner.binding_epoch,
    auth_kind: "permanent",
    operation_id: crypto.randomUUID(),
    local_id: original.id,
    observation_id: relation.observation,
    draft_id: relation.draft,
    link_id: relation.linkId,
    capture_id: relation.commit.id,
    media_id: relation.media,
    sha256: original.digest.value,
    size: original.size,
    mime: original.mime,
    phase: "prepared",
    prepared_at: Date.now(),
    purged_at: null,
    manifest_sha256: null,
  };
  // Keep unresolved or independently referenced records and any overlapping
  // observation-discard operation out of the closure.
  for (const table of [
    db.queue_items,
    db.tus_resume,
    db.draft_commits,
    db.switch_journals,
    db.observation_discards,
  ]) {
    if ((await table.toArray()).some((row) => referencesCleanup(row, proposed))) hold();
  }
  // A second captured sidecar referencing this original is inconsistent even
  // when the other draft's link has disappeared.
  if (
    (await db.captured_sync.toArray()).some(
      (row) =>
        row.id !== namespacedRecordId(owner, relation.draft) && referencesCleanup(row, proposed),
    )
  )
    hold();
  return proposed;
}

function assertActive(token: ContextToken, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!installationRuntime.isCurrent(token)) hold();
}

export async function prepareOriginalCleanup(
  owner: ActiveNamespace,
  token: ContextToken,
  account: string,
  original: LocalCustodyOriginal,
  signal: AbortSignal,
) {
  assertActive(token, signal);
  return withNativeMediaContext(owner, signal, async (context) => {
    await confirmCleanupTarget(context, account, original);
    return withCapturedSync(owner, token, "rw", async (db) => {
      const row = await candidate(db, owner, token, original);
      const existing = await db.original_cleanups.get(row.id);
      if (existing) {
        const receipt = await db.local_originals.get(row.id);
        if (!receipt) return hold();
        const current = await readCleanup(db, owner, receipt, await db.original_blobs.get(row.id));
        if (current?.phase !== "prepared") return hold();
        return current.operation_id;
      }
      assertActive(token, signal);
      const native = Dexie.currentTransaction?.idbtrans;
      if (!native) return hold();
      permitOriginalCleanup(native, row.id, "prepare");
      await db.original_cleanups.add(row);
      return row.operation_id;
    });
  });
}

const proofs = new WeakMap<
  object,
  {
    token: ContextToken;
    account: string;
    original: LocalCustodyOriginal;
    operation: string;
    manifest: string;
  }
>();

/** Reads both independent saved files after the durable preparation fence. */
export async function checkCleanupFiles(
  token: ContextToken,
  account: string,
  original: LocalCustodyOriginal,
  operation: string,
  manifestFile: File,
  externalFile: File,
  signal: AbortSignal,
) {
  const owner = token.namespace;
  const check = () => assertActive(token, signal);
  check();
  await withCapturedSync(owner, token, "r", async (db) => {
    const key = namespacedRecordId(owner, original.id);
    const receipt = await db.local_originals.get(key);
    if (!receipt) return hold();
    const row = await readCleanup(db, owner, receipt, await db.original_blobs.get(key));
    if (row?.phase !== "prepared" || row.operation_id !== operation) hold();
    return true;
  });
  const manifest = await readLocalCustodyManifest(manifestFile);
  const files = manifest.files.filter((row) => row.id === original.id);
  if (files.length !== 1 || !manifest.location.trim()) hold();
  localManifestTargets({ ...manifest, files }, [original]);
  const evidence = files[0].result;
  if (
    evidence.readback !== "match" ||
    evidence.source !== "verified" ||
    !evidence.externalFilename ||
    evidence.externalFilename !== externalFile.name ||
    original.size !== externalFile.size ||
    (externalFile.type && original.mime !== externalFile.type)
  )
    hold();
  const local = await openCustodyBlob(
    owner,
    token,
    parseLocalOriginalId(original.id),
    original,
    operation,
  );
  if (
    (await hashBytes(local.stream(), original.size, check)) !== original.digest.value ||
    (await hashBytes(externalFile.stream(), original.size, check)) !== original.digest.value
  )
    hold();
  const sha = await sha256Hex(await manifestFile.arrayBuffer());
  check();
  const proof = Object.freeze({ size: original.size, location: manifest.location });
  proofs.set(proof, { token, account, original, operation, manifest: sha });
  return proof;
}

export async function finishOriginalCleanup(proof: object, signal: AbortSignal) {
  const checked = proofs.get(proof);
  if (!checked) return hold();
  proofs.delete(proof);
  const { token, account, original, operation, manifest } = checked;
  const owner = token.namespace;
  assertActive(token, signal);
  return withNativeMediaContext(owner, signal, async (context) => {
    await confirmCleanupTarget(context, account, original);
    await withCapturedSync(owner, token, "rw", async (db) => {
      await assertCustodyWritable(db, owner);
      const prospective = await candidate(db, owner, token, original);
      const receipt = await db.local_originals.get(prospective.id);
      if (!receipt) return hold();
      const row = await readCleanup(
        db,
        owner,
        receipt,
        await db.original_blobs.get(prospective.id),
      );
      if (row?.phase !== "prepared" || row.operation_id !== operation) return hold();
      assertActive(token, signal);
      const native = Dexie.currentTransaction?.idbtrans;
      if (!native) return hold();
      permitOriginalCleanup(native, row.id, "purge");
      await db.original_blobs.delete(row.id);
      await db.original_cleanups.put({
        ...row,
        phase: "purged",
        purged_at: Math.max(Date.now(), row.prepared_at),
        manifest_sha256: manifest,
      });
      assertActive(token, signal);
      return true;
    });
    return inspectOriginalCleanup(owner, token, original.id, operation);
  });
}

export function inspectOriginalCleanup(
  owner: ActiveNamespace,
  token: ContextToken,
  id: string,
  operation?: string,
) {
  return withCapturedSync(owner, token, "r", async (db) => {
    const key = namespacedRecordId(owner, parseLocalOriginalId(id));
    const receipt = await db.local_originals.get(key);
    if (!receipt) return null;
    const row = await readCleanup(db, owner, receipt, await db.original_blobs.get(key));
    if (operation && row?.operation_id !== operation) return hold();
    return row ?? null;
  });
}

export function cancelOriginalCleanup(
  owner: ActiveNamespace,
  token: ContextToken,
  id: string,
  operation: string,
) {
  return withCapturedSync(owner, token, "rw", async (db) => {
    const key = namespacedRecordId(owner, parseLocalOriginalId(id));
    const receipt = await db.local_originals.get(key);
    if (!receipt) return hold();
    const row = await readCleanup(db, owner, receipt, await db.original_blobs.get(key));
    if (row?.phase !== "prepared" || row.operation_id !== operation) return hold();
    const native = Dexie.currentTransaction?.idbtrans;
    if (!native) return hold();
    permitOriginalCleanup(native, key, "cancel");
    await db.original_cleanups.delete(key);
    return true;
  });
}
