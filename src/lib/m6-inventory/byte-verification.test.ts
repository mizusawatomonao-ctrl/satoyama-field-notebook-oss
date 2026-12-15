import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildInventory, emptySources } from "./inventory";
import { buildProvisionalManifests } from "./manifest";
import {
  createLocalStorageTransport,
  evidenceDigest,
  manifestIndex,
  prepareByteVerification,
  verifyBytes,
  byteEvidenceAdmission,
  type ByteTransport,
} from "./byte-verification";
import { readPrivateJson, saveByteEvidence, writePrivateJson } from "./byte-evidence-files";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytes = new Uint8Array(13).fill(42);
const key = "Private/原本 e\u0301 A 2026-10-01T00:00:00+09:00.jpg";
function fixture() {
  const sources = emptySources();
  for (const source of Object.values(sources)) {
    source.state = "read";
    delete source.reason;
  }
  const targetSurveyIds = Array.from({ length: 8 }, (_, i) => id(i + 1));
  sources.surveys.rows = targetSurveyIds.map((surveyId) => ({
    id: surveyId,
    authz_version: 1,
    started_at: "2026-10-01T00:00:00Z",
    ended_at: null,
    archived_at: null,
    site_id: null,
    location_id: null,
    program_id: null,
  }));
  sources.observations.rows = [
    {
      id: id(11),
      survey_id: id(2),
      observed_at: "2026-10-01T00:00:00Z",
      observed_at_source: "unknown",
      archived_at: "2026-10-03T00:00:00Z",
      location_id: null,
    },
  ];
  sources.observation_survey_change_events.rows = [
    {
      id: id(12),
      observation_id: id(11),
      old_survey_id: id(1),
      new_survey_id: id(2),
      changed_at: "2026-10-02T00:00:00Z",
    },
  ];
  sources.v1_archive_state_events.rows = [
    {
      id: id(13),
      entity_kind: "observation",
      observation_id: id(11),
      survey_id: id(2),
      old_archived_at: null,
      new_archived_at: "2026-10-03T00:00:00Z",
      changed_at: "2026-10-03T00:00:00Z",
    },
  ];
  sources.media_assets.rows = [
    {
      id: id(21),
      observation_id: id(11),
      owner_id: id(99),
      media_role: "original",
      source_media_asset_id: null,
      storage_bucket: "media",
      storage_path: key,
      file_size_bytes: String(bytes.length),
      checksum_sha256: sha(bytes),
      upload_status: "uploaded",
    },
  ];
  sources.storage_objects.rows = [
    { id: id(31), bucket_id: "media", name: key, metadata: { size: bytes.length } },
  ];
  return {
    sources,
    targetSurveyIds,
    storageBuckets: ["media"],
    startedAt: "2026-10-04T00:00:00Z",
    finishedAt: "2026-10-04T00:01:00Z",
  };
}
function inputs(capture = fixture()) {
  const inventory = buildInventory(capture, "synthetic-head", "private-label");
  const manifests = buildProvisionalManifests(inventory);
  const index = manifestIndex(manifests);
  return {
    inventory,
    manifests,
    index,
    plan: prepareByteVerification(inventory, index, manifests),
  };
}
const response =
  (data = bytes): ByteTransport =>
  async () =>
    new Response(data);
const run = (transport: ByteTransport = response(), capture = fixture(), timeoutMs = 1000) =>
  verifyBytes(inputs(capture).plan, transport, { mode: "synthetic", timeoutMs });
const result = async (transport: ByteTransport = response(), capture = fixture()) =>
  (await run(transport, capture)).results[0];

describe("M6-C read-only streaming byte evidence", () => {
  it("admits only the completed size-matched derivative without changing UNVERIFIED evidence", async () => {
    const capture = fixture();
    capture.sources.media_derivatives.rows.push({
      media_asset_id: id(21),
      kind: "preview",
      profile_version: 1,
      storage_path: "private/preview",
      byte_size: bytes.length,
    });
    capture.sources.storage_objects.rows.push({
      id: id(32),
      bucket_id: "media",
      name: "private/preview",
      metadata: { size: bytes.length },
    });
    const { plan } = inputs(capture);
    const evidence = await verifyBytes(plan, response(), { mode: "synthetic" });
    const original = evidence.results.find((r) => r.object_class === "original")!;
    const derivative = evidence.results.find((r) => r.object_class === "derivative")!;
    const target = plan.targets.find((t) => t.object_class === "derivative")!;
    const saved = structuredClone(derivative);
    expect(
      byteEvidenceAdmission(
        original,
        plan.targets.find((t) => t.object_class === "original")!,
      ),
    ).toBe("match");
    expect(byteEvidenceAdmission(derivative, target)).toBe("derivative_expected_sha256_missing");
    expect(derivative).toEqual(saved);
    expect(derivative).toMatchObject({ status: "UNVERIFIED", reason: "expected_sha256_missing" });
    for (const change of [
      { key: "other" },
      { bucket: "other" },
      { media_id: id(22) },
      { derivative_kind: "thumbnail" },
      { profile_version: 2 },
      { observed_byte_size: bytes.length + 1 },
      { observed_sha256: null },
      { retrieval_complete: false },
      { expected_sha256: "f".repeat(64) },
      { status: "MATCH" },
      { status: "MISMATCH" },
      { reason: "expected_size_missing" },
      { reason: "timeout" },
      { reason: "partial_response" },
    ])
      expect(byteEvidenceAdmission({ ...derivative, ...change } as typeof derivative, target)).toBe(
        "rejected",
      );
    const originalTarget = plan.targets.find((t) => t.object_class === "original")!;
    expect(
      byteEvidenceAdmission(
        {
          ...original,
          expected_sha256: null,
          status: "UNVERIFIED",
          reason: "expected_sha256_missing",
        },
        { ...originalTarget, expected_sha256: null },
      ),
    ).toBe("rejected");
    for (const transport of [
      response(bytes.slice(1)),
      async () => new Response(bytes, { status: 404 }),
      async () => new Response(bytes, { status: 403 }),
      async () => new Response(bytes, { status: 206 }),
      async () => new Promise<Response>(() => {}),
    ]) {
      const failed = await verifyBytes({ ...plan, targets: [target] }, transport, {
        mode: "synthetic",
        timeoutMs: 20,
      });
      expect(byteEvidenceAdmission(failed.results[0], target)).toBe("rejected");
    }
  });
  it("retains all eight including empty/open Surveys and both historical/current parents", async () => {
    const { plan, manifests } = inputs();
    expect(plan.manifests).toHaveLength(8);
    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0].manifest_refs.map((ref) => ref.survey_id)).toEqual([id(1), id(2)]);
    expect(manifests[0].manifest.records.v1_archive_state_events).toHaveLength(1);
    expect(manifests[7].manifest.records.media_assets).toEqual([]);
    expect((await verifyBytes(plan)).results[0]).toMatchObject({
      status: "NOT_RUN",
      reason: "external_fetch_not_run",
      observed_byte_size: null,
      observed_sha256: null,
    });
    const evidence = await run();
    expect(evidence.results[0]).toMatchObject({
      status: "MATCH",
      observed_byte_size: 13,
      observed_sha256: sha(bytes),
      retrieval_complete: true,
    });
    expect(evidence.results[0].source_inventory_digest_sha256).toBe(
      plan.source_inventory_digest_sha256,
    );
    expect(evidence).toMatchObject({
      atomic_metadata_and_bytes_snapshot: false,
      trusted_readiness: false,
      execution_mode: "synthetic",
    });
    expect(evidence.metadata_finished_at).not.toBe(evidence.finished_at);
  });
  it("classifies one changed byte and registered size mismatches only after full retrieval", async () => {
    const changed = bytes.slice();
    changed[0]++;
    expect(await result(response(changed))).toMatchObject({
      status: "MISMATCH",
      reason: "sha256_mismatch",
    });
    expect(await result(response(bytes.slice(1)))).toMatchObject({
      status: "MISMATCH",
      reason: "size_and_sha256_mismatch",
    });
    const capture = fixture();
    capture.sources.media_assets.rows[0].file_size_bytes = 14;
    capture.sources.storage_objects.rows[0].metadata = { size: 14 };
    expect(await result(response(), capture)).toMatchObject({
      status: "MISMATCH",
      reason: "size_mismatch",
    });
  });
  it("never fills absent expected SHA or size and keeps completed measured digests", async () => {
    const capture = fixture();
    capture.sources.media_assets.rows[0].checksum_sha256 = null;
    expect(await result(response(), capture)).toMatchObject({
      status: "UNVERIFIED",
      reason: "expected_sha256_missing",
      observed_sha256: sha(bytes),
    });
    capture.sources.media_assets.rows[0].checksum_sha256 = sha(bytes);
    capture.sources.media_assets.rows[0].file_size_bytes = null;
    expect(await result(response(), capture)).toMatchObject({
      status: "UNVERIFIED",
      reason: "expected_size_missing",
    });
    expect(capture.sources.media_assets.rows[0].file_size_bytes).toBeNull();
  });
  it.each([
    [404, "http_not_found"],
    [403, "http_forbidden"],
    [401, "http_forbidden"],
    [500, "http_failure"],
    [206, "partial_response"],
    [302, "redirect_rejected"],
  ])("classifies HTTP %s as %s without alleging corruption", async (status, reason) => {
    expect(await result(async () => new Response(bytes, { status: Number(status) }))).toMatchObject(
      { status: "UNVERIFIED", reason, retrieval_complete: false, observed_sha256: null },
    );
  });
  it.each([
    [{ "content-range": "bytes 0-12/100" }, "partial_response"],
    [{ "content-length": "14" }, "content_length_mismatch"],
    [{ "content-length": "12" }, "content_length_mismatch"],
    [{ "content-length": "bad" }, "content_length_invalid"],
    [{ "content-encoding": "gzip" }, "content_encoding_rejected"],
  ])("rejects incomplete or transformed responses %j", async (headers, reason) => {
    expect(
      await result(async () => new Response(bytes, { headers: headers as HeadersInit })),
    ).toMatchObject({ status: "UNVERIFIED", reason, observed_sha256: null });
  });
  it("distinguishes absent body, network error, mid-stream disconnect, early EOF and stalled reads", async () => {
    expect(await result(async () => new Response(null))).toMatchObject({
      reason: "body_missing",
      status: "UNVERIFIED",
    });
    expect(
      await result(async () => {
        throw new Error("secret GPS auth path canary");
      }),
    ).toMatchObject({ reason: "read_failure", status: "UNVERIFIED" });
    let calls = 0;
    expect(
      await result(
        async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                if (calls++) controller.error(new Error("private disconnect"));
                else controller.enqueue(bytes.slice(0, 3));
              },
            }),
          ),
      ),
    ).toMatchObject({
      status: "UNVERIFIED",
      reason: "read_failure",
      observed_byte_size: 3,
      observed_sha256: null,
    });
    expect(
      await result(
        async () => new Response(bytes.slice(0, 3), { headers: { "content-length": "13" } }),
      ),
    ).toMatchObject({ status: "UNVERIFIED", reason: "content_length_mismatch" });
    for (const transport of [
      async () => new Promise<Response>(() => {}),
      async () =>
        new Response(
          new ReadableStream({
            pull() {
              return new Promise(() => {});
            },
          }),
        ),
    ])
      expect((await run(transport, fixture(), 15)).results[0]).toMatchObject({
        status: "UNVERIFIED",
        reason: "timeout",
        observed_sha256: null,
      });
  });
  it("keeps supporting evidence distinct and preserves derivatives without trusting measured digests", async () => {
    const capture = fixture();
    capture.sources.media_assets.rows.push({
      ...capture.sources.media_assets.rows[0],
      id: id(22),
      media_role: "supporting_evidence",
      source_media_asset_id: id(21),
      storage_path: "private/evidence",
    });
    capture.sources.storage_objects.rows.push({
      id: id(32),
      bucket_id: "media",
      name: "private/evidence",
      metadata: { size: 13 },
    });
    capture.sources.media_derivatives.rows.push({
      media_asset_id: id(21),
      kind: "thumbnail",
      profile_version: 1,
      storage_path: "private/thumb",
      byte_size: 13,
      checksum_sha256: sha(bytes),
    });
    capture.sources.storage_objects.rows.push({
      id: id(33),
      bucket_id: "media",
      name: "private/thumb",
      metadata: { size: 13 },
    });
    const evidence = await run(response(), capture);
    expect(evidence.results).toHaveLength(3);
    expect(evidence.results.find((r) => r.media_id === id(22))).toMatchObject({
      media_role: "supporting_evidence",
      status: "MATCH",
    });
    expect(evidence.results.find((r) => r.object_class === "derivative")).toMatchObject({
      expected_sha256: null,
      observed_sha256: sha(bytes),
      status: "UNVERIFIED",
      reason: "expected_sha256_missing",
    });
    capture.sources.media_assets.rows[1].source_media_asset_id = id(98);
    expect(() => inputs(capture)).toThrow();
  });
  it.each(["pending_fetch", "stalled_body"] as const)(
    "stops new GETs after timeout with non-cooperative %s and retains every result",
    async (stage) => {
      const { plan } = inputs();
      const targets = Array.from({ length: 7 }, (_, n) => ({
        ...plan.targets[0],
        media_id: id(100 + n),
      }));
      let active = 0;
      let maximum = 0;
      let cancelled = 0;
      const release: (() => void)[] = [];
      const signals: AbortSignal[] = [];
      const transport = vi.fn<ByteTransport>(async (_, signal) => {
        signals.push(signal);
        maximum = Math.max(maximum, ++active);
        if (stage === "pending_fetch") {
          // No AbortSignal listener: the response arrives only after evidence
          // has returned. Its late body must still be cancelled, never hashed.
          return new Promise<Response>((resolve) =>
            release.push(() =>
              resolve(
                new Response(
                  new ReadableStream({
                    cancel() {
                      cancelled++;
                      active--;
                    },
                  }),
                ),
              ),
            ),
          );
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, 3));
            },
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              cancelled++;
              return new Promise<void>((resolve) =>
                release.push(() => {
                  active--;
                  resolve();
                }),
              );
            },
          }),
        );
      });
      const evidence = await verifyBytes({ ...plan, targets }, transport, {
        mode: "synthetic",
        timeoutMs: 20,
        concurrency: 2,
      });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(maximum).toBe(2);
      expect(active).toBe(2); // Neither ignored abort nor pending cancel frees a slot.
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(
        evidence.results
          .slice(0, 2)
          .every(
            (r) =>
              r.status === "UNVERIFIED" && r.reason === "timeout" && r.observed_sha256 === null,
          ),
      ).toBe(true);
      expect(
        evidence.results
          .slice(2)
          .every(
            (r) =>
              r.status === "NOT_RUN" &&
              r.reason === "batch_stopped_after_timeout" &&
              r.observed_byte_size === null,
          ),
      ).toBe(true);
      expect(evidence.results.map((r) => r.media_id)).toEqual(targets.map((t) => t.media_id));
      const saved = JSON.stringify(evidence);
      for (const finish of release) finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cancelled).toBe(2);
      expect(active).toBe(0);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(evidence)).toBe(saved);
    },
  );
  it("rejects altered manifest digest/content, index, missing or duplicate manifests and inventory tampering", () => {
    const { inventory, manifests, index } = inputs();
    const reject = (i: unknown, x: unknown, m: unknown[]) =>
      expect(() => prepareByteVerification(i, x, m)).toThrow();
    const altered = structuredClone(manifests);
    altered[0].manifest_digest_sha256 = "0".repeat(64);
    reject(inventory, index, altered);
    const content = structuredClone(manifests);
    content[0].manifest.records.media_assets = [];
    content[0].manifest_digest_sha256 = evidenceDigest(content[0].manifest);
    reject(inventory, index, content);
    reject(inventory, { ...index, format_version: 2 }, manifests);
    reject(inventory, index, manifests.slice(1));
    reject(inventory, index, [manifests[0], ...manifests.slice(0, 7)]);
    const changed = structuredClone(inventory);
    changed.sources.media_assets.rows[0].storage_path = "different";
    reject(changed, index, manifests);
  });
  it("streams 192 MiB in bounded chunks with bounded concurrency and hashes incrementally", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(7);
    const chunks = 3072;
    const digest = createHash("sha256");
    for (let n = 0; n < chunks; n++) digest.update(chunk);
    const { plan } = inputs();
    plan.targets[0].expected_byte_size = chunks * chunk.length;
    plan.targets[0].expected_sha256 = digest.digest("hex");
    let pulls = 0;
    let bufferedMax = 0;
    const evidence = await verifyBytes(
      plan,
      async () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                bufferedMax = Math.max(bufferedMax, 1 - (controller.desiredSize ?? 0));
                if (pulls++ < chunks) controller.enqueue(chunk);
                else controller.close();
              },
            },
            { highWaterMark: 1 },
          ),
        ),
      { mode: "synthetic" },
    );
    expect(evidence.results[0].status).toBe("MATCH");
    expect(pulls).toBe(chunks + 1);
    expect(bufferedMax).toBeLessThanOrEqual(1);
    expect(JSON.stringify(evidence).length).toBeLessThan(8000);
    const multiPlan = { ...plan, targets: Array.from({ length: 9 }, () => plan.targets[0]) };
    let active = 0;
    let maximum = 0;
    await verifyBytes(
      multiPlan,
      async () => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        return new Response(bytes);
      },
      { mode: "synthetic", concurrency: 2 },
    );
    expect(maximum).toBe(2);
    await expect(
      verifyBytes(plan, response(), { mode: "synthetic", concurrency: 5 }),
    ).rejects.toThrow();
  });
});

describe("CI loopback Storage transport", () => {
  it("rejects invalid buckets and dot-segment keys before any GET, preserving exact Unicode keys", async () => {
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(bytes));
    try {
      const transport = createLocalStorageTransport({
        origin: "http://127.0.0.1:55521",
        publishableKey: "synthetic",
        storageReadCredential: "synthetic",
        signal: new AbortController().signal,
      });
      const target = inputs().plan.targets[0];
      for (const bucket of ["", ".", "..", "media/other", "media\\other"])
        await expect(
          transport({ ...target, bucket }, new AbortController().signal),
        ).rejects.toThrow("m6_byte_key_rejected");
      for (const key of ["", ".", "..", "../x", "./x", "owner/../x", "owner/./x", "owner/.."])
        await expect(transport({ ...target, key }, new AbortController().signal)).rejects.toThrow(
          "m6_byte_key_rejected",
        );
      expect(fetcher).not.toHaveBeenCalled();
      for (const key of ["owner/派生 画像 e\u0301.webp", "owner/原本 A %2F +?#.png"])
        await transport({ ...target, key }, new AbortController().signal);
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual(
        ["owner/派生 画像 e\u0301.webp", "owner/原本 A %2F +?#.png"].map(
          (key) =>
            `http://127.0.0.1:55521/storage/v1/object/authenticated/media/${key.split("/").map(encodeURIComponent).join("/")}`,
        ),
      );
    } finally {
      fetcher.mockRestore();
    }
  });
  it("allows only the fixed local transport even outside CI and retains real digest comparison", async () => {
    const oldCI = process.env.CI;
    delete process.env.CI;
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(bytes));
    try {
      const transport = createLocalStorageTransport({
        origin: "http://127.0.0.1:55521",
        publishableKey: "synthetic",
        storageReadCredential: "synthetic",
        signal: new AbortController().signal,
      });
      const plan = inputs().plan;
      plan.targets = plan.targets.filter((t) => t.object_class === "original");
      const result = await verifyBytes(plan, transport, { mode: "storage" });
      expect(result.results.every((r) => String(r.status) === "MATCH")).toBe(true);
      expect(fetcher.mock.calls[0][0]).toBe(
        `http://127.0.0.1:55521/storage/v1/object/authenticated/media/${key.split("/").map(encodeURIComponent).join("/")}`,
      );
      expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "error", cache: "no-store" });
      await expect(
        verifyBytes(plan, (target, signal) => transport(target, signal), { mode: "storage" }),
      ).rejects.toThrow();
      fetcher.mockImplementation(async () => new Response(new Uint8Array(13).fill(43)));
      expect(
        (await verifyBytes(plan, transport, { mode: "storage" })).results.every(
          (r) => String(r.status) === "MISMATCH",
        ),
      ).toBe(true);
    } finally {
      fetcher.mockRestore();
      if (oldCI === undefined) delete process.env.CI;
      else process.env.CI = oldCI;
    }
  });
  it("rejects remote origins, URL overrides and missing local credentials", () => {
    const config = {
      origin: "http://127.0.0.1:55521",
      publishableKey: "synthetic",
      storageReadCredential: "synthetic",
      signal: new AbortController().signal,
    };
    for (const origin of [
      "https://example.invalid",
      "http://127.0.0.1:55521/path",
      "http://user:pass@127.0.0.1:55521",
      "http://127.0.0.1:55521?host=remote",
      "http://127.0.0.1",
    ])
      expect(() => createLocalStorageTransport({ ...config, origin })).toThrow();
    expect(() => createLocalStorageTransport({ ...config, storageReadCredential: "" })).toThrow();
  });
});

const root = process.cwd();
const privateRoot = path.join(root, ".m6-inventory");
const owned: string[] = [];
async function localInputs(capture = fixture()) {
  await mkdir(privateRoot, { recursive: true });
  const unique = randomUUID();
  const inventoryFile = path.join(privateRoot, `synthetic-${unique}.json`);
  const directory = path.join(privateRoot, `synthetic-${unique}`);
  const streamsFile = path.join(privateRoot, `streams-${unique}.json`);
  owned.push(inventoryFile, directory, streamsFile);
  const data = inputs(capture);
  await writePrivateJson(inventoryFile, data.inventory);
  await mkdir(directory);
  await writePrivateJson(path.join(directory, "index.json"), data.index);
  for (let n = 0; n < data.manifests.length; n++)
    await writePrivateJson(path.join(directory, `survey-${n + 1}.json`), data.manifests[n]);
  await writePrivateJson(streamsFile, {
    kind: "m6_c_synthetic_streams",
    format_version: 1,
    objects: [{ bucket: "media", key, byte_length: 13, repeat_byte: 42 }],
  });
  return { ...data, inventoryFile, directory, streamsFile };
}
const cli = (args: string[]) =>
  spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types",
      "tools/m6-byte-verify.mjs",
      ...args,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CI: "true",
        MEDIA_DELIVERY_STORAGE_KEY: "secret_canary",
        M6_INVENTORY_DATABASE_URL: "private_connection_canary",
      },
    },
  );
afterAll(async () => {
  for (const filename of owned) {
    // Every test-owned path must remain under the intended private workspace.
    if (path.dirname(filename) !== privateRoot) throw new Error("unsafe_test_cleanup");
    await rm(filename, { recursive: true, force: true });
  }
});

describe("private evidence files and offline operator CLI", () => {
  it("saves full evidence before publishing a digest-bound final index; refuses overwrite and partial saves", async () => {
    await mkdir(privateRoot, { recursive: true });
    const evidence = await run();
    const directory = path.join(privateRoot, `bytes-${evidence.run_id}`);
    owned.push(directory);
    await saveByteEvidence(root, evidence);
    const index = await readPrivateJson(root, path.join(directory, "index.json"));
    expect(index.evidence_digest_sha256).toBe(
      evidenceDigest(JSON.parse(await readFile(path.join(directory, "evidence.json"), "utf8"))),
    );
    await expect(saveByteEvidence(root, evidence)).rejects.toThrow();
    await expect(writePrivateJson(path.join(directory, "evidence.json"), {})).rejects.toThrow();
    for (const failAt of [1, 2]) {
      const broken = { ...evidence, run_id: randomUUID() };
      const brokenDir = path.join(privateRoot, `bytes-${broken.run_id}`);
      owned.push(brokenDir);
      let writes = 0;
      await expect(
        saveByteEvidence(root, broken, async (filename, data) => {
          if (++writes === failAt) {
            await writeFile(filename, "partial private canary");
            throw new Error("private disk failure");
          }
          await writePrivateJson(filename, data);
        }),
      ).rejects.toThrow();
      await expect(lstat(path.join(brokenDir, "index.json"))).rejects.toThrow();
    }
  });
  it("rejects input symlinks, directory junctions and outside paths", async () => {
    const data = await localInputs();
    const junction = path.join(privateRoot, `junction-${randomUUID()}`);
    owned.push(junction);
    await symlink(data.directory, junction, "junction");
    await expect(readPrivateJson(root, path.join(junction, "index.json"))).rejects.toThrow();
    const evidence = await run();
    const outputLink = path.join(privateRoot, `bytes-${evidence.run_id}`);
    owned.push(outputLink);
    await symlink(data.directory, outputLink, "junction");
    await expect(saveByteEvidence(root, evidence)).rejects.toThrow();
    if (process.platform !== "win32") {
      const symbolic = path.join(privateRoot, `symbolic-${randomUUID()}.json`);
      owned.push(symbolic);
      await symlink(data.inventoryFile, symbolic);
      await expect(readPrivateJson(root, symbolic)).rejects.toThrow();
    }
    await expect(readPrivateJson(root, "package.json")).rejects.toThrow();
    await expect(
      readPrivateJson(root, path.join(privateRoot, "..", "package.json")),
    ).rejects.toThrow();
  });
  it.each([8, 7])(
    "runs credential-free synthetic CLI with %s manifests, distinguishes NOT_RUN and suppresses secret output",
    async (count) => {
      const capture = fixture();
      if (count === 7) {
        capture.sources.surveys.rows[0].authz_version = 2;
        capture.targetSurveyIds = capture.targetSurveyIds.slice(1);
      }
      const data = await localInputs(capture);
      const before = new Set(await readdir(privateRoot));
      const args = ["--inventory", data.inventoryFile, "--manifests", data.directory];
      const success = cli([...args, "--synthetic", data.streamsFile]);
      expect(success.status, success.stderr).toBe(0);
      expect(success.stdout).toContain('"MATCH":1');
      const notRun = cli([...args, "--not-run"]);
      expect(notRun.status).toBe(2);
      expect(notRun.stdout).toContain('"NOT_RUN":1');
      const failures = [
        cli(["--storage-origin", "https://synthetic.supabase.co"]),
        cli([
          "--inventory",
          "private_input_path_canary",
          "--manifests",
          data.directory,
          "--not-run",
        ]),
      ];
      expect(failures.map((item) => item.status)).toEqual([1, 2]);
      const help = cli(["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("UNVERIFIED");
      await writeFile(path.join(data.directory, "survey-1.json"), "invalid_private_canary");
      failures.push(cli([...args, "--not-run"]));
      await rm(path.join(data.directory, "index.json"));
      failures.push(cli([...args, "--not-run"]));
      for (const item of [success, notRun, ...failures]) {
        expect(item.stdout + item.stderr).not.toMatch(
          /secret_canary|private_connection_canary|private_input_path_canary|invalid_private_canary|GPS|00000000|原本/,
        );
        expect(item.stdout + item.stderr).not.toContain(data.inventoryFile);
      }
      for (const name of await readdir(privateRoot)) {
        if (!before.has(name) && name.startsWith("bytes-"))
          owned.push(path.join(privateRoot, name));
      }
    },
    20_000,
  );
});
