// Operator-only M6-A tooling. Never import into application routes or clients.
export type Row = Record<string, unknown>;
export type Source = {
  state: "read" | "unavailable" | "not_attempted";
  rows: Row[];
  reason?: string;
};
export const tables = [
  "surveys",
  "observations",
  "observation_survey_change_events",
  "observation_time_change_events",
  "survey_time_change_events",
  "place_change_events",
  "v1_archive_state_events",
  "session_lifecycle_events",
  "media_assets",
  "media_derivatives",
  "media_metadata_extractions",
  "media_creator_attributions",
  "protected_media_objects",
  "protected_media_object_keys",
  "sites",
  "locations",
  "programs",
  "program_roles",
  "site_roles",
  "site_role_events",
  "session_memberships",
  "session_membership_events",
  "participants",
  "participant_auth_bindings",
  "audit_events",
  "storage_objects",
] as const;
type Table = (typeof tables)[number];
export type Sources = Record<Table, Source>;
export interface Reader {
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}
export const strings = (rows: Row[], ...columns: string[]) =>
  [
    ...new Set(
      rows.flatMap((row) =>
        columns.flatMap((column) =>
          typeof row[column] === "string" ? [row[column] as string] : [],
        ),
      ),
    ),
  ].sort();

export function emptySources(): Sources {
  return Object.fromEntries(
    tables.map((table) => [
      table,
      {
        state: "not_attempted",
        rows: [],
        reason: "collection_not_started",
      },
    ]),
  ) as unknown as Sources;
}

/** Static SELECTs only, in one metadata snapshot; never invokes application RPCs. */
export async function collectInventory(db: Reader) {
  const sources = emptySources();
  const startedAt = new Date().toISOString();
  let targetSurveyIds: string[] = [];
  let storageBuckets = ["media"];
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    // row_security=off does not bypass RLS: PostgreSQL errors instead of silently
    // filtering an inventory with an insufficiently privileged existing login.
    await db.query("SET LOCAL row_security = off");
    await db.query("SET LOCAL statement_timeout = '30s'");
    const read = async (
      table: Table,
      filter: string,
      values: unknown[] = [],
      dependencies: Table[] = [],
    ) => {
      if (dependencies.some((dependency) => sources[dependency].state !== "read")) {
        if (sources[table].state !== "unavailable") {
          sources[table] = { state: "not_attempted", rows: [], reason: "dependency_unavailable" };
        }
        return [];
      }
      const qualified =
        table === "storage_objects"
          ? "storage.objects"
          : [
                "media_creator_attributions",
                "protected_media_objects",
                "protected_media_object_keys",
              ].includes(table)
            ? `private.${table}`
            : `public.${table}`;
      await db.query("SAVEPOINT inventory_read");
      try {
        // jsonb preserves stored timestamp precision, including correction instants.
        const row =
          table === "media_creator_attributions" || table === "protected_media_objects"
            ? "to_jsonb(t)-array['live_media_asset_id','disposal_detached']"
            : "to_jsonb(t)";
        const result = await db.query(
          `SELECT ${row} AS data FROM ${qualified} t WHERE ${filter}`,
          values,
        );
        const rows = result.rows.map((row) => row.data as Row);
        sources[table] = { state: "read", rows };
        return rows;
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT inventory_read");
        const code = (error as { code?: unknown }).code;
        sources[table] = {
          state: "unavailable",
          rows: [],
          reason:
            typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
              ? `sqlstate_${code}`
              : "read_failed",
        };
        return [];
      } finally {
        await db.query("RELEASE SAVEPOINT inventory_read");
      }
    };
    const targets = await read("surveys", "t.authz_version = 1");
    targetSurveyIds = strings(targets, "id");
    const current = await read(
      "observations",
      "t.survey_id = ANY($1::uuid[])",
      [targetSurveyIds],
      ["surveys"],
    );
    const moves = await read(
      "observation_survey_change_events",
      `t.observation_id IN (
      SELECT observation_id FROM public.observation_survey_change_events
      WHERE old_survey_id = ANY($1::uuid[]) OR new_survey_id = ANY($1::uuid[])
        OR observation_id = ANY($2::uuid[]))`,
      [targetSurveyIds, strings(current, "id")],
      ["surveys"],
    );
    let observations = await read(
      "observations",
      "t.survey_id = ANY($1::uuid[]) OR t.id = ANY($2::uuid[])",
      [targetSurveyIds, strings(moves, "observation_id")],
      ["surveys"],
    );
    let surveyIds = [
      ...new Set([
        ...targetSurveyIds,
        ...strings(moves, "old_survey_id", "new_survey_id"),
        ...strings(observations, "survey_id"),
      ]),
    ];
    await read("surveys", "t.id = ANY($1::uuid[])", [surveyIds], ["surveys"]);
    let observationIds = strings(observations, "id");
    // Whole legacy bucket DB references are needed to distinguish unrelated
    // references from genuinely unreferenced Storage metadata. No archive filter.
    let media = await read(
      "media_assets",
      "t.storage_bucket = 'media' OR t.observation_id = ANY($1::uuid[])",
      [observationIds],
      ["observations"],
    );
    storageBuckets = [...new Set(["media", ...strings(media, "storage_bucket")])].sort();
    media = await read(
      "media_assets",
      "t.storage_bucket = ANY($1::text[]) OR t.id = ANY($2::uuid[])",
      [storageBuckets, strings(media, "source_media_asset_id")],
      ["media_assets"],
    );
    // Complete-bucket context still includes media whose Survey is already v2.
    // Retain their parents and entire recorded history, without making those
    // Surveys candidates again. This is needed after the first cutover.
    observationIds = [...new Set([...observationIds, ...strings(media, "observation_id")])];
    // Survey-level archive/place history can reference text-only Observations.
    // Close the recorded parent graph in this same read-only snapshot, rather
    // than dropping events or restricting context to Media-bearing children.
    for (;;) {
      const previousSize = observationIds.length + surveyIds.length;
      observations = await read(
        "observations",
        "t.survey_id = ANY($1::uuid[]) OR t.id = ANY($2::uuid[])",
        [surveyIds, observationIds],
        ["surveys", "observations", "media_assets"],
      );
      observationIds = [...new Set([...observationIds, ...strings(observations, "id")])];
      const contextMoves = await read(
        "observation_survey_change_events",
        "t.observation_id = ANY($1::uuid[])",
        [observationIds],
        ["observations", "observation_survey_change_events"],
      );
      surveyIds = [
        ...new Set([
          ...surveyIds,
          ...strings(observations, "survey_id"),
          ...strings(contextMoves, "old_survey_id", "new_survey_id"),
        ]),
      ];
      if (
        sources.observations.state !== "read" ||
        sources.observation_survey_change_events.state !== "read" ||
        previousSize === observationIds.length + surveyIds.length
      )
        break;
    }
    await read("surveys", "t.id = ANY($1::uuid[])", [surveyIds], ["surveys", "observations"]);
    for (const table of [
      "observation_time_change_events",
      "survey_time_change_events",
      "place_change_events",
      "v1_archive_state_events",
      "session_lifecycle_events",
    ] as const) {
      const filter =
        table === "observation_time_change_events"
          ? "t.observation_id = ANY($2::uuid[])"
          : ["place_change_events", "v1_archive_state_events"].includes(table)
            ? "t.survey_id = ANY($1::uuid[]) OR t.observation_id = ANY($2::uuid[])"
            : "t.survey_id = ANY($1::uuid[])";
      // Both bound parameters must have a declared type even if one is unused.
      await read(
        table,
        `(${filter}) AND cardinality($1::uuid[]) >= 0 AND cardinality($2::uuid[]) >= 0`,
        [surveyIds, observationIds],
        ["surveys", "observations"],
      );
    }
    const mediaIds = strings(media, "id");
    for (const table of [
      "media_derivatives",
      "media_metadata_extractions",
      "media_creator_attributions",
    ] as const) {
      await read(table, "t.media_asset_id = ANY($1::uuid[])", [mediaIds], ["media_assets"]);
    }
    const keys = await read(
      "protected_media_object_keys",
      `(t.storage_bucket = ANY($1::text[]) OR
      t.protected_media_object_id IN (SELECT id FROM private.protected_media_objects WHERE media_asset_id = ANY($2::uuid[])))
      AND NOT EXISTS (SELECT 1 FROM private.protected_media_objects o
        WHERE o.id=t.protected_media_object_id AND to_jsonb(o)->'disposal_detached'='true'::jsonb)`,
      [storageBuckets, mediaIds],
      ["media_assets"],
    );
    await read(
      "protected_media_objects",
      "t.media_asset_id = ANY($1::uuid[]) OR t.id = ANY($2::uuid[])",
      [mediaIds, strings(keys, "protected_media_object_id")],
      ["media_assets"],
    );
    // Enumerate complete buckets, plus exact registered historical keys outside
    // those buckets. No prefix normalization, Storage API calls, or byte GETs.
    await read(
      "storage_objects",
      `t.bucket_id = ANY($1::text[]) OR EXISTS (
      SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS k(bucket text, path text)
      WHERE t.bucket_id = k.bucket AND t.name = k.path)`,
      [
        storageBuckets,
        JSON.stringify([
          ...keys.map((key) => ({ bucket: key.storage_bucket, path: key.storage_path })),
          ...media.map((asset) => ({ bucket: asset.storage_bucket, path: asset.storage_path })),
          ...sources.media_derivatives.rows.map((derivative) => ({
            bucket: media.find((asset) => asset.id === derivative.media_asset_id)?.storage_bucket,
            path: derivative.storage_path,
          })),
        ]),
      ],
    );
    const places = sources.place_change_events.rows;
    const siteIds = [
      ...new Set([
        ...strings(sources.surveys.rows, "site_id"),
        ...strings(places, "old_site_id", "new_site_id"),
      ]),
    ];
    const locationIds = [
      ...new Set([
        ...strings(sources.surveys.rows, "location_id"),
        ...strings(observations, "location_id"),
        ...strings(places, "old_location_id", "new_location_id"),
      ]),
    ];
    const locations = await read(
      "locations",
      "t.id = ANY($1::uuid[])",
      [locationIds],
      ["surveys", "observations", "place_change_events"],
    );
    siteIds.push(...strings(locations, "site_id"));
    await read("sites", "t.id = ANY($1::uuid[])", [siteIds], ["surveys", "place_change_events"]);
    const programIds = strings(sources.surveys.rows, "program_id");
    await read("programs", "t.id = ANY($1::uuid[])", [programIds], ["surveys"]);
    await read("program_roles", "t.program_id = ANY($1::uuid[])", [programIds], ["programs"]);
    for (const table of ["site_roles", "site_role_events"] as const) {
      await read(table, "t.site_id = ANY($1::uuid[])", [siteIds], ["sites"]);
    }
    for (const table of ["session_memberships", "session_membership_events"] as const) {
      await read(table, "t.survey_id = ANY($1::uuid[])", [surveyIds], ["surveys"]);
    }
    const related = Object.values(sources).flatMap((source) => source.rows);
    let participantIds = strings(
      related,
      "participant_id",
      "creator_participant_id",
      "actor_participant_id",
      "created_by_participant_id",
      "granted_by_participant_id",
      "revoked_by_participant_id",
      "archived_by_participant_id",
    );
    const subjects = strings(
      related,
      "owner_id",
      "observer_id",
      "changed_by",
      "source_legacy_owner_id",
    );
    const bindings = await read(
      "participant_auth_bindings",
      "t.participant_id = ANY($1::uuid[]) OR t.auth_subject = ANY($2::uuid[])",
      [participantIds, subjects],
      ["surveys", "observations"],
    );
    participantIds = [...new Set([...participantIds, ...strings(bindings, "participant_id")])];
    await read("participants", "t.id = ANY($1::uuid[]) OR t.legacy_profile_id = ANY($2::uuid[])", [
      participantIds,
      subjects,
    ]);
    const targetIds = [
      ...new Set([
        ...surveyIds,
        ...observationIds,
        ...mediaIds,
        ...siteIds,
        ...locationIds,
        ...programIds,
        ...participantIds,
        ...strings(bindings, "id"),
        ...strings(sources.program_roles.rows, "id"),
      ]),
    ];
    await read("audit_events", "t.target_id = ANY($1::uuid[])", [targetIds]);
    return {
      sources,
      targetSurveyIds,
      storageBuckets,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  } finally {
    await db.query("ROLLBACK");
  }
}

type Capture = Awaited<ReturnType<typeof collectInventory>>;
const keyOf = (bucket: unknown, path: unknown) => JSON.stringify([bucket, path]);
// Diagnostic hint only. Exact matching always uses the untouched strings above.
function aliasHint(bucket: string, path: string) {
  try {
    return keyOf(
      bucket,
      decodeURIComponent(path)
        .normalize("NFC")
        .replace(/\/{2,}/g, "/"),
    );
  } catch {
    return keyOf(bucket, path);
  }
}

export function buildInventory(capture: Capture, repositoryHead: string, sourceLabel: string) {
  const { sources, targetSurveyIds, storageBuckets } = capture;
  const rows = (table: Table) => sources[table].rows;
  const unavailable = tables.filter((table) => sources[table].state !== "read");
  const issues: { kind: string; reference?: unknown }[] = unavailable.map((table) => ({
    kind: "source_unavailable",
    reference: table,
  }));
  const currentV1Ids = rows("surveys")
    .filter((survey) => survey.authz_version === 1)
    .map((survey) => survey.id);
  if (
    new Set(targetSurveyIds).size !== targetSurveyIds.length ||
    currentV1Ids.length !== targetSurveyIds.length ||
    currentV1Ids.some((id) => !targetSurveyIds.includes(String(id)))
  )
    issues.push({ kind: "current_v1_survey_set_mismatch" });
  const observations = rows("observations");
  const scopedMedia = rows("media_assets").filter((media) =>
    observations.some((observation) => observation.id === media.observation_id),
  );
  const references: Row[] = rows("media_assets").map((media) => ({
    type: "media_asset",
    media_id: media.id,
    observation_id: media.observation_id,
    object_class: "original",
    media_role: media.media_role,
    bucket: media.storage_bucket,
    path: media.storage_path,
    registered_size: media.file_size_bytes,
    registered_sha256: media.checksum_sha256,
    upload_status: media.upload_status,
    bytes_verification: "not_performed",
  }));
  for (const derivative of rows("media_derivatives")) {
    const media = rows("media_assets").find((media) => media.id === derivative.media_asset_id);
    references.push({
      type: "derivative",
      media_id: derivative.media_asset_id,
      observation_id: media?.observation_id,
      object_class: "derivative",
      kind: derivative.kind,
      profile_version: derivative.profile_version,
      bucket: media?.storage_bucket,
      path: derivative.storage_path,
      registered_size: derivative.byte_size,
      registered_sha256: null,
      bytes_verification: "not_performed",
    });
  }
  for (const key of rows("protected_media_object_keys")) {
    const object = rows("protected_media_objects").find(
      (object) => object.id === key.protected_media_object_id,
    );
    if (!object)
      issues.push({
        kind:
          sources.protected_media_objects.state === "read"
            ? "registry_object_missing"
            : "registry_object_unconfirmed",
        reference: key.id,
      });
    references.push({
      type: "protected_key",
      registry_key_id: key.id,
      protected_object_id: key.protected_media_object_id,
      media_id: object?.media_asset_id,
      object_class: object?.object_class,
      kind: object?.derivative_kind,
      profile_version: object?.profile_version,
      bucket: key.storage_bucket,
      path: key.storage_path,
    });
  }
  const preservationRegistry = references
    .filter((reference) => reference.type !== "protected_key")
    .map((reference) => {
      const objects = rows("protected_media_objects").filter(
        (object) =>
          object.media_asset_id === reference.media_id &&
          object.object_class === reference.object_class &&
          (object.derivative_kind ?? null) === (reference.kind ?? null) &&
          (object.profile_version ?? null) === (reference.profile_version ?? null),
      );
      const keys = rows("protected_media_object_keys").filter((key) =>
        objects.some((object) => object.id === key.protected_media_object_id),
      );
      return {
        media_id: reference.media_id,
        object_class: reference.object_class,
        derivative_kind: reference.kind ?? null,
        profile_version: reference.profile_version ?? null,
        object_ids: strings(objects, "id"),
        keys,
        registration:
          sources.protected_media_objects.state !== "read" ||
          sources.protected_media_object_keys.state !== "read"
            ? "unconfirmed"
            : !objects.length
              ? "object_not_recorded"
              : !keys.length
                ? "keys_not_recorded"
                : "recorded_only",
      };
    });
  const grouped = new Map<
    string,
    { bucket: string; path: string; references: Row[]; storage: Row[] }
  >();
  const group = (bucket: unknown, path: unknown) => {
    if (typeof bucket !== "string" || typeof path !== "string") return;
    const key = keyOf(bucket, path);
    if (!grouped.has(key)) grouped.set(key, { bucket, path, references: [], storage: [] });
    return grouped.get(key)!;
  };
  for (const reference of references)
    group(reference.bucket, reference.path)?.references.push(reference);
  for (const object of rows("storage_objects"))
    group(object.bucket_id, object.name)?.storage.push(object);
  const hints = new Map<string, string[]>();
  for (const entry of grouped.values()) {
    const hint = aliasHint(entry.bucket, entry.path);
    hints.set(hint, [...(hints.get(hint) ?? []), keyOf(entry.bucket, entry.path)]);
  }
  const dbCoverage = [
    "media_assets",
    "media_derivatives",
    "protected_media_objects",
    "protected_media_object_keys",
  ] as const;
  const correspondence = [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => {
      const { references, storage } = entry;
      const identities = new Set(
        references.map((reference) =>
          keyOf(reference.media_id, [
            reference.object_class,
            reference.kind ?? null,
            reference.profile_version ?? null,
          ]),
        ),
      );
      const duplicateReferences = references.some((reference, index) =>
        references
          .slice(0, index)
          .some(
            (previous) =>
              previous.type === reference.type &&
              previous.media_id === reference.media_id &&
              previous.kind === reference.kind &&
              previous.profile_version === reference.profile_version,
          ),
      );
      const classification =
        sources.storage_objects.state !== "read" ||
        dbCoverage.some((table) => sources[table].state !== "read")
          ? "unconfirmed"
          : identities.size > 1 || duplicateReferences || storage.length > 1
            ? "duplicate_or_collision"
            : references.length && storage.length
              ? "matched_metadata_only"
              : references.length
                ? "db_reference_missing_storage_metadata"
                : "storage_without_db_reference";
      const logicalObjectIds = new Set(
        references
          .filter((reference) => reference.type === "protected_key")
          .map((reference) => reference.protected_object_id),
      );
      const aliases = [
        ...new Set([
          ...(hints.get(aliasHint(entry.bucket, entry.path)) ?? []),
          ...rows("protected_media_object_keys")
            .filter((candidate) => logicalObjectIds.has(candidate.protected_media_object_id))
            .map((candidate) => keyOf(candidate.storage_bucket, candidate.storage_path)),
        ]),
      ].filter((candidate) => candidate !== key);
      if (classification !== "matched_metadata_only")
        issues.push({ kind: classification, reference: [entry.bucket, entry.path] });
      if (aliases.length)
        issues.push({ kind: "alias_candidate", reference: [entry.bucket, entry.path] });
      const sizeMismatches = references.filter(
        (reference) =>
          reference.registered_size != null &&
          storage.some((object) => {
            const size = (object.metadata as Row | null)?.size;
            return size != null && String(size) !== String(reference.registered_size);
          }),
      );
      if (sizeMismatches.length)
        issues.push({
          kind: "registered_metadata_size_mismatch",
          reference: [entry.bucket, entry.path],
        });
      return {
        ...entry,
        classification,
        alias_candidates: aliases.map((candidate) => JSON.parse(candidate)),
        provenance: references.length ? "db_reference_recorded" : "unknown",
        size_mismatch_count: sizeMismatches.length,
        bytes_verification: "not_performed",
      };
    });
  for (const media of scopedMedia) {
    if (media.checksum_sha256 == null)
      issues.push({ kind: "db_checksum_unrecorded", reference: media.id });
    if (media.upload_status !== "uploaded")
      issues.push({ kind: "upload_not_recorded_complete", reference: media.id });
    if (
      media.source_media_asset_id &&
      !rows("media_assets").some((parent) => parent.id === media.source_media_asset_id)
    )
      issues.push({ kind: "supporting_evidence_parent_unconfirmed", reference: media.id });
  }
  const historyTables = [
    "observation_survey_change_events",
    "observation_time_change_events",
    "survey_time_change_events",
    "place_change_events",
    "v1_archive_state_events",
    "session_lifecycle_events",
  ] as const;
  const historyBySurvey = rows("surveys").map((survey) => {
    const relatedObservations = new Set([
      ...strings(
        observations.filter((observation) => observation.survey_id === survey.id),
        "id",
      ),
      ...strings(
        rows("observation_survey_change_events").filter(
          (event) => event.old_survey_id === survey.id || event.new_survey_id === survey.id,
        ),
        "observation_id",
      ),
    ]);
    return {
      survey_id: survey.id,
      observation_ids_including_history: [...relatedObservations].sort(),
      events: historyTables.flatMap((table) =>
        rows(table)
          .filter(
            (event) =>
              event.survey_id === survey.id ||
              event.old_survey_id === survey.id ||
              event.new_survey_id === survey.id ||
              relatedObservations.has(String(event.observation_id)),
          )
          .map((event) => ({ table, id: event.id })),
      ),
      unconfirmed_sources: historyTables.filter((table) => sources[table].state !== "read"),
    };
  });
  const count = (table: Table) => (sources[table].state === "read" ? rows(table).length : null);
  return {
    kind: "m6_a_provisional_inventory",
    format_version: 1,
    acquired_at: capture.startedAt,
    finished_at: capture.finishedAt,
    repository_head: repositoryHead,
    source: {
      label: sourceLabel,
      method: "postgres_select_read_only_snapshot",
      scope: "all_v1_surveys_with_current_and_historical_descendants",
      target_survey_ids: targetSurveyIds,
      expected_survey_count: targetSurveyIds.length,
      complete_storage_buckets: storageBuckets,
      additional_storage_scope: "exact_db_references_outside_complete_buckets",
      contextual_db_references:
        "all_media_references_in_complete_buckets_and_recorded_evidence_parents",
    },
    counts: {
      surveys: sources.surveys.state === "read" ? targetSurveyIds.length : null,
      observations: count("observations"),
      media: sources.media_assets.state === "read" ? scopedMedia.length : null,
      derivatives:
        sources.media_derivatives.state === "read"
          ? rows("media_derivatives").filter((derivative) =>
              scopedMedia.some((media) => media.id === derivative.media_asset_id),
            ).length
          : null,
      storage_objects: count("storage_objects"),
      contextual_media: count("media_assets"),
    },
    sources,
    correspondence,
    preservation_registry: preservationRegistry,
    history_by_survey: historyBySurvey,
    issues,
    not_verified: [
      "original_bytes_and_sha256",
      "derivative_bytes_and_hashes",
      "unknown_alias_completeness",
      "physical_recording_provenance",
      "current_cutover_authority_and_approval",
      "audit_authenticity",
      "pending_queue_tus_workers_and_inflight_quiescence",
      "storage_changes_after_metadata_snapshot",
      "trusted_manifest_and_readiness",
      "seal_and_mutation_barrier",
      "m7_cutover",
    ],
  };
}

export function inventorySummary(report: ReturnType<typeof buildInventory>) {
  // Only counts/fixed labels may reach stdout. Never serialize sources/issues.
  return {
    kind: report.kind,
    counts: report.counts,
    unavailable_sources: Object.values(report.sources).filter((source) => source.state !== "read")
      .length,
    issue_count: report.issues.length,
    bytes_verification: "not_performed",
  };
}
