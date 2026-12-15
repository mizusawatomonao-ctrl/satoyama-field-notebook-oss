// Operator-only, offline M6-B. No database, Storage client or application imports.
import { createHash } from "node:crypto";
import { z } from "zod";
import { buildInventory, tables, type Row, type Sources } from "./inventory.ts";

function requireIntegrity(value: unknown): asserts value {
  // Never put input values, IDs, paths or parser diagnostics in an error.
  if (!value) throw new Error("m6_manifest_input_rejected");
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** v1: JSON primitives; UTF-16 object-key ordering; array order retained; UTF-8.
 * No Unicode/path/time normalization and no whitespace or trailing newline.
 * This is a versioned local format, not a claim of RFC 8785 conformance.
 */
export function canonicalManifest(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number") {
    requireIntegrity(Number.isFinite(value));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalManifest).join(",")}]`;
  requireIntegrity(value && typeof value === "object");
  requireIntegrity(Object.getPrototypeOf(value) === Object.prototype);
  return `{${Object.keys(value)
    .sort(compare)
    .map((key) => `${JSON.stringify(key)}:${canonicalManifest((value as Row)[key])}`)
    .join(",")}}`;
}

const digest = (value: unknown) =>
  createHash("sha256").update(canonicalManifest(value), "utf8").digest("hex");
const ordered = <T>(rows: T[]): T[] =>
  [...rows].sort((a, b) => compare(canonicalManifest(a), canonicalManifest(b)));
// M6-A derived collections are sets (including nested event/key references).
function setCanonical(value: unknown): string {
  if (Array.isArray(value)) return canonicalManifest(value.map(setCanonical).sort(compare));
  if (value && typeof value === "object")
    return canonicalManifest(
      Object.fromEntries(Object.entries(value).map(([key, item]) => [key, setCanonical(item)])),
    );
  return canonicalManifest(value);
}

const text = z.string().min(1);
const uuid = z.uuid();
const nullableId = uuid.nullable();
const row = z.record(z.string(), z.unknown());
const envelope = z.object({
  kind: z.literal("m6_a_provisional_inventory"),
  format_version: z.literal(1),
  acquired_at: text,
  finished_at: text,
  repository_head: text,
  source: z.object({
    label: text,
    method: z.literal("postgres_select_read_only_snapshot"),
    scope: z.literal("all_v1_surveys_with_current_and_historical_descendants"),
    target_survey_ids: z.array(uuid),
    expected_survey_count: z.number().int().nonnegative(),
    complete_storage_buckets: z.array(text).min(1),
    additional_storage_scope: z.literal("exact_db_references_outside_complete_buckets"),
    contextual_db_references: z.literal(
      "all_media_references_in_complete_buckets_and_recorded_evidence_parents",
    ),
  }),
  sources: z.record(z.string(), z.object({ state: z.literal("read"), rows: z.array(row) })),
  counts: row,
  correspondence: z.array(row),
  preservation_registry: z.array(row),
  history_by_survey: z.array(row),
  issues: z.array(z.object({ kind: text }).passthrough()),
  not_verified: z.array(text),
});
const histories = [
  "observation_survey_change_events",
  "observation_time_change_events",
  "survey_time_change_events",
  "place_change_events",
  "v1_archive_state_events",
  "session_lifecycle_events",
] as const;

/** Compare timestamptz instants without losing PostgreSQL microseconds. */
function instant(value: unknown): bigint {
  requireIntegrity(typeof value === "string");
  const match = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/.exec(
    value,
  );
  requireIntegrity(match);
  const milliseconds = Date.parse(match[1] + match[3]);
  requireIntegrity(Number.isFinite(milliseconds));
  return BigInt(milliseconds) * BigInt(1000) + BigInt((match[2] ?? "").padEnd(6, "0"));
}

const primaryColumns: Partial<Record<(typeof tables)[number], string[]>> = {
  media_derivatives: ["media_asset_id", "kind", "profile_version"],
  media_creator_attributions: ["media_asset_id"],
  session_memberships: ["survey_id", "participant_id"],
  site_roles: ["site_id", "participant_id"],
};

function validateRelations(sources: Sources) {
  const rows = (table: keyof Sources) => sources[table].rows;
  const find = (table: keyof Sources, id: unknown) => rows(table).find((r) => r.id === id);
  const shape = (table: keyof Sources, schema: z.ZodType) => {
    for (const item of rows(table)) requireIntegrity(schema.safeParse(item).success);
  };
  for (const table of tables) {
    const columns = primaryColumns[table] ?? ["id"];
    const keys = rows(table).map((item) => {
      for (const column of columns) {
        requireIntegrity(item[column] !== undefined && item[column] !== null);
        if (column === "id" || column.endsWith("_id"))
          requireIntegrity(uuid.safeParse(item[column]).success);
      }
      return canonicalManifest(columns.map((column) => item[column]));
    });
    requireIntegrity(new Set(keys).size === keys.length);
  }
  shape(
    "surveys",
    z.object({
      id: uuid,
      authz_version: z.union([z.literal(1), z.literal(2)]),
      started_at: text,
      ended_at: text.nullable(),
      archived_at: text.nullable(),
      site_id: nullableId,
      location_id: nullableId,
      program_id: nullableId,
    }),
  );
  shape(
    "observations",
    z.object({
      id: uuid,
      survey_id: uuid,
      observed_at: text,
      observed_at_source: text,
      archived_at: text.nullable(),
      location_id: nullableId,
    }),
  );
  shape(
    "media_assets",
    z.object({
      id: uuid,
      observation_id: uuid,
      owner_id: uuid,
      media_role: z.enum(["original", "supporting_evidence"]),
      source_media_asset_id: nullableId,
      storage_bucket: text,
      storage_path: text,
      checksum_sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
      upload_status: z.literal("uploaded"),
    }),
  );
  shape(
    "media_derivatives",
    z.object({
      media_asset_id: uuid,
      kind: text,
      profile_version: z.number().int().positive(),
      storage_path: text,
    }),
  );
  shape("storage_objects", z.object({ id: uuid, bucket_id: text, name: text }));
  for (const table of [
    "media_metadata_extractions",
    "media_creator_attributions",
    "protected_media_objects",
  ] as const)
    shape(table, z.object({ media_asset_id: uuid }));
  shape(
    "protected_media_object_keys",
    z.object({ protected_media_object_id: uuid, storage_bucket: text, storage_path: text }),
  );
  shape(
    "observation_survey_change_events",
    z.object({ observation_id: uuid, old_survey_id: uuid, new_survey_id: uuid }),
  );
  shape(
    "observation_time_change_events",
    z.object({
      observation_id: uuid,
      old_observed_at: text,
      new_observed_at: text,
      old_source: text,
      new_source: text,
    }),
  );
  shape(
    "survey_time_change_events",
    z.object({
      survey_id: uuid,
      old_started_at: text,
      new_started_at: text,
      old_ended_at: text,
      new_ended_at: text,
    }),
  );
  shape(
    "place_change_events",
    z.object({
      survey_id: nullableId,
      observation_id: nullableId,
      old_site_id: nullableId,
      new_site_id: nullableId,
      old_location_id: nullableId,
      new_location_id: nullableId,
    }),
  );
  shape(
    "v1_archive_state_events",
    z.object({
      survey_id: uuid,
      observation_id: nullableId,
      old_archived_at: text.nullable(),
      new_archived_at: text.nullable(),
    }),
  );
  for (const entity of [...rows("surveys"), ...rows("observations")]) {
    for (const column of ["started_at", "ended_at", "observed_at", "archived_at"]) {
      if (entity[column] != null) instant(entity[column]);
    }
  }

  // Captured domain/context references only. Legacy profiles/Auth rows are not
  // collected by M6-A; their authenticity/authority remains explicitly unverified.
  const references: Record<string, keyof Sources> = {
    survey_id: "surveys",
    observation_id: "observations",
    old_survey_id: "surveys",
    new_survey_id: "surveys",
    site_id: "sites",
    old_site_id: "sites",
    new_site_id: "sites",
    location_id: "locations",
    old_location_id: "locations",
    new_location_id: "locations",
    program_id: "programs",
    media_asset_id: "media_assets",
    source_media_asset_id: "media_assets",
    protected_media_object_id: "protected_media_objects",
    participant_id: "participants",
    creator_participant_id: "participants",
    actor_participant_id: "participants",
    created_by_participant_id: "participants",
    granted_by_participant_id: "participants",
    revoked_by_participant_id: "participants",
    archived_by_participant_id: "participants",
    actor_binding_id: "participant_auth_bindings",
  };
  for (const table of tables)
    for (const item of rows(table)) {
      for (const [column, parent] of Object.entries(references)) {
        if (item[column] != null) requireIntegrity(find(parent, item[column]));
      }
    }
  for (const media of rows("media_assets")) {
    if (media.media_role === "original") requireIntegrity(media.source_media_asset_id === null);
    const visited = new Set<unknown>([media.id]);
    let parent = media.source_media_asset_id;
    while (parent != null) {
      requireIntegrity(!visited.has(parent));
      visited.add(parent);
      const ancestor = find("media_assets", parent);
      requireIntegrity(ancestor);
      requireIntegrity(ancestor.owner_id === media.owner_id && ancestor.media_role === "original");
      parent = ancestor.source_media_asset_id;
    }
  }

  // Complete recorded chains, never fabricated initial history. Equal event
  // instants are ambiguous and rejected rather than ordered by arbitrary IDs.
  const chain = (events: Row[], fields: [string, string, unknown][]) => {
    const same = (a: unknown, b: unknown, timestamp: boolean) => {
      if (timestamp && a != null && b != null) return instant(a) === instant(b);
      return canonicalManifest(a) === canonicalManifest(b);
    };
    const sorted = [...events].sort((a, b) =>
      instant(a.changed_at) < instant(b.changed_at) ? -1 : 1,
    );
    for (let index = 0; index < sorted.length; index++) {
      const event = sorted[index];
      if (index)
        requireIntegrity(instant(sorted[index - 1].changed_at) < instant(event.changed_at));
      requireIntegrity(
        fields.some(([old, next]) => !same(event[old], event[next], next.endsWith("_at"))),
      );
      for (const [old, next, current] of fields) {
        canonicalManifest(event[old]);
        canonicalManifest(event[next]);
        if (next.endsWith("_at"))
          for (const value of [event[old], event[next]]) {
            if (value != null) instant(value);
          }
        const expected = index + 1 < sorted.length ? sorted[index + 1][old] : current;
        requireIntegrity(same(event[next], expected, next.endsWith("_at")));
      }
    }
    return sorted;
  };
  for (const table of histories)
    for (const event of rows(table)) {
      requireIntegrity(uuid.safeParse(event.id).success);
      instant(table === "session_lifecycle_events" ? event.occurred_at : event.changed_at);
      if (
        table === "observation_survey_change_events" ||
        table === "observation_time_change_events"
      )
        requireIntegrity(find("observations", event.observation_id));
      if (table === "survey_time_change_events" || table === "session_lifecycle_events")
        requireIntegrity(find("surveys", event.survey_id));
      if (table === "place_change_events")
        requireIntegrity(
          (event.entity_type === "survey" &&
            event.observation_id === null &&
            find("surveys", event.survey_id)) ||
            (event.entity_type === "observation" &&
              event.survey_id === null &&
              find("observations", event.observation_id)),
        );
      if (table === "v1_archive_state_events") {
        requireIntegrity(find("surveys", event.survey_id));
        requireIntegrity(
          (event.entity_kind === "survey" && event.observation_id === null) ||
            (event.entity_kind === "observation" && find("observations", event.observation_id)),
        );
        requireIntegrity((event.old_archived_at === null) !== (event.new_archived_at === null));
      }
    }
  for (const observation of rows("observations")) {
    const moves = chain(
      rows("observation_survey_change_events").filter((e) => e.observation_id === observation.id),
      [["old_survey_id", "new_survey_id", observation.survey_id]],
    );
    const archives = rows("v1_archive_state_events").filter(
      (e) => e.observation_id === observation.id,
    );
    for (const event of archives) {
      requireIntegrity(
        !moves.some((move) => instant(move.changed_at) === instant(event.changed_at)),
      );
      const preceding = moves.filter(
        (move) => instant(move.changed_at) < instant(event.changed_at),
      );
      const parent =
        preceding.at(-1)?.new_survey_id ?? moves[0]?.old_survey_id ?? observation.survey_id;
      requireIntegrity(event.survey_id === parent);
    }
    chain(
      rows("observation_time_change_events").filter((e) => e.observation_id === observation.id),
      [
        ["old_observed_at", "new_observed_at", observation.observed_at],
        ["old_source", "new_source", observation.observed_at_source],
      ],
    );
  }
  for (const { entity, isSurvey } of [
    ...rows("surveys").map((entity) => ({ entity, isSurvey: true })),
    ...rows("observations").map((entity) => ({ entity, isSurvey: false })),
  ]) {
    const column = isSurvey ? "survey_id" : "observation_id";
    chain(
      rows("v1_archive_state_events").filter(
        (e) => e[column] === entity.id && e.entity_kind === (isSurvey ? "survey" : "observation"),
      ),
      [["old_archived_at", "new_archived_at", entity.archived_at]],
    );
    const places = rows("place_change_events").filter((e) => e[column] === entity.id);
    const placeFields: [string, string, unknown][] = [
      ["old_location_id", "new_location_id", entity.location_id],
    ];
    if (isSurvey) placeFields.push(["old_site_id", "new_site_id", entity.site_id]);
    else
      for (const event of places) {
        // 0007 records the Survey's Site at correction time, not the Location's
        // Site or the Observation's current parent. Moves may change that Site.
        requireIntegrity(
          event.old_site_id !== undefined && event.old_site_id === event.new_site_id,
        );
      }
    chain(places, placeFields);
    if (isSurvey)
      chain(
        rows("survey_time_change_events").filter((e) => e.survey_id === entity.id),
        [
          ["old_started_at", "new_started_at", entity.started_at],
          ["old_ended_at", "new_ended_at", entity.ended_at],
        ],
      );
  }
  for (const object of rows("protected_media_objects")) {
    requireIntegrity(object.object_class === "original" || object.object_class === "derivative");
    if (object.object_class === "derivative")
      requireIntegrity(
        rows("media_derivatives").some(
          (d) =>
            d.media_asset_id === object.media_asset_id &&
            d.kind === object.derivative_kind &&
            d.profile_version === object.profile_version,
        ),
      );
  }
}

export function buildProvisionalManifests(input: unknown) {
  const parsed = envelope.safeParse(input);
  requireIntegrity(parsed.success);
  const report = parsed.data;
  requireIntegrity(instant(report.acquired_at) <= instant(report.finished_at));
  requireIntegrity(tables.every((table) => report.sources[table]?.state === "read"));
  requireIntegrity(Object.keys(report.sources).length === tables.length);
  const sources = Object.fromEntries(
    tables.map((table) => [table, { state: "read", rows: ordered(report.sources[table].rows) }]),
  ) as Sources;
  const targets = [...report.source.target_survey_ids].sort(compare);
  requireIntegrity(new Set(targets).size === targets.length);
  requireIntegrity(report.source.expected_survey_count === targets.length);
  requireIntegrity(
    setCanonical(targets) ===
      setCanonical(sources.surveys.rows.filter((s) => s.authz_version === 1).map((s) => s.id)),
  );
  requireIntegrity(
    new Set(report.source.complete_storage_buckets).size ===
      report.source.complete_storage_buckets.length,
  );
  requireIntegrity(report.source.complete_storage_buckets.includes("media"));
  requireIntegrity(
    sources.media_assets.rows.every((m) =>
      report.source.complete_storage_buckets.includes(String(m.storage_bucket)),
    ),
  );
  validateRelations(sources);
  const inventory = buildInventory(
    {
      sources,
      targetSurveyIds: targets,
      storageBuckets: [...report.source.complete_storage_buckets].sort(compare),
      startedAt: report.acquired_at,
      finishedAt: report.finished_at,
    },
    report.repository_head,
    report.source.label,
  );
  // Reuse M6-A exact-key classification, not a second classifier. A missing DB
  // checksum is admissible only as an explicit unverified metadata fact.
  requireIntegrity(report.issues.every((issue) => issue.kind === "db_checksum_unrecorded"));
  requireIntegrity(inventory.issues.every((issue) => issue.kind === "db_checksum_unrecorded"));
  for (const field of [
    "counts",
    "correspondence",
    "preservation_registry",
    "history_by_survey",
    "issues",
    "not_verified",
  ] as const)
    requireIntegrity(setCanonical(report[field]) === setCanonical(inventory[field]));

  const inventoryDigest = digest({
    kind: inventory.kind,
    format_version: inventory.format_version,
    acquired_at: inventory.acquired_at,
    finished_at: inventory.finished_at,
    repository_head: inventory.repository_head,
    source: inventory.source,
    sources,
  });
  return targets.map((surveyId) => {
    const history = inventory.history_by_survey.find((h) => h.survey_id === surveyId)!;
    const observationIds = new Set(history.observation_ids_including_history);
    const media = sources.media_assets.rows.filter((m) =>
      observationIds.has(String(m.observation_id)),
    );
    const mediaIds = new Set(media.map((m) => m.id));
    const records: Partial<Record<keyof Sources, Row[]>> = {
      surveys: sources.surveys.rows.filter((s) => s.id === surveyId),
      observations: sources.observations.rows.filter((o) => observationIds.has(String(o.id))),
      media_assets: media,
    };
    for (const table of histories)
      records[table] = sources[table].rows.filter((e) =>
        history.events.some((ref) => ref.table === table && ref.id === e.id),
      );
    for (const table of [
      "media_derivatives",
      "media_metadata_extractions",
      "media_creator_attributions",
      "protected_media_objects",
    ] as const)
      records[table] = sources[table].rows.filter((r) => mediaIds.has(r.media_asset_id));
    const objectIds = new Set(records.protected_media_objects!.map((r) => r.id));
    records.protected_media_object_keys = sources.protected_media_object_keys.rows.filter((r) =>
      objectIds.has(r.protected_media_object_id),
    );
    const storage = inventory.correspondence.filter((entry) =>
      entry.references.some((r) => mediaIds.has(r.media_id)),
    );
    const manifest = {
      kind: "m6_b_provisional_survey_manifest",
      format_version: 1,
      serialization: "m6_canonical_json_v1_utf8",
      target: { survey_id: surveyId, scope: "current_and_cross_survey_historical_descendants" },
      acquired_at: report.acquired_at,
      finished_at: report.finished_at,
      inventory_repository_head: report.repository_head,
      inventory_digest_sha256: inventoryDigest,
      records,
      storage: ordered(storage),
      // Small whole-snapshot context retains every referenced external parent,
      // place, identity and audit row; never implies that another Survey is a target.
      inventory_context: sources,
      original_bytes_verification: "not_verified",
      derivative_bytes_verification: "not_verified",
      not_verified: [
        ...inventory.not_verified,
        "inventory_authenticity_and_external_completeness",
        "legacy_profile_references",
        "current_authority_and_identity_history_consistency",
      ].sort(compare),
    };
    return { manifest, manifest_digest_sha256: digest(manifest) };
  });
}
