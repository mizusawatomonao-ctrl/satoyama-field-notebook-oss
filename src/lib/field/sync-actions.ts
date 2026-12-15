"use server";

import { z } from "zod";
import { unstable_rethrow } from "next/navigation";
import {
  mediaDiagnostic,
  type MediaSyncDiagnostic,
  type MediaSyncStage,
} from "@/lib/media/sync-diagnostics";
import { verifySession } from "@/lib/auth/dal";
import { wallTimeToInstant } from "@/lib/time/zoned";
import {
  buildStoragePath,
  mediaKindOf,
  resolveMediaMaxBytes,
  validateMedia,
} from "@/lib/media/validate";
import { normalizedObservationFieldsSchema } from "./schemas";
import { observationWriteError, surveyWriteError } from "./archive-write-guard";
import { mediaValidationMessage } from "@/lib/media/validation-diagnostics";
import { serializeExtractionEvidence } from "@/lib/media/metadata/evidence-serialization";
import { TEST_DELETE_REPLAY_MESSAGE } from "@/lib/test-delete/contract";
import {
  buildDerivativeStoragePath,
  IMAGE_DERIVATIVE_PROFILE_VERSION,
} from "@/lib/media/derivatives";

/**
 * Field Queue ingestion. Every action is idempotent on the client-generated
 * client_sync_id: a retry after a lost response returns the same server row.
 * Results are plain objects (serialisable across the Server Action boundary)
 * and never contain raw Postgres/Storage error text.
 */

/** Fresh caller-authorized classification, never a client-provided version. */
export async function queueSurveyVersion(id: string): Promise<1 | 2 | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const { supabase } = await verifySession();
  const { data, error } = await supabase
    .from("surveys")
    .select("authz_version")
    .eq("id", id)
    .maybeSingle();
  return !error && (data?.authz_version === 1 || data?.authz_version === 2)
    ? data.authz_version
    : null;
}

export type SyncResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      category: "VALIDATION" | "AUTHENTICATION" | "STORAGE" | "MEDIA_UNSUPPORTED" | "UNKNOWN";
      message: string;
      diagnostic?: MediaSyncDiagnostic;
    };

const syncObservationSchema = normalizedObservationFieldsSchema
  .extend({
    client_sync_id: z.uuid(),
    survey_id: z.uuid(),
  })
  .refine((o) => (o.count_basis === "not_counted") === (o.count_value === null), {
    message: "count_value / count_basis mismatch",
  })
  .refine((o) => o.presence !== "absent" || (o.count_value ?? 0) === 0, {
    message: "absent observation cannot carry a positive count",
  });
export type SyncObservationInput = z.infer<typeof syncObservationSchema>;

export async function syncObservation(
  raw: unknown,
): Promise<SyncResult<{ id: string; created: boolean }>> {
  const parsed = syncObservationSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      category: "VALIDATION",
      message: parsed.error.issues[0]?.message ?? "入力内容が不正です",
    };
  }
  const input = parsed.data;
  const { supabase, user } = await verifySession();

  // Check the REQUESTED parent before looking up a reused operation ID. A v2
  // row with a colliding client_sync_id cannot acknowledge an unsent v1 draft.
  const requestedWriteError = await surveyWriteError(supabase, input.survey_id);
  if (requestedWriteError)
    return { ok: false, category: "VALIDATION", message: requestedWriteError };

  const { data: survey } = await supabase
    .from("surveys")
    .select("id, time_zone")
    .eq("id", input.survey_id)
    .maybeSingle();
  if (!survey) return { ok: false, category: "VALIDATION", message: "調査が見つかりません" };
  const observedAt = wallTimeToInstant(input.observed_at, survey.time_zone);
  if (!observedAt) return { ok: false, category: "VALIDATION", message: "観察日時が不正です" };
  const expected = { ...input, observed_at: observedAt.toISOString() };
  const matchesReceipt = (row: Record<string, unknown>) =>
    Object.entries(expected).every(([key, value]) =>
      key === "observed_at"
        ? typeof row[key] === "string" && Date.parse(row[key]) === observedAt.getTime()
        : row[key] === value,
    );

  // Fast path: already ingested (retry after a lost response).
  const { data: existing } = await supabase
    .from("observations")
    .select("*")
    .eq("client_sync_id", input.client_sync_id)
    .maybeSingle();
  if (existing) {
    if (!matchesReceipt(existing))
      return {
        ok: false,
        category: "VALIDATION",
        message: "保存済み内容との一致を確認できません。端末内データを保持してください。",
      };
    const lifecycleError = await observationWriteError(supabase, existing.id);
    if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };
    return { ok: true, id: existing.id, created: false };
  }

  const lifecycleError = await surveyWriteError(supabase, input.survey_id);
  if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };

  const { data, error } = await supabase
    .from("observations")
    .insert({
      survey_id: survey.id,
      client_sync_id: input.client_sync_id,
      location_id: input.location_id,
      observed_at: observedAt.toISOString(),
      observed_at_source: input.observed_at_source,
      current_vernacular_name: input.current_vernacular_name,
      current_scientific_name: input.current_scientific_name,
      taxonomic_group: input.taxonomic_group,
      presence: input.presence,
      count_value: input.count_value,
      count_basis: input.count_basis,
      abundance_text: input.abundance_text,
      identification_status: input.identification_status,
      location_visibility: input.location_visibility,
      notes: input.notes,
    })
    .select("id")
    .single();

  if (error?.code === "23505") {
    // Lost the race with our own retry: the row exists now.
    const { data: again } = await supabase
      .from("observations")
      .select("*")
      .eq("client_sync_id", input.client_sync_id)
      .maybeSingle();
    if (again) {
      if (!matchesReceipt(again))
        return {
          ok: false,
          category: "VALIDATION",
          message: "保存済み内容との一致を確認できません。端末内データを保持してください。",
        };
      const lifecycleError = await observationWriteError(supabase, again.id);
      if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };
      return { ok: true, id: again.id, created: false };
    }
  }
  if (error?.code === "42501" && error.message === "test_delete_fenced") {
    return { ok: false, category: "VALIDATION", message: TEST_DELETE_REPLAY_MESSAGE };
  }
  if (error || !data) {
    return {
      ok: false,
      category: error?.code === "23514" ? "VALIDATION" : "UNKNOWN",
      message:
        error?.code === "23514" ? "入力内容が制約に違反しています" : "観察を保存できませんでした",
    };
  }
  void user;
  return { ok: true, id: data.id, created: true };
}

const bounded = (max: number) => z.string().max(max).nullable();
const extractionSchema = z.object({
  extractor: z.string().min(1).max(100),
  extractor_version: z.string().min(1).max(50),
  datetime_original_raw: bounded(40),
  offset_time_original_raw: bounded(10),
  subsec_time_original_raw: bounded(10),
  gps_latitude: z.number().min(-90).max(90).nullable(),
  gps_longitude: z.number().min(-180).max(180).nullable(),
  gps_altitude_m: z.number().nullable(),
  gps_img_direction: z.number().min(0).lt(360).nullable(),
  make: bounded(100),
  model: bounded(100),
  focal_length_mm: z.number().positive().nullable(),
  f_number: z.number().positive().nullable(),
  exif_width: z.number().int().positive().nullable(),
  exif_height: z.number().int().positive().nullable(),
  orientation: z.number().int().min(1).max(8).nullable(),
  file_last_modified: z.iso.datetime({ offset: true }).nullable(),
  filename_datetime_raw: bounded(40),
  filename_pattern: bounded(60),
  filename_time_basis: z.enum(["local", "utc", "unknown"]).nullable(),
  raw_tags: z.record(z.string().max(64), z.union([z.string().max(200), z.number()])),
  checksum_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});

const prepareMediaSchema = z
  .object({
    client_sync_id: z.uuid(),
    observation_id: z.uuid(),
    mime_type: z.string().min(1).max(100),
    size_bytes: z.number().int().nonnegative(),
    original_filename: z.string().max(255).nullable(),
    /** Weak evidence only; recorded in the extraction row, never used for captured_at. */
    device_file_time: z.iso.datetime({ offset: true }).nullable(),
    display_order: z.number().int().min(0).max(1000),
    media_role: z.enum(["original", "supporting_evidence"]).default("original"),
    evidence_kind: z.string().max(50).nullable().default(null),
    source_media_asset_id: z.uuid().nullable().default(null),
    captured_at: z.iso.datetime({ offset: true }).nullable().default(null),
    captured_at_source: z
      .enum([
        "exif",
        "exif_assumed_zone",
        "filename",
        "supporting_evidence",
        "manual",
        "container_metadata",
        "overlay",
      ])
      .nullable()
      .default(null),
    width: z.number().int().positive().nullable().default(null),
    height: z.number().int().positive().nullable().default(null),
    duration_ms: z.number().int().nonnegative().nullable().default(null),
    extraction: extractionSchema.nullable().default(null),
  })
  .refine((m) => (m.captured_at === null) === (m.captured_at_source === null), {
    message: "captured_at and captured_at_source must be set together",
    path: ["captured_at_source"],
  })
  .refine((m) => m.media_role !== "supporting_evidence" || m.captured_at === null, {
    message: "supporting evidence never carries a capture time",
    path: ["captured_at"],
  });
export type PrepareMediaInput = z.infer<typeof prepareMediaSchema>;

export type PreparedMedia = {
  id: string;
  storage_path: string;
  bucket: string;
  /** true when the object already exists in Storage (upload finished earlier). */
  uploaded: boolean;
};

/**
 * Register (idempotently) a media row and return where to upload.
 * Also detects "upload succeeded but the confirmation was lost": if the object
 * already exists, the row is marked uploaded and the client skips the upload.
 */
export async function prepareMediaUpload(raw: unknown): Promise<SyncResult<PreparedMedia>> {
  const parsed = prepareMediaSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      category: "VALIDATION",
      message: mediaValidationMessage(parsed.error.issues),
    };
  }
  const input = parsed.data;
  const maxBytes = resolveMediaMaxBytes(process.env.MEDIA_MAX_BYTES);
  const validation = validateMedia(input.mime_type, input.size_bytes, maxBytes);
  if (!validation.ok) {
    return {
      ok: false,
      category: validation.reason === "too_large" ? "VALIDATION" : "MEDIA_UNSUPPORTED",
      message: validation.message,
    };
  }
  const kind = mediaKindOf(input.mime_type);
  if (!kind) return { ok: false, category: "MEDIA_UNSUPPORTED", message: "非対応の形式です" };

  let stage: MediaSyncStage = "PREPARE_AUTH";
  try {
    const { supabase, user } = await verifySession();
    stage = "PREPARE_REGISTER";
    const lifecycleError = await observationWriteError(supabase, input.observation_id);
    if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };

    let row = (
      await supabase
        .from("media_assets")
        .select("id, observation_id, storage_bucket, storage_path, upload_status")
        .eq("client_sync_id", input.client_sync_id)
        .maybeSingle()
    ).data;
    if (row && row.observation_id !== input.observation_id)
      return { ok: false, category: "VALIDATION", message: "メディアを登録できませんでした" };

    if (!row) {
      const storagePath = buildStoragePath(
        user.id,
        input.observation_id,
        input.client_sync_id,
        input.mime_type,
      );
      const { data, error, status } = await supabase
        .from("media_assets")
        .insert({
          observation_id: input.observation_id,
          client_sync_id: input.client_sync_id,
          media_type: kind,
          storage_path: storagePath,
          mime_type: input.mime_type,
          file_size_bytes: input.size_bytes,
          original_filename: input.original_filename,
          // Import-time confirmed snapshot only (never the filesystem time).
          captured_at: input.captured_at,
          captured_at_source: input.captured_at_source,
          display_order: input.display_order,
          media_role: input.media_role,
          evidence_kind: input.evidence_kind,
          source_media_asset_id: input.source_media_asset_id,
          width: input.width,
          height: input.height,
          duration_ms: input.duration_ms,
          checksum_sha256: input.extraction?.checksum_sha256 ?? null,
        })
        .select("id, observation_id, storage_bucket, storage_path, upload_status")
        .single();
      if (error?.code === "23505") {
        row = (
          await supabase
            .from("media_assets")
            .select("id, observation_id, storage_bucket, storage_path, upload_status")
            .eq("client_sync_id", input.client_sync_id)
            .maybeSingle()
        ).data;
      } else if (error || !data) {
        return {
          ok: false,
          category: error?.code === "23503" ? "VALIDATION" : "UNKNOWN",
          diagnostic: mediaDiagnostic(
            stage,
            { ...error, status: error ? status : undefined },
            "server_error",
          ),
          message:
            error?.code === "23503" ? "観察が見つかりません" : "メディアを登録できませんでした",
        };
      } else {
        row = data;
      }
    }
    if (row && "observation_id" in row && row.observation_id !== input.observation_id)
      return { ok: false, category: "VALIDATION", message: "メディアを登録できませんでした" };
    if (!row)
      return {
        ok: false,
        category: "UNKNOWN",
        message: "メディアを登録できませんでした",
        diagnostic: mediaDiagnostic(stage, undefined, "server_error"),
      };

    // Evidence row (append-only, idempotent per extractor version). GPS and tags
    // stay in the database under RLS; nothing from here is logged or returned.
    stage = "PREPARE_EXTRACTION";
    if (input.extraction) {
      const { error: extractionError, status } = await supabase
        .from("media_metadata_extractions")
        .insert({
          media_asset_id: row.id,
          ...serializeExtractionEvidence(input.extraction),
          file_last_modified: input.extraction.file_last_modified ?? input.device_file_time,
        });
      if (extractionError && extractionError.code !== "23505") {
        return {
          ok: false,
          category: "UNKNOWN",
          message: "メタデータを記録できませんでした",
          diagnostic: mediaDiagnostic(
            stage,
            { code: extractionError.code, status },
            "server_error",
          ),
        };
      }
    }

    stage = "PREPARE_ACTION";
    let uploaded = row.upload_status === "uploaded";
    if (!uploaded) {
      const { data: exists } = await supabase.storage
        .from(row.storage_bucket)
        .exists(row.storage_path);
      if (exists) {
        await markUploaded(supabase, row.id);
        uploaded = true;
      }
    }
    return {
      ok: true,
      id: row.id,
      storage_path: row.storage_path,
      bucket: row.storage_bucket,
      uploaded,
    };
  } catch (error) {
    // Keep Next redirects/notFound intact; do not change the existing auth/navigation gate.
    unstable_rethrow(error);
    return {
      ok: false,
      category: stage === "PREPARE_AUTH" ? "AUTHENTICATION" : "UNKNOWN",
      message: "送信に失敗しました",
      diagnostic: mediaDiagnostic(
        stage,
        error,
        stage === "PREPARE_AUTH" ? "auth_error" : "server_error",
      ),
    };
  }
}

async function markUploaded(
  supabase: Awaited<ReturnType<typeof verifySession>>["supabase"],
  id: string,
): Promise<boolean> {
  const { error } = await updateUploaded(supabase, id);
  return !error;
}

function updateUploaded(
  supabase: Awaited<ReturnType<typeof verifySession>>["supabase"],
  id: string,
) {
  return supabase
    .from("media_assets")
    .update({ upload_status: "uploaded", uploaded_at: new Date().toISOString() })
    .eq("id", id)
    .eq("upload_status", "pending");
}

/** After the client finished uploading: verify the object exists, then flip the status. */
export async function confirmMediaUpload(
  raw: unknown,
): Promise<SyncResult<{ id: string; uploaded: boolean }>> {
  const parsed = z.object({ media_id: z.uuid() }).safeParse(raw);
  if (!parsed.success) return { ok: false, category: "VALIDATION", message: "不正な要求です" };
  let stage: MediaSyncStage = "CONFIRM_AUTH";
  try {
    const { supabase } = await verifySession();
    stage = "CONFIRM_ACTION";
    const { data: row } = await supabase
      .from("media_assets")
      .select("id, observation_id, storage_bucket, storage_path, upload_status")
      .eq("id", parsed.data.media_id)
      .maybeSingle();
    if (!row) return { ok: false, category: "VALIDATION", message: "メディアが見つかりません" };
    const lifecycleError = row.observation_id
      ? await observationWriteError(supabase, row.observation_id)
      : "メディアが見つかりません";
    if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };
    if (row.upload_status === "uploaded") return { ok: true, id: row.id, uploaded: true };
    stage = "CONFIRM_STORAGE";
    const { data: exists, error } = await supabase.storage
      .from(row.storage_bucket)
      .exists(row.storage_path);
    if (error)
      return {
        ok: false,
        category: "STORAGE",
        message: "ストレージの確認に失敗しました",
        diagnostic: mediaDiagnostic(stage, error),
      };
    if (!exists) {
      return {
        ok: false,
        category: "STORAGE",
        message: "アップロード済みのファイルが見つかりません",
        diagnostic: mediaDiagnostic(stage, undefined, "object_missing"),
      };
    }
    stage = "CONFIRM_UPDATE";
    const result = await updateUploaded(supabase, row.id);
    return !result.error
      ? { ok: true, id: row.id, uploaded: true }
      : {
          ok: false,
          category: "UNKNOWN",
          message: "状態を更新できませんでした",
          diagnostic: mediaDiagnostic(
            stage,
            { ...result.error, status: result.status },
            "server_error",
          ),
        };
  } catch (error) {
    unstable_rethrow(error);
    return {
      ok: false,
      category: stage === "CONFIRM_AUTH" ? "AUTHENTICATION" : "UNKNOWN",
      message: "送信に失敗しました",
      diagnostic: mediaDiagnostic(
        stage,
        error,
        stage === "CONFIRM_AUTH" ? "auth_error" : "server_error",
      ),
    };
  }
}

const imageDerivativeSchema = z.object({
  media_id: z.uuid(),
  observation_id: z.uuid(),
  kind: z.enum(["preview", "thumbnail"]),
  profile_version: z.literal(IMAGE_DERIVATIVE_PROFILE_VERSION),
});

const derivativeMetadataSchema = imageDerivativeSchema.extend({
  mime_type: z.literal("image/webp"),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  byte_size: z.number().int().positive(),
});

export type PreparedImageDerivative = {
  bucket: string;
  storage_path: string;
  uploaded: boolean;
  registered: boolean;
};

/** Reconcile the deterministic object and append-only row before a retry uploads anything. */
export async function prepareImageDerivativeUpload(
  raw: unknown,
): Promise<SyncResult<PreparedImageDerivative>> {
  const parsed = derivativeMetadataSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, category: "VALIDATION", message: "不正な要求です" };
  try {
    const { supabase, user } = await verifySession();
    const input = parsed.data;
    const lifecycleError = await observationWriteError(supabase, input.observation_id);
    if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };
    const { data: media } = await supabase
      .from("media_assets")
      .select("id, observation_id, storage_bucket, media_type, upload_status")
      .eq("id", input.media_id)
      .maybeSingle();
    if (
      !media ||
      media.observation_id !== input.observation_id ||
      media.media_type !== "image" ||
      media.upload_status !== "uploaded"
    )
      return { ok: false, category: "VALIDATION", message: "画像原本を確認できません" };
    const storage_path = buildDerivativeStoragePath(
      user.id,
      input.observation_id,
      input.media_id,
      input.profile_version,
      input.kind,
    );
    const { data: row } = await supabase
      .from("media_derivatives")
      .select("storage_path, mime_type, width, height, byte_size")
      .eq("media_asset_id", input.media_id)
      .eq("kind", input.kind)
      .eq("profile_version", input.profile_version)
      .maybeSingle();
    if (row) {
      if (
        row.storage_path !== storage_path ||
        row.mime_type !== input.mime_type ||
        row.width !== input.width ||
        row.height !== input.height ||
        row.byte_size !== input.byte_size
      )
        return { ok: false, category: "VALIDATION", message: "派生画像の登録内容が一致しません" };
      const { data: exists, error } = await supabase.storage
        .from(media.storage_bucket)
        .exists(storage_path);
      if (error || !exists)
        return { ok: false, category: "STORAGE", message: "登録済みの派生画像が見つかりません" };
      return {
        ok: true,
        bucket: media.storage_bucket,
        storage_path,
        uploaded: true,
        registered: true,
      };
    }
    const { data: uploaded, error } = await supabase.storage
      .from(media.storage_bucket)
      .exists(storage_path);
    // Storage's exists() deliberately returns data: false *and* its 400/404 error
    // for an absent object. That is the normal first-upload path when no metadata
    // row exists yet; only other Storage errors prevent a new immutable upload.
    if (error && error.status !== 400 && error.status !== 404)
      return { ok: false, category: "STORAGE", message: "派生画像を確認できません" };
    return {
      ok: true,
      bucket: media.storage_bucket,
      storage_path,
      uploaded: Boolean(uploaded),
      registered: false,
    };
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, category: "UNKNOWN", message: "派生画像を準備できません" };
  }
}

/** Verify the immutable object, then idempotently register its append-only metadata row. */
export async function confirmImageDerivativeUpload(
  raw: unknown,
): Promise<SyncResult<{ registered: true }>> {
  const parsed = derivativeMetadataSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, category: "VALIDATION", message: "不正な要求です" };
  try {
    const { supabase, user } = await verifySession();
    const input = parsed.data;
    const lifecycleError = await observationWriteError(supabase, input.observation_id);
    if (lifecycleError) return { ok: false, category: "VALIDATION", message: lifecycleError };
    const { data: media } = await supabase
      .from("media_assets")
      .select("id, observation_id, storage_bucket, media_type, upload_status")
      .eq("id", input.media_id)
      .maybeSingle();
    if (
      !media ||
      media.observation_id !== input.observation_id ||
      media.media_type !== "image" ||
      media.upload_status !== "uploaded"
    )
      return { ok: false, category: "VALIDATION", message: "画像原本を確認できません" };
    const storage_path = buildDerivativeStoragePath(
      user.id,
      input.observation_id,
      input.media_id,
      input.profile_version,
      input.kind,
    );
    const { data: exists, error: storageError } = await supabase.storage
      .from(media.storage_bucket)
      .exists(storage_path);
    if (storageError || !exists)
      return { ok: false, category: "STORAGE", message: "派生画像が見つかりません" };
    const row = {
      media_asset_id: input.media_id,
      kind: input.kind,
      profile_version: input.profile_version,
      storage_path,
      mime_type: input.mime_type,
      width: input.width,
      height: input.height,
      byte_size: input.byte_size,
      source_time_ms: null,
    };
    const { error } = await supabase.from("media_derivatives").insert(row);
    if (!error) return { ok: true, registered: true };
    if (error.code !== "23505")
      return { ok: false, category: "UNKNOWN", message: "派生画像を登録できません" };
    const { data: existing } = await supabase
      .from("media_derivatives")
      .select("storage_path, mime_type, width, height, byte_size")
      .eq("media_asset_id", input.media_id)
      .eq("kind", input.kind)
      .eq("profile_version", input.profile_version)
      .maybeSingle();
    if (
      existing?.storage_path === row.storage_path &&
      existing.mime_type === row.mime_type &&
      existing.width === row.width &&
      existing.height === row.height &&
      existing.byte_size === row.byte_size
    )
      return { ok: true, registered: true };
    return { ok: false, category: "VALIDATION", message: "派生画像の登録内容が一致しません" };
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, category: "UNKNOWN", message: "派生画像を登録できません" };
  }
}
