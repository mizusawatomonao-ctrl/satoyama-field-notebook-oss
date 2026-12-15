import { describe, expect, it } from "vitest";
import {
  buildInventory,
  collectInventory,
  emptySources,
  inventorySummary,
  type Sources,
} from "./inventory";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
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
    archived_at: n === 7 ? "2026-10-01T00:00:00.123456+00:00" : null,
    ended_at: n < 3 ? null : "2026-10-01T00:00:00Z",
  }));
  sources.observations.rows = [
    {
      id: id(11),
      survey_id: id(2),
      archived_at: "2026-10-01T00:00:00Z",
      observed_at: "2026-09-27T01:00:00.123456+00:00",
    },
  ];
  sources.observation_survey_change_events.rows = [
    { id: id(21), observation_id: id(11), old_survey_id: id(1), new_survey_id: id(3) },
    { id: id(22), observation_id: id(11), old_survey_id: id(3), new_survey_id: id(2) },
  ];
  sources.observation_time_change_events.rows = [
    { id: id(23), observation_id: id(11), old_observed_at: "2026-09-11T00:00:00Z" },
  ];
  sources.survey_time_change_events.rows = [{ id: id(24), survey_id: id(1) }];
  sources.place_change_events.rows = [
    { id: id(25), observation_id: id(11), old_site_id: id(80), new_site_id: id(81) },
  ];
  sources.v1_archive_state_events.rows = [
    {
      id: id(26),
      entity_kind: "observation",
      survey_id: id(1),
      observation_id: id(11),
      old_archived_at: null,
      new_archived_at: "2026-10-01T00:00:00Z",
    },
    {
      id: id(27),
      entity_kind: "observation",
      survey_id: id(3),
      observation_id: id(11),
      old_archived_at: "2026-10-01T00:00:00Z",
      new_archived_at: null,
    },
    {
      id: id(28),
      entity_kind: "survey",
      survey_id: id(8),
      old_archived_at: null,
      new_archived_at: "2026-10-01T00:00:00Z",
    },
  ];
  sources.media_assets.rows = [
    {
      id: id(31),
      observation_id: id(11),
      media_role: "original",
      storage_bucket: "media",
      storage_path: "fixture/原本 A.jpg",
      file_size_bytes: "123",
      checksum_sha256: null,
      upload_status: "uploaded",
    },
    {
      id: id(32),
      observation_id: id(11),
      media_role: "supporting_evidence",
      source_media_asset_id: id(31),
      storage_bucket: "media",
      storage_path: "fixture/evidence.png",
      file_size_bytes: "12",
      checksum_sha256: "a".repeat(64),
      upload_status: "uploaded",
    },
  ];
  sources.media_derivatives.rows = [
    {
      media_asset_id: id(31),
      kind: "thumbnail",
      profile_version: 2,
      storage_path: "fixture/thumb.webp",
      byte_size: "10",
    },
  ];
  sources.protected_media_objects.rows = [
    {
      id: id(41),
      media_asset_id: id(31),
      object_class: "original",
      derivative_kind: null,
      profile_version: null,
    },
  ];
  sources.protected_media_object_keys.rows = [
    {
      id: id(42),
      protected_media_object_id: id(41),
      storage_bucket: "media",
      storage_path: "fixture/原本 A.jpg",
    },
  ];
  sources.storage_objects.rows = [
    { id: id(51), bucket_id: "media", name: "fixture/原本 A.jpg", metadata: { size: 123 } },
    { id: id(52), bucket_id: "media", name: "fixture/thumb.webp", metadata: { size: 10 } },
  ];
  return {
    sources,
    targetSurveyIds,
    storageBuckets: ["media"],
    startedAt: "2026-10-25T00:00:00Z",
    finishedAt: "2026-10-25T00:00:01Z",
  };
}
const reportFor = (capture = fixture()) =>
  buildInventory(capture, "synthetic-head", "synthetic-fixture");

describe("M6-A provisional metadata inventory", () => {
  it("keeps all eight Surveys, open/archive/no-Media rows, exact parent IDs and timestamps", () => {
    const capture = fixture();
    const before = structuredClone(capture);
    const report = reportFor(capture);
    expect(report.source.target_survey_ids).toEqual(Array.from({ length: 8 }, (_, n) => id(n + 1)));
    expect(report.counts).toMatchObject({ surveys: 8, observations: 1, media: 2, derivatives: 1 });
    expect(
      report.history_by_survey.find((survey) => survey.survey_id === id(8))?.events,
    ).toContainEqual({ table: "v1_archive_state_events", id: id(28) });
    const derivative = report.correspondence.find((key) => key.path === "fixture/thumb.webp")!;
    expect(derivative.references[0]).toMatchObject({
      media_id: id(31),
      observation_id: id(11),
      kind: "thumbnail",
      profile_version: 2,
    });
    expect(report.sources.media_assets.rows[1]).toMatchObject({
      media_role: "supporting_evidence",
      source_media_asset_id: id(31),
    });
    expect(capture).toEqual(before);
  });

  it("joins the same original and its M1 key without incorrectly classifying a collision", () => {
    const report = reportFor();
    const key = report.correspondence.find((key) => key.path === "fixture/原本 A.jpg")!;
    expect(key.classification).toBe("matched_metadata_only");
    expect(key.references.map((reference) => reference.type)).toEqual([
      "media_asset",
      "protected_key",
    ]);
    expect(key.bytes_verification).toBe("not_performed");
    expect(
      report.preservation_registry.find(
        (object) => object.media_id === id(31) && object.object_class === "original",
      )?.registration,
    ).toBe("recorded_only");
    expect(
      report.preservation_registry.find((object) => object.media_id === id(32))?.registration,
    ).toBe("object_not_recorded");
  });

  it("keeps multiple registered keys as alias candidates without asserting byte identity", () => {
    const capture = fixture();
    capture.sources.protected_media_object_keys.rows.push({
      id: id(43),
      protected_media_object_id: id(41),
      storage_bucket: "media",
      storage_path: "fixture/historical-key",
    });
    const report = reportFor(capture);
    expect(
      report.correspondence.find((key) => key.path === "fixture/原本 A.jpg")?.alias_candidates,
    ).toEqual([["media", "fixture/historical-key"]]);
    expect(
      report.correspondence.find((key) => key.path === "fixture/historical-key")?.classification,
    ).toBe("db_reference_missing_storage_metadata");
    expect(report.preservation_registry[0].keys).toHaveLength(2);
  });

  it("matches bucket/key strings exactly and labels alias candidates without merging them", () => {
    const capture = fixture();
    capture.sources.storage_objects.rows.push(
      { bucket_id: "other", name: "fixture/原本 A.jpg" },
      { bucket_id: "media", name: "fixture/%E5%8E%9F%E6%9C%AC%20A.jpg" },
      { bucket_id: "media", name: "fixture/原本 A.jpg " },
      { bucket_id: "media", name: "Fixture/原本 A.jpg" },
    );
    const keys = reportFor(capture).correspondence;
    expect(keys.find((key) => key.bucket === "other")?.classification).toBe(
      "storage_without_db_reference",
    );
    expect(keys.find((key) => key.path.startsWith("fixture/%"))).toMatchObject({
      classification: "storage_without_db_reference",
      provenance: "unknown",
      alias_candidates: [["media", "fixture/原本 A.jpg"]],
    });
    expect(keys.find((key) => key.path.endsWith(" "))?.classification).toBe(
      "storage_without_db_reference",
    );
    expect(keys.find((key) => key.path.startsWith("Fixture/"))?.classification).toBe(
      "storage_without_db_reference",
    );
    expect(keys.find((key) => key.path === "fixture/evidence.png")?.classification).toBe(
      "db_reference_missing_storage_metadata",
    );
  });

  it("distinguishes conflicting DB identities and duplicate Storage metadata", () => {
    const capture = fixture();
    capture.sources.media_assets.rows.push({ ...capture.sources.media_assets.rows[0], id: id(33) });
    capture.sources.storage_objects.rows.push({
      ...capture.sources.storage_objects.rows[1],
      id: id(53),
    });
    const report = reportFor(capture);
    expect(
      report.correspondence.filter((key) => key.classification === "duplicate_or_collision"),
    ).toHaveLength(2);
  });

  it("retains all cross-Survey move/time/place and archive/restore references at both endpoints", () => {
    const report = reportFor();
    for (const surveyId of [id(1), id(2), id(3)]) {
      const history = report.history_by_survey.find((history) => history.survey_id === surveyId)!;
      expect(history.observation_ids_including_history).toContain(id(11));
      expect(history.events).toEqual(
        expect.arrayContaining([
          { table: "observation_survey_change_events", id: id(21) },
          { table: "observation_survey_change_events", id: id(22) },
          { table: "observation_time_change_events", id: id(23) },
          { table: "place_change_events", id: id(25) },
          { table: "v1_archive_state_events", id: id(26) },
          { table: "v1_archive_state_events", id: id(27) },
        ]),
      );
    }
    expect(report.sources.v1_archive_state_events.rows[1].new_archived_at).toBeNull();
  });

  it("treats NULL checksum as unrecorded and metadata size drift as a finding; no bytes are verified", () => {
    const capture = fixture();
    capture.sources.storage_objects.rows[0].metadata = { size: 124 };
    const report = reportFor(capture);
    expect(report.issues).toContainEqual({ kind: "db_checksum_unrecorded", reference: id(31) });
    expect(report.issues.some((issue) => issue.kind === "registered_metadata_size_mismatch")).toBe(
      true,
    );
    expect(report.not_verified).toContain("original_bytes_and_sha256");
    expect(report).not.toHaveProperty("success");
  });

  it.each([
    "storage_objects",
    "media_assets",
    "media_derivatives",
    "protected_media_objects",
    "protected_media_object_keys",
  ] as const)("never turns failed %s collection into a match or a proven orphan", (table) => {
    const capture = fixture();
    capture.sources[table] = { state: "unavailable", rows: [], reason: "sqlstate_42501" };
    const report = reportFor(capture);
    expect(report.correspondence.every((key) => key.classification === "unconfirmed")).toBe(true);
    expect(inventorySummary(report).unavailable_sources).toBe(1);
    if (table === "storage_objects") expect(report.counts.storage_objects).toBeNull();
    if (table === "media_assets") expect(report.counts.media).toBeNull();
  });

  it("keeps 403 synthetic Storage metadata rows with unknown provenance and no deletion disposition", () => {
    const capture = fixture();
    capture.sources.storage_objects.rows = Array.from({ length: 403 }, (_, n) => ({
      bucket_id: "media",
      name: `synthetic/${n}`,
    }));
    const report = reportFor(capture);
    expect(report.counts.storage_objects).toBe(403);
    expect(report.correspondence.filter((key) => key.provenance === "unknown")).toHaveLength(403);
    expect(JSON.stringify(report)).not.toMatch(/delete_candidate|trusted_manifest"\s*:/);
  });

  it("logs only fixed labels and counts even when private fields contain secrets", () => {
    const capture = fixture();
    capture.sources.audit_events.rows.push({
      reason: "synthetic-private-audit-secret",
      actor_auth_subject: "synthetic-auth-secret",
      gps_latitude: 35.123,
    });
    const report = buildInventory(
      capture,
      "synthetic-head",
      "postgres://synthetic-credential-secret",
    );
    const summary = JSON.stringify(inventorySummary(report));
    expect(summary).not.toMatch(/secret|storage_path|fixture\/|35\.123|actor_auth/);
    expect(summary).toContain('"bytes_verification":"not_performed"');
  });
});

describe("M6-A collector boundary", () => {
  function reader(failTable?: keyof Sources) {
    const data = fixture();
    const calls: { sql: string; values?: unknown[] }[] = [];
    const db = {
      async query(sql: string, values?: unknown[]) {
        calls.push({ sql, values });
        const name = /FROM (public|private|storage)\.(\w+) t WHERE/.exec(sql);
        const table = (name?.[1] === "storage" ? "storage_objects" : name?.[2]) as
          keyof Sources | undefined;
        if (table === failTable && table)
          throw Object.assign(new Error("synthetic-private-error-key"), { code: "42501" });
        return {
          rows: table
            ? data.sources[table].rows.map((row) => ({ data: structuredClone(row) }))
            : [],
        };
      },
    };
    return { db, calls, data };
  }
  it("uses only SELECT/transaction controls, a repeatable read-only snapshot and rollback", async () => {
    const { db, calls, data } = reader();
    const before = structuredClone(data);
    const capture = await collectInventory(db);
    expect(capture.targetSurveyIds).toHaveLength(8);
    expect(calls[0].sql).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(calls[1].sql).toBe("SET LOCAL row_security = off");
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(
      calls.every(({ sql }) =>
        /^(SELECT|BEGIN|SET LOCAL|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK)/.test(sql),
      ),
    ).toBe(true);
    expect(calls.map((call) => call.sql).join(" ")).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|CREATE|ALTER|FOR SHARE)\b/i,
    );
    expect(calls.find((call) => call.sql.includes("t.authz_version = 1"))?.sql).not.toMatch(
      /archived_at|ended_at|media_assets/,
    );
    expect(calls.find((call) => call.sql.includes("FROM storage.objects t"))?.values?.[0]).toEqual([
      "media",
    ]);
    expect(calls.find((call) => call.sql.includes("old_survey_id = ANY"))?.values?.[0]).toEqual(
      data.targetSurveyIds,
    );
    expect(
      calls.find((call) => call.sql.includes("FROM public.place_change_events t"))?.values?.[1],
    ).toEqual([id(11)]);
    expect(data).toEqual(before);
  });
  it("records permission failures, recovers the read-only transaction, and preserves uncertainty", async () => {
    const { db, calls } = reader("storage_objects");
    const capture = await collectInventory(db);
    expect(capture.sources.storage_objects).toEqual({
      state: "unavailable",
      rows: [],
      reason: "sqlstate_42501",
    });
    expect(calls.some((call) => call.sql === "ROLLBACK TO SAVEPOINT inventory_read")).toBe(true);
    expect(capture.sources.participants.state).toBe("read");
    const report = reportFor(capture);
    expect(report.counts.storage_objects).toBeNull();
    expect(report.correspondence.every((key) => key.classification === "unconfirmed")).toBe(true);
    expect(JSON.stringify(report)).not.toContain("synthetic-private-error-key");
  });
  it("marks unavailable dependent collections explicitly rather than inventing empty results", async () => {
    const { db } = reader("surveys");
    const report = reportFor(await collectInventory(db));
    expect(report.counts.surveys).toBeNull();
    expect(report.counts.observations).toBeNull();
    expect(report.sources.observations.state).toBe("not_attempted");
    expect(report.sources.surveys).toEqual({
      state: "unavailable",
      rows: [],
      reason: "sqlstate_42501",
    });
    expect(inventorySummary(report).unavailable_sources).toBeGreaterThan(0);
  });
});
