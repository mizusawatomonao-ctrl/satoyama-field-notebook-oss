import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildInventory, emptySources } from "./inventory";
import { buildProvisionalManifests, canonicalManifest } from "./manifest";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const time = (n: number) => `2026-10-01T00:00:0${n}.123456+00:00`;
function fixture() {
  const sources = emptySources();
  for (const source of Object.values(sources)) {
    source.state = "read";
    delete source.reason;
  }
  const targetSurveyIds = Array.from({ length: 8 }, (_, n) => id(n + 1));
  sources.surveys.rows = targetSurveyIds.map((surveyId, n) => ({
    id: surveyId,
    authz_version: 1,
    started_at: time(0),
    ended_at: n < 3 ? null : time(6),
    archived_at: n === 7 ? time(5) : null,
    site_id: null,
    location_id: null,
    program_id: null,
  }));
  sources.observations.rows = [
    {
      id: id(11),
      survey_id: id(2),
      observed_at: time(4),
      observed_at_source: "unknown",
      archived_at: time(5),
      location_id: null,
    },
  ];
  sources.observation_survey_change_events.rows = [
    {
      id: id(21),
      observation_id: id(11),
      old_survey_id: id(1),
      new_survey_id: id(3),
      changed_at: time(1),
      reason: "private correction",
    },
    {
      id: id(22),
      observation_id: id(11),
      old_survey_id: id(3),
      new_survey_id: id(2),
      changed_at: time(2),
      reason: "private correction",
    },
  ];
  sources.observation_time_change_events.rows = [
    {
      id: id(23),
      observation_id: id(11),
      old_observed_at: time(0),
      new_observed_at: time(4),
      old_source: "unknown",
      new_source: "unknown",
      changed_at: time(3),
    },
  ];
  sources.v1_archive_state_events.rows = [
    {
      id: id(24),
      survey_id: id(2),
      observation_id: id(11),
      entity_kind: "observation",
      old_archived_at: null,
      new_archived_at: time(5),
      changed_at: time(5),
    },
  ];
  sources.media_assets.rows = [
    {
      id: id(31),
      observation_id: id(11),
      source_media_asset_id: null,
      owner_id: id(90),
      media_role: "original",
      storage_bucket: "media",
      storage_path: "private/原本 e\u0301 A.jpg",
      file_size_bytes: "123",
      checksum_sha256: null,
      upload_status: "uploaded",
    },
  ];
  sources.media_derivatives.rows = [
    {
      media_asset_id: id(31),
      kind: "thumbnail",
      profile_version: 1,
      storage_path: "private/thumb.webp",
      byte_size: "10",
    },
  ];
  sources.media_metadata_extractions.rows = [
    { id: id(41), media_asset_id: id(31), raw_tags: { private: "GPS canary" } },
  ];
  sources.storage_objects.rows = [
    {
      id: id(51),
      bucket_id: "media",
      name: sources.media_assets.rows[0].storage_path,
      metadata: { size: 123 },
    },
    { id: id(52), bucket_id: "media", name: "private/thumb.webp", metadata: { size: 10 } },
  ];
  return {
    sources,
    targetSurveyIds,
    storageBuckets: ["media"],
    startedAt: time(6),
    finishedAt: time(7),
  };
}
const reportFor = (capture = fixture()) =>
  buildInventory(capture, "synthetic-head", "private-label");
const generate = (capture = fixture()) => buildProvisionalManifests(reportFor(capture));
const reject = (input: unknown) =>
  expect(() => buildProvisionalManifests(input)).toThrow("m6_manifest_input_rejected");

describe("M6-B offline provisional manifests", () => {
  it("rejects missing child/history parent columns and malformed first old timestamp", () => {
    for (const [table, column] of [
      ["media_metadata_extractions", "media_asset_id"],
      ["observation_survey_change_events", "old_survey_id"],
    ] as const) {
      const capture = fixture();
      delete capture.sources[table].rows[0][column];
      reject(reportFor(capture));
      capture.sources[table].rows[0][column] = null;
      reject(reportFor(capture));
    }
    const capture = fixture();
    capture.sources.observation_time_change_events.rows[0].old_observed_at =
      "invalid-private-timestamp";
    reject(reportFor(capture));
  });
  it("retains valid place/time corrections, archive/restore and empty M1 without inventing readiness", () => {
    const capture = fixture();
    const s = capture.sources;
    s.sites.rows = [{ id: id(60) }, { id: id(61) }];
    s.locations.rows = [
      { id: id(62), site_id: id(60) },
      { id: id(63), site_id: id(61) },
    ];
    s.observations.rows[0].location_id = id(63);
    // The Site snapshot belongs to the Survey, and may differ from the Location.
    s.place_change_events.rows = [
      {
        id: id(64),
        entity_type: "observation",
        observation_id: id(11),
        survey_id: null,
        old_site_id: id(60),
        new_site_id: id(60),
        old_location_id: id(62),
        new_location_id: id(63),
        changed_at: time(3),
      },
    ];
    s.survey_time_change_events.rows = [
      {
        id: id(65),
        survey_id: id(4),
        old_started_at: "2026-09-30T23:00:00Z",
        new_started_at: time(0),
        old_ended_at: time(5),
        new_ended_at: time(6),
        changed_at: time(4),
      },
    ];
    s.v1_archive_state_events.rows.push({
      id: id(66),
      survey_id: id(2),
      observation_id: id(11),
      entity_kind: "observation",
      old_archived_at: time(5),
      new_archived_at: null,
      changed_at: time(6),
    });
    s.observations.rows[0].archived_at = null;
    const results = generate(capture);
    expect(results[0].manifest.records.place_change_events).toEqual(s.place_change_events.rows);
    expect(results[0].manifest.records.v1_archive_state_events).toHaveLength(2);
    expect(results[3].manifest.records.survey_time_change_events).toHaveLength(1);
    expect(results[0].manifest.records.protected_media_objects).toEqual([]);
    expect(results[0].manifest.not_verified).toContain("trusted_manifest_and_readiness");
    s.place_change_events.rows[0].new_location_id = id(62);
    reject(reportFor(capture));
  });

  it("keeps recorded M1 exact keys as metadata, with bytes still not_verified", () => {
    const capture = fixture();
    capture.sources.protected_media_objects.rows = [
      {
        id: id(70),
        media_asset_id: id(31),
        object_class: "original",
        derivative_kind: null,
        profile_version: null,
      },
    ];
    capture.sources.protected_media_object_keys.rows = [
      {
        id: id(71),
        protected_media_object_id: id(70),
        storage_bucket: "media",
        storage_path: capture.sources.media_assets.rows[0].storage_path,
      },
    ];
    const result = buildProvisionalManifests(JSON.parse(JSON.stringify(reportFor(capture))))[0];
    expect(result.manifest.records.protected_media_object_keys?.[0].id).toBe(id(71));
    expect(result.manifest.original_bytes_verification).toBe("not_verified");
  });
  it("keeps all eight including open, archive and Media-less Surveys; cross-history at all endpoints", () => {
    const results = generate();
    expect(results.map((r) => r.manifest.target.survey_id)).toEqual(fixture().targetSurveyIds);
    for (const number of [1, 2, 3]) {
      const manifest = results[number - 1].manifest;
      expect(manifest.records.observations?.map((o) => o.id)).toEqual([id(11)]);
      expect(manifest.records.observation_survey_change_events).toHaveLength(2);
      expect(manifest.records.v1_archive_state_events).toHaveLength(1);
      expect(manifest.records.media_assets?.map((m) => m.id)).toEqual([id(31)]);
      expect(manifest.records.media_metadata_extractions?.map((m) => m.id)).toEqual([id(41)]);
      expect(manifest.original_bytes_verification).toBe("not_verified");
      expect(manifest.storage[0].classification).toBe("matched_metadata_only");
    }
    expect(results[7].manifest.records.surveys?.[0].archived_at).toBe(time(5));
    expect(results[7].manifest.records.media_assets).toEqual([]);
    expect(results[0].manifest.records.surveys?.[0].ended_at).toBeNull();
    const keys = results[0].manifest.storage.map((s) => [s.bucket, s.path]);
    expect(keys).toContainEqual(["media", "private/原本 e\u0301 A.jpg"]);
    expect(canonicalManifest(results)).toContain(".123456+00:00");
  });

  it("generates the next seven manifests after cutover and retains v2/S0 cross-history context", () => {
    const capture = fixture();
    capture.sources.surveys.rows[0].authz_version = 2;
    capture.targetSurveyIds = capture.targetSurveyIds.slice(1);
    const before = structuredClone(capture);
    const report = reportFor(capture);
    expect(report.source.expected_survey_count).toBe(7);
    const manifests = buildProvisionalManifests(report);
    expect(manifests).toHaveLength(7);
    const next = manifests.find((m) => m.manifest.target.survey_id === id(2))!.manifest;
    expect(next.records.observation_survey_change_events).toEqual(
      expect.arrayContaining(capture.sources.observation_survey_change_events.rows),
    );
    expect(next.records.v1_archive_state_events).toEqual(
      capture.sources.v1_archive_state_events.rows,
    );
    expect(next.inventory_context.surveys.rows).toContainEqual(capture.sources.surveys.rows[0]);
    expect(capture).toEqual(before);
    const staleCount = structuredClone(report);
    staleCount.source.expected_survey_count = 8;
    expect(() => buildProvisionalManifests(staleCount)).toThrow();
    const omittedV1 = structuredClone(report);
    omittedV1.source.target_survey_ids.pop();
    omittedV1.source.expected_survey_count--;
    expect(() => buildProvisionalManifests(omittedV1)).toThrow();
  });

  it("is reproducible across repeated calls, source order, target order and object property order", () => {
    const capture = fixture();
    const first = generate(capture);
    capture.targetSurveyIds.reverse();
    for (const source of Object.values(capture.sources))
      source.rows = source.rows
        .reverse()
        .map((r) => Object.fromEntries(Object.entries(r).reverse()));
    expect(generate(capture)).toEqual(first);
    expect(generate()).toEqual(first);
    for (const result of first)
      expect(result.manifest_digest_sha256).toBe(
        createHash("sha256").update(canonicalManifest(result.manifest), "utf8").digest("hex"),
      );
    expect(canonicalManifest({ z: [2, 1], a: "é" })).toBe('{"a":"é","z":[2,1]}');
    expect(() => canonicalManifest({ bad: undefined })).toThrow();
    expect(() => canonicalManifest(Infinity)).toThrow();
  });

  it.each(["parent", "history", "key", "bucket", "id", "microseconds"])(
    "changes digest when %s changes without losing consistency",
    (change) => {
      const capture = fixture();
      const before = generate(capture)[0].manifest_digest_sha256;
      if (change === "parent") {
        capture.sources.observations.rows[0].survey_id = id(4);
        capture.sources.observation_survey_change_events.rows[1].new_survey_id = id(4);
        capture.sources.v1_archive_state_events.rows[0].survey_id = id(4);
      }
      if (change === "history")
        capture.sources.observation_survey_change_events.rows[0].reason = "changed private reason";
      if (change === "key") {
        capture.sources.media_assets.rows[0].storage_path = "private/原本 é A.jpg";
        capture.sources.storage_objects.rows[0].name = "private/原本 é A.jpg";
      }
      if (change === "bucket") {
        capture.sources.media_assets.rows[0].storage_bucket = "exact-bucket";
        capture.sources.storage_objects.rows.forEach((r) => (r.bucket_id = "exact-bucket"));
        capture.storageBuckets.push("exact-bucket");
      }
      if (change === "id") capture.sources.media_metadata_extractions.rows[0].id = id(42);
      if (change === "microseconds")
        capture.sources.observation_survey_change_events.rows[0].changed_at =
          "2026-10-01T00:00:01.123457+00:00";
      expect(generate(capture)[0].manifest_digest_sha256).not.toBe(before);
    },
  );

  it.each([
    "source",
    "table",
    "version",
    "target",
    "counts",
    "derived",
    "issues",
    "timestamp",
    "shape",
  ])("rejects incomplete or inconsistent %s", (change) => {
    const report = reportFor();
    if (change === "source") report.sources.observations.state = "unavailable";
    if (change === "table") delete (report.sources as Partial<typeof report.sources>).audit_events;
    if (change === "version") report.format_version = 2;
    if (change === "target") report.source.target_survey_ids.pop();
    if (change === "counts") report.counts.media = 999;
    if (change === "derived") report.correspondence = [];
    if (change === "issues") report.issues.push({ kind: "collection_failed" });
    if (change === "timestamp") report.acquired_at = time(8);
    if (change === "shape") delete report.sources.media_assets.rows[0].storage_path;
    reject(report);
  });

  it.each([
    "duplicate_id",
    "duplicate_composite",
    "duplicate_key",
    "missing_key",
    "unknown_key",
    "alias",
    "missing_observation",
    "missing_survey",
    "missing_derivative_parent",
    "missing_extraction_parent",
    "missing_place",
    "cycle",
    "move_gap",
    "move_tail",
    "archive_parent",
    "archive_tail",
    "time_tail",
    "ambiguous_history",
  ])("fails closed on %s", (change) => {
    const capture = fixture();
    const s = capture.sources;
    if (change === "duplicate_id") s.observations.rows.push({ ...s.observations.rows[0] });
    if (change === "duplicate_composite")
      s.media_derivatives.rows.push({ ...s.media_derivatives.rows[0] });
    if (change === "duplicate_key")
      s.storage_objects.rows.push({ ...s.storage_objects.rows[0], id: id(53) });
    if (change === "missing_key") s.storage_objects.rows.pop();
    if (change === "unknown_key")
      s.storage_objects.rows.push({ id: id(53), bucket_id: "media", name: "unknown" });
    if (change === "alias")
      s.storage_objects.rows.push({ id: id(53), bucket_id: "media", name: "private/原本 é A.jpg" });
    if (change === "missing_observation") s.observations.rows = [];
    if (change === "missing_survey") s.observations.rows[0].survey_id = id(99);
    if (change === "missing_derivative_parent") s.media_derivatives.rows[0].media_asset_id = id(99);
    if (change === "missing_extraction_parent")
      s.media_metadata_extractions.rows[0].media_asset_id = id(99);
    if (change === "missing_place") s.surveys.rows[0].site_id = id(99);
    if (change === "cycle") s.media_assets.rows[0].source_media_asset_id = id(31);
    if (change === "move_gap") s.observation_survey_change_events.rows[1].old_survey_id = id(4);
    if (change === "move_tail") s.observations.rows[0].survey_id = id(4);
    if (change === "archive_parent") s.v1_archive_state_events.rows[0].survey_id = id(1);
    if (change === "archive_tail") s.observations.rows[0].archived_at = null;
    if (change === "time_tail") s.observations.rows[0].observed_at = time(6);
    if (change === "ambiguous_history")
      s.observation_survey_change_events.rows[1].changed_at = time(1);
    reject(reportFor(capture));
  });
});

const directory = path.resolve(".m6-inventory");
const inputs: string[] = [];
const outputs: string[] = [];
afterAll(async () => {
  // Only test-created files/directories, checked within the fixed ignored root.
  for (const filename of [...inputs, ...outputs]) {
    if (path.dirname(filename) !== directory) throw new Error("unsafe_test_cleanup");
    await rm(filename, { recursive: true, force: true });
  }
});
async function runCli(content: unknown, env: Record<string, string> = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, `synthetic-${randomUUID()}.json`);
  inputs.push(filename);
  await writeFile(filename, JSON.stringify(content), { mode: 0o600 });
  const before = await readdir(directory);
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types",
      "tools/m6-manifest.mjs",
      "--inventory",
      filename,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        CI: "",
        M6_INVENTORY_DATABASE_URL: "postgresql://private-canary:secret-canary@invalid.invalid/db",
        ...env,
      },
    },
  );
  const created = (await readdir(directory))
    // Other operator slices also run concurrently in this ignored directory.
    .filter((f) => f.startsWith("manifests-") && !before.includes(f))
    .map((f) => path.join(directory, f));
  outputs.push(...created);
  return { result, created, filename };
}

describe("M6-B private offline CLI", () => {
  it.each([8, 7])(
    "saves %s current v1 manifests, index last, and leaves input intact with private logs",
    async (count) => {
      const capture = fixture();
      if (count === 7) {
        capture.sources.surveys.rows[0].authz_version = 2;
        capture.targetSurveyIds = capture.targetSurveyIds.slice(1);
      }
      const report = reportFor(capture);
      const { result, created, filename } = await runCli(report);
      expect(result.status).toBe(0);
      expect(created).toHaveLength(1);
      expect(await readFile(filename, "utf8")).toBe(JSON.stringify(report));
      expect(await readdir(created[0])).toHaveLength(count + 1);
      expect(result.stdout).toContain(`saved ${count} provisional manifests`);
      const index = JSON.parse(await readFile(path.join(created[0], "index.json"), "utf8"));
      expect(index.manifests).toHaveLength(count);
      for (const item of index.manifests) {
        const output = JSON.parse(await readFile(path.join(created[0], item.file), "utf8"));
        expect(output.manifest_digest_sha256).toBe(item.manifest_digest_sha256);
        expect(output.manifest.original_bytes_verification).toBe("not_verified");
      }
      const logs = result.stdout + result.stderr;
      for (const secret of [
        id(1),
        "private-label",
        "private correction",
        "GPS canary",
        "secret-canary",
        "private/",
        filename,
      ])
        expect(logs).not.toContain(secret);
      expect(spawnSync("git", ["check-ignore", path.join(created[0], "index.json")]).status).toBe(
        0,
      );
      if (process.platform !== "win32") {
        expect((await lstat(created[0])).mode & 0o777).toBe(0o700);
        expect((await lstat(path.join(created[0], "index.json"))).mode & 0o777).toBe(0o600);
      }
    },
  );

  it("rejects invalid input and CI before output, with fixed errors only", async () => {
    const { result, created } = await runCli({ secret: "private-canary" });
    expect(result.status).toBe(2);
    expect(created).toEqual([]);
    expect(result.stderr).not.toContain("private-canary");
    const ci = await runCli(reportFor(), { CI: "true" });
    expect(ci.result.status).toBe(1);
    expect(ci.created).toEqual([]);
    expect(ci.result.stderr).not.toContain("secret-canary");
  });

  it("contains no DB/Storage write or network client path", async () => {
    const cli = await readFile("tools/m6-manifest.mjs", "utf8");
    const lib = await readFile("src/lib/m6-inventory/manifest.ts", "utf8");
    expect(cli + lib).not.toMatch(
      /collectInventory|new\s+pg\.|\.query\(|fetch\(|createClient\(|process\.env\.(?:DATABASE_URL|M6_INVENTORY_DATABASE_URL)/,
    );
    expect(cli).not.toMatch(/from\s+["'](?:pg|https?|@supabase)/);
  });

  it.skipIf(process.platform === "win32")("refuses symlink input", async () => {
    const { filename } = await runCli(reportFor(), { CI: "true" });
    const link = path.join(directory, `synthetic-${randomUUID()}.json`);
    inputs.push(link);
    await symlink(filename, link);
    await chmod(filename, 0o600);
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "tools/m6-manifest.mjs", "--inventory", link],
      { encoding: "utf8", env: { ...process.env, CI: "" } },
    );
    expect(result.status).toBe(1);
  });
});
