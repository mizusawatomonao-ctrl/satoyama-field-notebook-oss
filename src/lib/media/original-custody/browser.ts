"use client";

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import type { NativeMediaContext } from "../native-v2/browser";
import { fetchOriginal, originalDownloadName } from "../owner-observation-media";
import { IMAGE_DERIVATIVE_PROFILES } from "../image-derivatives";
import { EXTRACTOR_NAME } from "../metadata/types";
import { z } from "zod";
import {
  custodyPage,
  custodyPath,
  type CustodyMetadata,
  type CustodyRow,
  type Derivative,
} from "./contract";

export const individualLimit = 32 * 1024 * 1024;
const metadataLimit = 24 * 1024 * 1024;
const derivativeLimit = 2 * 1024 * 1024;

export class CustodyRetryableError extends Error {}

type MetadataState =
  "stored" | "extracted" | "no_exif" | "unknown" | "incomplete" | "missing" | "failed";

export type Readback =
  | {
      state: "match";
      sha256: string;
      file: string;
      location: string;
      checkedAt: string;
      metadata: CustodyMetadata | null;
      metadataState: MetadataState;
      videoFacts?: { width: number; height: number; durationMs: number };
    }
  | { state: "mismatch" | "sha_missing" | "read_failed" | "location_unknown" | "recheck" };

export type CustodyResult = {
  transfer?: "written" | "download_requested" | "shared" | "failed" | "unknown";
  readback?: Readback;
  derivative?:
    { kind: Derivative; version: 1; sha256: string; checkedAt: string } | "missing" | "failed";
  responsibilityChecked?: boolean;
};

export const available = (row: CustodyRow) =>
  row.availability === "catalog_present" &&
  !!row.sha256 &&
  !!row.mime &&
  !!row.size &&
  (row.lineage === "legacy" || row.lineage === "native");

type OriginalIdentity = Pick<
  CustodyRow,
  "id" | "survey" | "observation" | "lineage" | "mime" | "size" | "sha256"
>;
export const sameOriginal = (a: OriginalIdentity, b: OriginalIdentity) =>
  a.id === b.id &&
  a.survey === b.survey &&
  a.observation === b.observation &&
  a.lineage === b.lineage &&
  a.mime === b.mime &&
  a.size === b.size &&
  a.sha256 === b.sha256;

export function exportName(row: CustodyRow) {
  const mime = row.mime ?? "";
  return mime === "video/quicktime"
    ? `original-${row.id}.mov`
    : originalDownloadName(row.id, mime, null);
}

export async function readInventory(context: NativeMediaContext, account: string, survey: string) {
  const rows = new Map<string, CustodyRow>();
  let after: string | null = null;
  do {
    const params = new URLSearchParams({ survey, ...(after ? { after } : {}) });
    const response = await fetch(`${custodyPath}?${params}`, {
      headers: await context.bearerHeaders(account),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]),
    });
    context.assertCurrent();
    if (response.status === 403 || response.status === 404) return [];
    if (!response.ok) throw new Error("inventory_unavailable");
    const page = custodyPage.parse(await response.json());
    context.assertCurrent();
    if (
      new Set(page.rows.map((row) => row.id)).size !== page.rows.length ||
      (after && page.next && page.next <= after) ||
      page.rows.some(
        (row) => row.survey !== survey || rows.has(row.id) || (after !== null && row.id <= after),
      )
    )
      throw new Error("inventory_inconsistent");
    for (const row of page.rows) rows.set(row.id, row);
    after = page.next;
  } while (after !== null);
  return [...rows.values()];
}

export async function hashBytes(
  stream: ReadableStream<Uint8Array>,
  expected: number,
  assertCurrent: () => void,
  write?: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
) {
  const hash = sha256.create();
  const reader = stream.getReader();
  let size = 0;
  try {
    for (;;) {
      assertCurrent();
      const { value, done } = await reader.read();
      assertCurrent();
      if (done) break;
      size += value.byteLength;
      if (size > expected) throw new Error("size_mismatch");
      hash.update(value);
      if (write) await write(new Uint8Array(value));
    }
    if (size !== expected) throw new Error("size_mismatch");
    return bytesToHex(hash.digest());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    hash.destroy();
  }
}

export async function transferOriginal(
  context: NativeMediaContext,
  row: CustodyRow,
  write: (chunk: Uint8Array<ArrayBuffer>) => Promise<void>,
) {
  if (!available(row) || !row.size) throw new Error("original_unavailable");
  const response = await fetchOriginal(context, row.id).catch((error: unknown) => {
    context.assertCurrent();
    if (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === "TimeoutError")
    )
      throw new CustodyRetryableError();
    throw error;
  });
  if ([401, 403, 429].includes(response.status) || response.status >= 500) {
    await response.body?.cancel();
    throw new CustodyRetryableError();
  }
  if (
    response.status !== 200 ||
    response.headers.get("content-type") !== row.mime ||
    response.headers.get("content-length") !== String(row.size) ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error("original_unavailable");
  }
  const sha = await hashBytes(response.body, row.size, () => context.assertCurrent(), write).catch(
    (error: unknown) => {
      context.assertCurrent();
      if (error instanceof TypeError) throw new CustodyRetryableError();
      throw error;
    },
  );
  if (sha !== row.sha256) throw new Error("digest_mismatch");
}

export type ExternalFileTarget = { id: string; name: string | null; exportName: string };

export function pairExternalFiles(rows: readonly ExternalFileTarget[], files: readonly File[]) {
  const byName = new Map<string, File[]>();
  const counts = new Map<string, number>();
  const exportNames = new Set(rows.map((row) => row.exportName));
  for (const file of files) byName.set(file.name, [...(byName.get(file.name) ?? []), file]);
  for (const row of rows) if (row.name) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  return new Map(
    rows.map((row) => {
      const exported = byName.get(row.exportName);
      const named =
        row.name && !exportNames.has(row.name) && counts.get(row.name) === 1
          ? byName.get(row.name)
          : undefined;
      const candidates = exported ?? named;
      return [row.id, candidates?.length === 1 ? candidates[0] : undefined];
    }),
  );
}

/** Group items from the same explicit picker so proof formats remain separate. */
export function separateCustodyFiles(files: readonly File[]) {
  const originals: File[] = [];
  const management: File[] = [];
  for (const file of files) {
    if (file.type === "application/json" || /\.json$/i.test(file.name)) management.push(file);
    else originals.push(file);
  }
  return { originals, management };
}

type DiscoveryTarget = ExternalFileTarget & {
  sha256: string | null;
  size: number | null;
  capturePhotoBytes?: boolean;
  /** Only set for independently authorized copies of the same canonical Media. */
  correspondence?: string;
};
type DiscoveredFile =
  | { state: "match"; file: File; sha256: string }
  | { state: "ambiguous" | "mismatch" | "read_failed" | "recheck" };

/** Checkpoints are valid only for the same selection and the same File snapshots. */
export function externalFileScan() {
  return {
    next: 0,
    matches: new Map<string, DiscoveredFile>(),
    failures: new Set<File>(),
    matchedFiles: new Set<File>(),
  };
}

async function scanExternalFile(file: File, check: () => void, capturePhotoBytes: boolean) {
  const image =
    capturePhotoBytes && file.size <= metadataLimit ? new Uint8Array(file.size) : undefined;
  let offset = 0;
  const digest = await hashBytes(
    file.stream(),
    file.size,
    check,
    image &&
      (async (part) => {
        image.set(part, offset);
        offset += part.byteLength;
      }),
  );
  return { digest, photoBytes: image?.buffer };
}

/** Hash user-picked File snapshots at most once, keeping only handles and digests. */
export async function discoverExternalFiles(
  rows: readonly DiscoveryTarget[],
  files: readonly File[],
  assertCurrent: () => void,
  onFile: (done: number, total: number) => void,
  onMatch?: (id: string, file: File, sha: string, photoBytes?: ArrayBuffer) => Promise<void>,
  scan = externalFileScan(),
  useCanonicalNames = false,
) {
  const byDigest = new Map<string, DiscoveryTarget[]>();
  const sizes = new Set<number>();
  const photoSizes = new Set<number>();
  const key = (size: number, sha: string) => size + ":" + sha;
  for (const row of rows) {
    if (!row.sha256 || row.size === null) continue;
    sizes.add(row.size);
    if (row.capturePhotoBytes) photoSizes.add(row.size);
    const digestKey = key(row.size, row.sha256);
    const targets = byDigest.get(digestKey);
    if (targets) targets.push(row);
    else byDigest.set(digestKey, [row]);
  }

  const canonicalNames = useCanonicalNames
    ? new Map(rows.map((row) => [row.exportName, row.id]))
    : undefined;
  const { matches, failures, matchedFiles } = scan;
  for (; scan.next < files.length; scan.next++) {
    const index = scan.next;
    const file = files[index];
    assertCurrent();
    onFile(index + 1, files.length);
    if (!sizes.has(file.size)) continue;
    const scanned = await scanExternalFile(
      file,
      assertCurrent,
      photoSizes.has(file.size) && !file.type.startsWith("video/"),
    ).catch(() => {
      assertCurrent();
      failures.add(file);
      return null;
    });
    if (!scanned) continue;
    const { digest, photoBytes } = scanned;
    const sameBytes = byDigest.get(key(file.size, digest)) ?? [];
    const named = canonicalNames?.get(file.name);
    const candidates = named ? sameBytes.filter((row) => row.id === named) : sameBytes;
    if (candidates.length) matchedFiles.add(file);
    const sameMedia =
      candidates.length === 1 ||
      (!!candidates[0]?.correspondence &&
        candidates.every((row) => row.correspondence === candidates[0].correspondence));
    // Publish no matches for this file until every potentially interruptible
    // callback finishes. Retrying a partial file cannot turn it into a duplicate.
    for (const { id } of candidates)
      if (sameMedia && !matches.has(id)) await onMatch?.(id, file, digest, photoBytes);
    assertCurrent();
    for (const { id } of candidates) {
      if (sameMedia && !matches.has(id)) {
        matches.set(id, { state: "match", file, sha256: digest });
      } else {
        matches.set(id, { state: "ambiguous" });
      }
    }
  }
  assertCurrent();

  // Names can explain a mismatch or a failed read. Only bytes can establish a match.
  const hints = pairExternalFiles(rows, files);
  return new Map(
    rows.map((row): [string, DiscoveredFile] => {
      const exact = matches.get(row.id);
      if (exact) return [row.id, exact];
      const hint = rows.length === 1 && files.length === 1 ? files[0] : hints.get(row.id);
      if (!row.sha256 || !hint || matchedFiles.has(hint)) return [row.id, { state: "recheck" }];
      return [row.id, { state: failures.has(hint) ? "read_failed" : "mismatch" }];
    }),
  );
}

export async function checkExternalBytes(
  file: Blob,
  size: number,
  sha: string,
  assertCurrent: () => void,
) {
  assertCurrent();
  if (file.size !== size) return "mismatch";
  try {
    return (await hashBytes(file.stream(), size, assertCurrent)) === sha ? "match" : "mismatch";
  } catch {
    assertCurrent();
    return "read_failed";
  }
}

/** An IndexedDB-backed Blob may fail on the streaming read. For a bounded
 * individual export, retry that read as bytes and verify the same original.
 * A digest mismatch never enters the retry path. */
export async function checkedLocalExport(
  blob: Blob,
  size: number,
  digest: string,
  check: () => void,
) {
  const state = await checkExternalBytes(blob, size, digest, check);
  if (state === "match") return blob;
  if (state !== "read_failed" || size > individualLimit) throw new Error(state);
  const bytes = await blob.arrayBuffer();
  check();
  if (bytes.byteLength !== size || bytesToHex(sha256(new Uint8Array(bytes))) !== digest)
    throw new Error("mismatch");
  return new Blob([bytes], { type: blob.type });
}

export async function readManifestJson(file: File): Promise<unknown> {
  if (file.size > 8 * 1024 * 1024) throw new Error("manifest_oversize");
  return JSON.parse(await file.text());
}

export function manifestFile(value: unknown, name: string) {
  const file = new File([JSON.stringify(value, null, 2)], name, { type: "application/json" });
  if (file.size > 8 * 1024 * 1024) throw new Error("manifest_oversize");
  return file;
}

export function downloadFile(file: File) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.hidden = true;
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Android and iOS may open the URL after the click handler returns.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

export function canShareFile(file: File) {
  return canShareFiles([file]);
}

export function canShareFiles(files: File[]) {
  try {
    return (
      typeof navigator.share === "function" &&
      typeof navigator.canShare === "function" &&
      navigator.canShare({ files })
    );
  } catch {
    return false;
  }
}

async function extractReadback(buffer: ArrayBuffer, checkedAt: string) {
  const { extractMetadataTags } = await import("../metadata/extract");
  const data = await extractMetadataTags({
    buffer,
    filename: null,
    lastModified: null,
    strict: true,
  });
  if (data.extractor_version === "unknown") throw new Error("extraction_unverified");
  return {
    source: "external_readback" as const,
    extractor: data.extractor,
    version: data.extractor_version,
    recordedAt: checkedAt,
    datetime: data.datetime_original_raw,
    offset: data.offset_time_original_raw,
    subsec: data.subsec_time_original_raw,
    latitude: data.gps_latitude,
    longitude: data.gps_longitude,
    altitude: data.gps_altitude_m,
    make: data.make,
    model: data.model,
    lens: data.raw_tags.LensModel === undefined ? null : String(data.raw_tags.LensModel),
    width: data.exif_width,
    height: data.exif_height,
    orientation: data.orientation,
  };
}

function hasExifFields(metadata: CustodyMetadata) {
  const {
    datetime,
    offset,
    subsec,
    latitude,
    longitude,
    altitude,
    make,
    model,
    lens,
    orientation,
  } = metadata;
  return [
    datetime,
    offset,
    subsec,
    latitude,
    longitude,
    altitude,
    make,
    model,
    lens,
    orientation,
  ].some((value) => value !== null);
}

function completePhotoMetadata(metadata: CustodyMetadata) {
  const { width, height, datetime, offset, subsec, latitude, longitude, altitude, orientation } =
    metadata;
  return (
    width !== null &&
    Number.isInteger(width) &&
    width > 0 &&
    height !== null &&
    Number.isInteger(height) &&
    height > 0 &&
    ((latitude === null && longitude === null && altitude === null) ||
      (latitude !== null &&
        Math.abs(latitude) <= 90 &&
        longitude !== null &&
        Math.abs(longitude) <= 180)) &&
    (datetime !== null || (offset === null && subsec === null)) &&
    (orientation === null ||
      (Number.isInteger(orientation) && orientation >= 1 && orientation <= 8))
  );
}

function storedMetadataState(row: CustodyRow): MetadataState {
  const evidence = row.metadata;
  if (!evidence) return "missing";
  if (
    !row.sha256 ||
    evidence.source !== "stored" ||
    evidence.extractor !== EXTRACTOR_NAME ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(evidence.version)
  )
    return "unknown";
  // The inventory only supplies SHA-matched rows. Legacy soft-failure
  // extraction can still leave such a row with no source tags or dimensions.
  if (evidence.width === null && evidence.height === null && !hasExifFields(evidence))
    return "unknown";
  return row.mime?.startsWith("image/") && completePhotoMetadata(evidence)
    ? "stored"
    : "incomplete";
}

export function metadataReview(row: CustodyRow, readback?: Readback) {
  const state = storedMetadataState(row);
  if (state !== "stored" && readback?.state === "match" && readback.sha256 === row.sha256) {
    return { state: readback.metadataState, evidence: readback.metadata ?? row.metadata };
  }
  return { state, evidence: row.metadata };
}

export async function readBack(
  row: CustodyRow,
  file: File | undefined,
  location: string,
  assertCurrent: () => void,
): Promise<Readback> {
  if (!row.sha256 || row.size === null) return { state: "sha_missing" };
  if (!location.trim()) return { state: "location_unknown" };
  if (!file) return { state: "recheck" };
  assertCurrent();
  if (file.size !== row.size) return { state: "mismatch" };
  const scanned = await scanExternalFile(file, assertCurrent, capturePhotoBytes(row)).catch(() => {
    assertCurrent();
    return null;
  });
  if (!scanned) return { state: "read_failed" };
  return describeReadback(row, file, scanned.digest, location, assertCurrent, scanned.photoBytes);
}

export function capturePhotoBytes(row: CustodyRow) {
  return !!row.mime?.startsWith("image/") && storedMetadataState(row) !== "stored";
}

export async function discoverServerReadbacks(
  rows: readonly CustodyRow[],
  files: readonly File[],
  location: string,
  assertCurrent: () => void,
  onFile: (done: number, total: number) => void,
) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const proofs = new Map<string, Readback>();
  const candidates = await discoverExternalFiles(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      size: row.size,
      sha256: row.sha256,
      exportName: exportName(row),
      capturePhotoBytes: capturePhotoBytes(row),
    })),
    files,
    assertCurrent,
    onFile,
    async (id, file, sha, photoBytes) => {
      proofs.set(
        id,
        await describeReadback(byId.get(id)!, file, sha, location, assertCurrent, photoBytes),
      );
    },
  );
  return { candidates, proofs };
}

export async function describeReadback(
  row: CustodyRow,
  file: File,
  digest: string,
  location: string,
  assertCurrent: () => void,
  photoBytes?: ArrayBuffer,
): Promise<Readback> {
  assertCurrent();
  if (!location.trim()) return { state: "location_unknown" };
  if (file.size !== row.size || digest !== row.sha256) return { state: "mismatch" };
  const checkedAt = new Date().toISOString();
  let metadataState = storedMetadataState(row);
  let metadata = metadataState === "stored" ? row.metadata : null;
  let videoFacts: Extract<Readback, { state: "match" }>["videoFacts"];
  if (metadataState !== "stored") {
    try {
      if (row.mime?.startsWith("image/") && photoBytes)
        metadata = await extractReadback(photoBytes, checkedAt);
      if (metadata) {
        metadataState = !completePhotoMetadata(metadata)
          ? "incomplete"
          : hasExifFields(metadata)
            ? "extracted"
            : "no_exif";
      } else if (row.mime?.startsWith("video/")) {
        const { probeVideo } = await import("../metadata/extract");
        const facts = await probeVideo(file);
        if (facts.width && facts.height && facts.duration_ms != null) {
          videoFacts = { width: facts.width, height: facts.height, durationMs: facts.duration_ms };
          metadataState = "extracted";
        } else metadataState = "failed";
      } else metadataState = "incomplete";
    } catch {
      metadataState = "failed";
    }
  }
  assertCurrent();
  return {
    state: "match",
    sha256: digest,
    file: file.name,
    location: location.trim(),
    checkedAt,
    metadata,
    metadataState,
    ...(videoFacts ? { videoFacts } : {}),
  };
}

function boundedIccProfile(view: DataView, start: number, size: number) {
  const tagTableStart = 132;
  if (
    size < tagTableStart ||
    view.getUint32(start) !== size ||
    view.getUint32(start + 36) !== 0x61637370 // ICC profile signature, "acsp"
  )
    return false;

  const tagCount = view.getUint32(start + 128);
  const tagDataStart = tagTableStart + tagCount * 12;
  if (!tagCount || tagDataStart > size) return false;
  for (let entry = start + tagTableStart; entry < start + tagDataStart; entry += 12) {
    const offset = view.getUint32(entry + 4);
    const length = view.getUint32(entry + 8);
    if (offset < tagDataStart || !length || length > size - offset) return false;
  }
  return true;
}

// Inspect every chunk before decode to reject EXIF, XMP, animation and unsafe dimensions.
export function safeWebp(
  bytes: Uint8Array,
  maxEdge: number,
  { allowIccProfile = false }: { allowIccProfile?: boolean } = {},
) {
  if (bytes.length < 30) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (i: number) => String.fromCharCode(...bytes.subarray(i, i + 4));
  const u24 = (i: number) => bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16);
  if (tag(0) !== "RIFF" || dv.getUint32(4, true) !== bytes.length - 8 || tag(8) !== "WEBP")
    return false;
  const iccFlag = 0x20;
  const allowedFlags = 0x10 | (allowIccProfile ? iccFlag : 0);
  let iccChunkOffset: number | undefined;
  let hasIccProfile = false;
  let dimensions = false;
  let picture = false;
  for (let i = 12; i < bytes.length;) {
    if (bytes.length - i < 8) return false;
    const offset = i;
    const name = tag(i),
      size = dv.getUint32(i + 4, true),
      start = i + 8;
    i = start + size + (size % 2);
    if (i > bytes.length) return false;
    if (name === "VP8X") {
      if (
        start !== 20 ||
        size !== 10 ||
        (bytes[start] & ~allowedFlags) !== 0 ||
        u24(start + 4) >= maxEdge ||
        u24(start + 7) >= maxEdge
      )
        return false;
      dimensions = true;
      if (bytes[start] & iccFlag) iccChunkOffset = i;
    } else if (name === "ICCP") {
      // The ICC flag requires one ICCP chunk immediately after VP8X.
      if (offset !== iccChunkOffset || !boundedIccProfile(dv, start, size)) return false;
      hasIccProfile = true;
    } else if (name === "ALPH") {
      if (!dimensions || picture) return false;
    } else if (name === "VP8 " || name === "VP8L") {
      if (picture) return false;
      picture = true;
      if (name === "VP8 ") {
        if (
          size < 10 ||
          bytes[start + 3] !== 157 ||
          bytes[start + 4] !== 1 ||
          bytes[start + 5] !== 42 ||
          (dv.getUint16(start + 6, true) & 0x3fff) > maxEdge ||
          (dv.getUint16(start + 8, true) & 0x3fff) > maxEdge
        )
          return false;
      } else {
        if (size < 5 || bytes[start] !== 47) return false;
        const flags = dv.getUint32(start + 1, true);
        if ((flags & 0x3fff) >= maxEdge || ((flags >>> 14) & 0x3fff) >= maxEdge) return false;
      }
    } else {
      return false;
    }
  }
  return picture && (iccChunkOffset === undefined || hasIccProfile);
}

export async function verifyDerivative(
  context: NativeMediaContext,
  row: CustodyRow,
): Promise<CustodyResult["derivative"]> {
  if (!row.derivatives.length) return "missing";
  for (const kind of row.derivatives) {
    try {
      const response = await fetch(`/api/media/${row.id}/delivery?class=${kind}&version=1`, {
        headers: await context.headers(),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]),
      });
      const size = Number(response.headers.get("content-length"));
      if (
        response.status !== 200 ||
        response.headers.get("content-type") !== "image/webp" ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > derivativeLimit ||
        !response.body
      ) {
        await response.body?.cancel();
        continue;
      }
      const parts: Uint8Array<ArrayBuffer>[] = [];
      const digest = await hashBytes(
        response.body,
        size,
        () => context.assertCurrent(),
        async (part) => {
          parts.push(part);
        },
      );
      const blob = new Blob(parts, { type: "image/webp" });
      const maxEdge = IMAGE_DERIVATIVE_PROFILES[kind === "poster" ? "thumbnail" : kind].maxLongEdge;
      if (!safeWebp(new Uint8Array(await blob.arrayBuffer()), maxEdge)) continue;
      const bitmap = await createImageBitmap(blob);
      const valid = bitmap.width > 0 && bitmap.height > 0;
      bitmap.close();
      context.assertCurrent();
      if (valid) return { kind, version: 1, sha256: digest, checkedAt: new Date().toISOString() };
    } catch {
      context.assertCurrent();
    }
  }
  return "failed";
}

export function preparationHolds(row: CustodyRow, result: CustodyResult | undefined) {
  const holds: string[] = [...row.holds];
  if (!available(row) && !holds.includes("unavailable")) holds.push("unavailable");
  if (!result?.responsibilityChecked) holds.push("responsibility");
  if (result?.readback?.state !== "match" || result.readback.sha256 !== row.sha256)
    holds.push("external");
  if (
    !result?.derivative ||
    typeof result.derivative === "string" ||
    !row.derivatives.includes(result.derivative.kind)
  )
    holds.push("derivative");
  const metadata = metadataReview(row, result?.readback).state;
  if (metadata !== "stored" && metadata !== "extracted" && metadata !== "no_exif")
    holds.push("metadata");
  return holds;
}

export function makeManifest(rows: CustodyRow[], results: Record<string, CustodyResult>) {
  return {
    schema: "satoyama-owner-original-custody",
    version: 1,
    recordedAt: new Date().toISOString(),
    authority: "owner_preparation_only",
    files: rows.map((row) => ({
      ...row,
      exportName: exportName(row),
      result: results[row.id]
        ? {
            ...results[row.id],
            transfer:
              results[row.id].transfer === "shared"
                ? "download_requested"
                : results[row.id].transfer === "unknown"
                  ? undefined
                  : results[row.id].transfer,
          }
        : {},
      metadataState: metadataReview(row, results[row.id]?.readback).state,
      preparationHolds: preparationHolds(row, results[row.id]),
    })),
  };
}

export const manifestSelection = z.object({
  schema: z.literal("satoyama-owner-original-custody"),
  version: z.literal(1),
  files: z
    .array(
      z.object({
        id: z.uuid(),
        survey: z.uuid(),
        observation: z.uuid(),
        lineage: z.enum(["legacy", "native", "preview_only", "unresolved"]),
        size: z.number().nullable(),
        mime: z.string().nullable(),
        sha256: z.string().nullable(),
      }),
    )
    .max(10000),
});

/** An imported manifest can select current rows. Its results and names have
 * no authority and are never used to restore a MATCH or obtain Storage bytes. */
export async function manifestTargets(file: File, rows: CustodyRow[]) {
  const contents = manifestSelection.parse(await readManifestJson(file));
  const fresh = new Map(rows.map((row) => [row.id, row]));
  const selected = new Set<string>();
  for (const item of contents.files) {
    const row = fresh.get(item.id);
    if (!row || selected.has(item.id) || !sameOriginal(row, item))
      throw new Error("manifest_target_changed");
    selected.add(item.id);
  }
  return [...selected];
}
