// Operator-only M6-C. Never imported by the application or its media delivery path.
import { createHash, randomUUID } from "node:crypto";
import { buildProvisionalManifests, canonicalManifest } from "./manifest.ts";

export const evidenceDigest = (value: unknown) =>
  createHash("sha256").update(canonicalManifest(value), "utf8").digest("hex");
export const manifestIndex = (manifests: ReturnType<typeof buildProvisionalManifests>) => ({
  kind: "m6_b_provisional_manifest_set",
  format_version: 1,
  manifests: manifests.map((item, index) => ({
    file: `survey-${index + 1}.json`,
    survey_id: item.manifest.target.survey_id,
    manifest_digest_sha256: item.manifest_digest_sha256,
  })),
  original_bytes_verification: "not_verified",
});

/** Regenerate with M6-B's unchanged validation/classifier/canonicalization.
 * Equality includes all context and histories, not just counts or file digests.
 */
export function prepareByteVerification(inventory: unknown, index: unknown, files: unknown[]) {
  const manifests = buildProvisionalManifests(inventory);
  if (!manifests.length) throw new Error("m6_byte_no_v1_surveys");
  if (
    canonicalManifest(index) !== canonicalManifest(manifestIndex(manifests)) ||
    canonicalManifest(files) !== canonicalManifest(manifests)
  )
    throw new Error("m6_byte_input_rejected");
  const targets = new Map<string, ByteTarget>();
  for (const { manifest, manifest_digest_sha256 } of manifests) {
    for (const entry of manifest.storage) {
      for (const reference of entry.references) {
        if (reference.type !== "media_asset" && reference.type !== "derivative") continue;
        const identity = canonicalManifest([entry.bucket, entry.path]);
        const media = manifest.inventory_context.media_assets.rows.find(
          (row) => row.id === reference.media_id,
        )!;
        if (!targets.has(identity))
          targets.set(identity, {
            media_id: String(reference.media_id),
            object_class: reference.type === "derivative" ? "derivative" : "original",
            media_role: String(media.media_role),
            derivative_kind: reference.kind == null ? null : String(reference.kind),
            profile_version: reference.profile_version ?? null,
            bucket: entry.bucket,
            key: entry.path,
            expected_byte_size: byteSize(reference.registered_size),
            // Current derivative schema has no independently registered digest.
            expected_sha256:
              reference.type === "media_asset" && typeof reference.registered_sha256 === "string"
                ? reference.registered_sha256
                : null,
            manifest_refs: [],
          });
        targets.get(identity)!.manifest_refs.push({
          survey_id: manifest.target.survey_id,
          manifest_digest_sha256,
          manifest_format_version: manifest.format_version,
        });
      }
    }
  }
  return {
    source_inventory_digest_sha256: manifests[0].manifest.inventory_digest_sha256,
    metadata_acquired_at: manifests[0].manifest.acquired_at,
    metadata_finished_at: manifests[0].manifest.finished_at,
    manifests: manifestIndex(manifests).manifests,
    targets: [...targets.values()],
  };
}

function byteSize(value: unknown): number | null {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

export type ByteTarget = {
  media_id: string;
  object_class: "original" | "derivative";
  media_role: string;
  derivative_kind: string | null;
  profile_version: unknown;
  bucket: string;
  key: string;
  expected_byte_size: number | null;
  expected_sha256: string | null;
  manifest_refs: {
    survey_id: string;
    manifest_digest_sha256: string;
    manifest_format_version: number;
  }[];
};
export type ByteTransport = (target: ByteTarget, signal: AbortSignal) => Promise<Response>;
// CI permits actual bytes only through this fixed loopback GET transport. A
// caller-provided flag/origin or arbitrary callback cannot exempt Hosted reads.
const localStorageTransports = new WeakSet<ByteTransport>();
export function createLocalStorageTransport(config: {
  origin: string;
  publishableKey: string;
  storageReadCredential: string;
  signal: AbortSignal;
}): ByteTransport {
  const base = new URL(config.origin);
  if (
    base.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(base.hostname) ||
    !base.port ||
    base.origin !== config.origin ||
    !config.publishableKey ||
    !config.storageReadCredential
  )
    throw new Error("m6_local_byte_configuration_rejected");
  const transport: ByteTransport = async (target, byteSignal) => {
    const segments = [target.bucket, ...target.key.split("/")];
    // Like the operator transport, reject dot segments before URL normalization.
    // A bucket is one nonempty component; do not turn an invalid key into a GET.
    if (
      !target.bucket ||
      !target.key ||
      /[\\/]/.test(target.bucket) ||
      segments.some((part) => part === "." || part === "..")
    )
      throw new Error("m6_byte_key_rejected");
    const path = segments.map(encodeURIComponent).join("/");
    return fetch(`${base.origin}/storage/v1/object/authenticated/${path}`, {
      headers: {
        apikey: config.publishableKey,
        Authorization: `Bearer ${config.storageReadCredential}`,
        "Accept-Encoding": "identity",
      },
      signal: AbortSignal.any([config.signal, byteSignal]),
      redirect: "error",
      cache: "no-store",
    });
  };
  localStorageTransports.add(transport);
  return transport;
}
export type ByteStatus = "MATCH" | "MISMATCH" | "UNVERIFIED" | "NOT_RUN";
export type ByteReason =
  | "external_fetch_not_run"
  | "size_and_sha256_match"
  | "size_mismatch"
  | "sha256_mismatch"
  | "size_and_sha256_mismatch"
  | "expected_size_missing"
  | "expected_sha256_missing"
  | "http_not_found"
  | "http_forbidden"
  | "http_failure"
  | "redirect_rejected"
  | "partial_response"
  | "content_length_invalid"
  | "content_length_mismatch"
  | "content_encoding_rejected"
  | "body_missing"
  | "read_failure"
  | "timeout"
  | "batch_stopped_after_timeout";

/** Admission is separate from the evidence status. Never promote UNVERIFIED to
 * MATCH or accept a result for a different logical object / exact Storage key.
 */
export function byteEvidenceAdmission(
  result: Awaited<ReturnType<typeof verifyBytes>>["results"][number],
  target: ByteTarget,
): "match" | "derivative_expected_sha256_missing" | "rejected" {
  for (const field of [
    "media_id",
    "object_class",
    "media_role",
    "derivative_kind",
    "profile_version",
    "bucket",
    "key",
    "expected_byte_size",
    "expected_sha256",
  ] as const)
    if (result[field] !== target[field]) return "rejected";
  if (
    !result.retrieval_complete ||
    !Number.isSafeInteger(target.expected_byte_size) ||
    target.expected_byte_size === null ||
    target.expected_byte_size < 0 ||
    result.observed_byte_size !== target.expected_byte_size ||
    typeof result.observed_sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(result.observed_sha256)
  )
    return "rejected";
  if (
    result.status === "MATCH" &&
    result.reason === "size_and_sha256_match" &&
    result.expected_sha256 === result.observed_sha256
  )
    return "match";
  if (
    target.object_class === "derivative" &&
    ["preview", "thumbnail", "poster"].includes(target.derivative_kind ?? "") &&
    Number.isSafeInteger(target.profile_version) &&
    Number(target.profile_version) > 0 &&
    result.expected_sha256 === null &&
    result.status === "UNVERIFIED" &&
    result.reason === "expected_sha256_missing"
  )
    return "derivative_expected_sha256_missing";
  return "rejected";
}

export async function verifyBytes(
  plan: ReturnType<typeof prepareByteVerification>,
  transport?: ByteTransport,
  options: { timeoutMs?: number; concurrency?: number; mode?: "synthetic" | "storage" } = {},
) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const concurrency = options.concurrency ?? 2;
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 4 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000 ||
    (transport && !options.mode) ||
    (options.mode === "storage" && (!transport || !localStorageTransports.has(transport)))
  )
    throw new Error("m6_byte_configuration_rejected");
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  // A timed-out transport may ignore abort forever. Never release its capacity
  // for another GET: stop scheduling for the entire run before sending abort.
  let stopAfterTimeout = false;
  async function verify(target: ByteTarget, skip: boolean) {
    const attempted = Boolean(transport) && !skip;
    let observed = 0;
    const hash = createHash("sha256");
    let observedSha256: string | null = null;
    let complete = false;
    let status: ByteStatus = "NOT_RUN";
    let reason: ByteReason = skip ? "batch_stopped_after_timeout" : "external_fetch_not_run";
    const controller = new AbortController();
    const expiresAt = Date.now() + timeoutMs;
    const abortTimedOut = () => {
      stopAfterTimeout = true;
      controller.abort();
    };
    const checkTimeout = () => {
      if (Date.now() >= expiresAt) abortTimedOut();
      if (controller.signal.aborted) throw new Error("timeout");
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let response: Response | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Race the whole operation, including transports that ignore AbortSignal.
    let deadline: Promise<never>;
    const operation = async () => {
      response = await transport!(target, controller.signal);
      if (controller.signal.aborted || Date.now() >= expiresAt) {
        abortTimedOut();
        void response.body?.cancel().catch(() => {});
        throw new Error("timeout");
      }
      if (response.redirected || (response.status >= 300 && response.status < 400))
        return "redirect_rejected" as const;
      if (response.status === 206 || response.headers.has("content-range"))
        return "partial_response" as const;
      if (response.status !== 200)
        return response.status === 404
          ? ("http_not_found" as const)
          : [401, 403].includes(response.status)
            ? ("http_forbidden" as const)
            : ("http_failure" as const);
      const encoding = response.headers.get("content-encoding");
      if (encoding && encoding !== "identity") return "content_encoding_rejected" as const;
      const length = response.headers.get("content-length");
      const expectedLength = length === null ? null : byteSize(length);
      if (length !== null && expectedLength === null) return "content_length_invalid" as const;
      if (!response.body) return "body_missing" as const;
      reader = response.body.getReader();
      while (true) {
        const chunk = await reader.read();
        checkTimeout();
        if (chunk.done) break;
        observed += chunk.value.byteLength;
        if (!Number.isSafeInteger(observed)) throw new Error("read_failure");
        hash.update(chunk.value);
      }
      if (expectedLength !== null && expectedLength !== observed)
        return "content_length_mismatch" as const;
      complete = true;
      observedSha256 = hash.digest("hex");
      const sizeMismatch =
        target.expected_byte_size !== null && target.expected_byte_size !== observed;
      const checksumMismatch =
        target.expected_sha256 !== null && target.expected_sha256 !== observedSha256;
      if (sizeMismatch || checksumMismatch) {
        status = "MISMATCH";
        return sizeMismatch && checksumMismatch
          ? ("size_and_sha256_mismatch" as const)
          : sizeMismatch
            ? ("size_mismatch" as const)
            : ("sha256_mismatch" as const);
      }
      if (target.expected_byte_size === null) return "expected_size_missing" as const;
      if (target.expected_sha256 === null) return "expected_sha256_missing" as const;
      status = "MATCH";
      return "size_and_sha256_match" as const;
    };
    if (attempted) {
      status = "UNVERIFIED";
      deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abortTimedOut();
          reject(new Error("timeout"));
        }, timeoutMs);
      });
      try {
        reason = await Promise.race([operation(), deadline]);
      } catch {
        reason = controller.signal.aborted ? "timeout" : "read_failure";
      } finally {
        clearTimeout(timer);
        controller.abort();
        // Best-effort cleanup; a timeout already stopped all new GETs. A late
        // transport response is cancelled in operation(), without rescheduling.
        void (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {});
      }
    }
    return {
      ...target,
      run_id: runId,
      source_inventory_digest_sha256: plan.source_inventory_digest_sha256,
      observed_byte_size: attempted ? observed : null,
      observed_sha256: observedSha256,
      retrieval_complete: complete,
      status: status as ByteStatus,
      reason,
      verified_at: new Date().toISOString(),
    };
  }
  const results: Awaited<ReturnType<typeof verify>>[] = new Array(plan.targets.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < plan.targets.length) {
        const index = next++;
        results[index] = await verify(plan.targets[index], stopAfterTimeout);
      }
    }),
  );
  return {
    kind: "m6_c_read_only_byte_evidence",
    format_version: 1,
    run_id: runId,
    execution_mode: transport ? options.mode! : "not_run",
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    source_inventory_digest_sha256: plan.source_inventory_digest_sha256,
    metadata_acquired_at: plan.metadata_acquired_at,
    metadata_finished_at: plan.metadata_finished_at,
    manifests: plan.manifests,
    atomic_metadata_and_bytes_snapshot: false,
    trusted_readiness: false,
    results,
  };
}
