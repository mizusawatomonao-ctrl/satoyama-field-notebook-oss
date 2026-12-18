"use server";

import { V1_READ_ONLY_MESSAGE } from "./v1-read-only";
import { addLocation, saveSite } from "./site-access";
import { getSessionPlaceSummary } from "./session-place";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { unstable_rethrow } from "next/navigation";
import {
  archiveRecoveryError,
  parseArchiveRequest,
  type ArchiveOperation,
} from "./archive-recovery";
import {
  observationWriteError,
  surveyWriteError,
  surveyPlaceWriteError,
} from "./archive-write-guard";
import { verifySession } from "@/lib/auth/dal";
import { wallTimeToInstant } from "@/lib/time/zoned";
import {
  correctObservationPlaceSchema,
  correctObservationSurveySchema,
  correctObservationTimeSchema,
  correctSurveyPlaceSchema,
  createObservationSchema,
  endSurveySchema,
  firstIssueMessage,
  locationSchema,
  siteSchema,
  startSurveySchema,
  updateObservationSchema,
  updateSiteSchema,
  type FormState,
  type ObservationFields,
} from "./schemas";

/**
 * Server Actions for the Phase 2 field flow. Every write goes through the
 * caller's Supabase session, so RLS is the authorization boundary; the DB
 * triggers enforce site/location/survey consistency. Errors shown to the user
 * are generic — Postgres messages are never echoed.
 */

function parse<T extends z.ZodType>(schema: T, formData: FormData): z.infer<T> | { error: string } {
  const raw: Record<string, FormDataEntryValue> = {};
  for (const [k, v] of formData.entries()) raw[k] = v;
  const result = schema.safeParse(raw);
  return result.success ? result.data : { error: firstIssueMessage(result.error) };
}

function isError(x: unknown): x is { error: string } {
  return typeof x === "object" && x !== null && "error" in x;
}

export async function createSite(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(siteSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const { data, error } = await supabase.from("sites").insert(input).select("id").single();
  if (error || !data) return { error: "サイトを保存できませんでした。" };
  revalidatePath("/sites");
  redirect(`/sites/${data.id}`);
}

export async function createLocation(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(locationSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const { error } = await addLocation(supabase, input);
  if (error) {
    return {
      error:
        error.code === "23505"
          ? "同じコードの地点がこのサイトに既にあります。"
          : "地点を保存できませんでした。",
    };
  }
  revalidatePath(`/sites/${input.site_id}`);
  return {};
}

export async function updateLocation(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(locationSchema.extend({ location_id: z.uuid() }), formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const { error } = await supabase.rpc("correct_unused_location", {
    p_site_id: input.site_id,
    p_location_id: input.location_id,
    p_parent_location_id: input.parent_location_id,
    p_location_type: input.location_type,
    p_code: input.code,
    p_name: input.name,
  });
  if (error) {
    return {
      error:
        error.code === "23505"
          ? "同じコードの地点がこのサイトに既にあります。"
          : error.code === "23514"
            ? "親地点の指定を確認してください。"
            : "この地点を編集できません。現在の管理権限と未使用であることを確認してください。",
    };
  }
  revalidatePath(`/sites/${input.site_id}`);
  redirect(`/sites/${input.site_id}`);
}

export async function correctProgramName(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(
    z.object({
      program_id: z.uuid(),
      expected_name: z.string().min(1),
      name: z.string().trim().min(1, "Program名を入力してください。").max(200),
      reason: z.string().trim().min(1, "訂正理由を入力してください。").max(2000),
    }),
    formData,
  );
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const { error } = await supabase.rpc("correct_program_name", {
    p_program_id: input.program_id,
    p_expected_name: input.expected_name,
    p_name: input.name,
    p_reason: input.reason,
  });
  if (error) {
    return {
      error:
        error.code === "40001"
          ? "Program名が変更されました。ページを再読み込みして確認してください。"
          : "Program名を保存できませんでした。",
    };
  }
  revalidatePath("/management/sessions");
  return {};
}

export async function updateOfficialSurveyMetadata(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const input = parse(
    startSurveySchema
      .pick({
        weather: true,
        air_temperature_c: true,
        notes: true,
      })
      .extend({
        survey_id: z.uuid(),
        updated_at: z.iso.datetime({ offset: true }),
      }),
    formData,
  );
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const { error } = await supabase.rpc("update_official_survey_metadata", {
    p_survey_id: input.survey_id,
    p_expected_updated_at: input.updated_at,
    p_weather: input.weather,
    p_air_temperature_c: input.air_temperature_c,
    p_notes: input.notes,
  });
  if (error) {
    return {
      error:
        error.code === "40001"
          ? "調査情報が変更されました。ページを再読み込みして確認してください。"
          : "調査情報を保存できませんでした。",
    };
  }
  revalidatePath(`/surveys/${input.survey_id}`);
  revalidatePath(`/management/sessions/${input.survey_id}`);
  return {};
}

export async function startSurvey(_prev: FormState, formData: FormData): Promise<FormState> {
  void _prev;
  void formData;
  await verifySession();
  return { error: V1_READ_ONLY_MESSAGE };
}

export async function endSurvey(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(endSurveySchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const lifecycleError = await surveyWriteError(supabase, input.survey_id);
  if (lifecycleError) return { error: lifecycleError };
  const { data: survey } = await supabase
    .from("surveys")
    .select("time_zone, started_at")
    .eq("id", input.survey_id)
    .maybeSingle();
  if (!survey) return { error: "調査が見つかりません。" };
  const endedAt = wallTimeToInstant(input.ended_at, survey.time_zone);
  if (!endedAt) return { error: "終了日時が不正です。" };
  if (endedAt.getTime() < new Date(survey.started_at).getTime()) {
    return { error: "終了日時は開始日時以降にしてください。" };
  }
  const { data: changed, error } = await supabase
    .from("surveys")
    .update({ ended_at: endedAt.toISOString() })
    .eq("id", input.survey_id)
    .select("id")
    .maybeSingle();
  if (error || !changed) return { error: "調査を終了できませんでした。" };
  revalidatePath("/");
  revalidatePath(`/surveys/${input.survey_id}`);
  return {};
}

function toObservationRow(input: ObservationFields, observedAt: Date) {
  return {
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
  };
}

export async function createObservation(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(createObservationSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const lifecycleError = await surveyWriteError(supabase, input.survey_id);
  if (lifecycleError) return { error: lifecycleError };
  const { data: survey } = await supabase
    .from("surveys")
    .select("id, time_zone")
    .eq("id", input.survey_id)
    .maybeSingle();
  if (!survey) return { error: "調査が見つかりません。" };
  const observedAt = wallTimeToInstant(input.observed_at, survey.time_zone);
  if (!observedAt) return { error: "観察日時が不正です。" };
  const { error } = await supabase
    .from("observations")
    .insert({ survey_id: survey.id, ...toObservationRow(input, observedAt) });
  if (error) return { error: "観察を保存できませんでした。" };
  revalidatePath(`/surveys/${survey.id}`);
  return {};
}

export async function updateObservation(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(updateObservationSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const lifecycleError = await observationWriteError(supabase, input.observation_id);
  if (lifecycleError) return { error: lifecycleError };
  const { data: existing } = await supabase
    .from("observations")
    .select("id, survey_id")
    .eq("id", input.observation_id)
    .maybeSingle();
  if (!existing) return { error: "観察が見つかりません。" };
  // observed_at and location_id are excluded: they are reason-required
  // corrections with their own history (correctObservationTime / correctObservationPlace).
  const { data: changed, error } = await supabase
    .from("observations")
    .update({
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
    .eq("id", input.observation_id)
    .select("id")
    .maybeSingle();
  if (error || !changed) return { error: "観察を更新できませんでした。" };
  revalidatePath(`/surveys/${existing.survey_id}`);
  redirect(`/surveys/${existing.survey_id}`);
}

async function changeArchiveState(
  operation: ArchiveOperation,
  formData: FormData,
): Promise<FormState> {
  const input = parseArchiveRequest(operation, formData);
  if ("error" in input) return input;
  const { supabase } = await verifySession();
  const writeError = operation.endsWith("observation")
    ? await observationWriteError(supabase, input.target_id)
    : await surveyWriteError(supabase, input.target_id);
  if (writeError) return { error: writeError };
  const reason = { p_reason: input.reason, p_request_id: input.request_id };
  try {
    // 0035 alone decides authorization, current lifecycle and receipt replay.
    const result =
      operation === "archive_observation"
        ? await supabase.rpc("archive_observation_v1", {
            p_observation_id: input.target_id,
            ...reason,
          })
        : operation === "restore_observation"
          ? await supabase.rpc("restore_observation_v1", {
              p_observation_id: input.target_id,
              ...reason,
            })
          : operation === "archive_survey"
            ? await supabase.rpc("archive_survey_v1", { p_survey_id: input.target_id, ...reason })
            : await supabase.rpc("restore_survey_v1", { p_survey_id: input.target_id, ...reason });
    if (result.error || !z.uuid().safeParse(result.data).success)
      return { error: archiveRecoveryError(result.error) };
  } catch (error) {
    unstable_rethrow(error);
    return { error: archiveRecoveryError(null) };
  }
  // Also refresh discovery/children after parent transitions or receipt replay.
  revalidatePath("/");
  revalidatePath("/sites/[id]", "page");
  revalidatePath("/surveys/[id]", "page");
  revalidatePath("/surveys/[id]/place", "page");
  revalidatePath("/observations/[id]/edit", "page");
  let destination = `/surveys/${input.target_id}`;
  if (operation.endsWith("observation")) {
    destination = `/observations/${input.target_id}/edit`;
    try {
      // Navigation only, after the authoritative RPC receipt. Never trust a client parent.
      const { data, error } = await supabase
        .from("observations")
        .select("survey_id")
        .eq("id", input.target_id)
        .maybeSingle();
      const parent = z.object({ survey_id: z.uuid() }).safeParse(data);
      if (!error && parent.success) destination = `/surveys/${parent.data.survey_id}`;
    } catch (error) {
      unstable_rethrow(error);
      // A routing failure must not turn a confirmed success into an uncertain operation.
    }
  }
  redirect(destination);
}

export async function archiveObservation(_prev: FormState, form: FormData): Promise<FormState> {
  return changeArchiveState("archive_observation", form);
}
export async function restoreObservation(_prev: FormState, form: FormData): Promise<FormState> {
  return changeArchiveState("restore_observation", form);
}
export async function archiveSurvey(_prev: FormState, form: FormData): Promise<FormState> {
  return changeArchiveState("archive_survey", form);
}
export async function restoreSurvey(_prev: FormState, form: FormData): Promise<FormState> {
  return changeArchiveState("restore_survey", form);
}

export async function updateSite(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(updateSiteSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const error = await saveSite(supabase, input);
  if (error) return { error };
  revalidatePath("/");
  revalidatePath("/sites");
  revalidatePath(`/sites/${input.site_id}`);
  redirect(`/sites/${input.site_id}`);
}

/** Map the SQLSTATE / message raised by correct_*_place() to a user message. */
function placeCorrectionError(error: { code?: string; message?: string } | null): string {
  const message = error?.message ?? "";
  if (message.includes("place_change_requires_reason")) return "訂正理由を入力してください。";
  if (message.includes("place_unchanged")) return "場所が変更されていません。";
  const orphans = /observations_outside_new_site:(\d+)/.exec(message);
  if (orphans) {
    return `この調査には旧サイトの地点が設定された観察が ${orphans[1]} 件あります。先に各観察の地点を訂正してください。`;
  }
  if (error?.code === "P0002") return "調査が見つかりません。";
  if (error?.code === "23503" || error?.code === "23514") {
    return "選択したサイト／地点の組み合わせが正しくありません。";
  }
  return "場所を訂正できませんでした。";
}

export async function correctSurveyPlace(_prev: FormState, formData: FormData): Promise<FormState> {
  const input = parse(correctSurveyPlaceSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const lifecycleError = await surveyPlaceWriteError(supabase, input.survey_id);
  if (lifecycleError) return { error: lifecycleError };
  const { error } = await supabase.rpc("correct_survey_place", {
    p_survey_id: input.survey_id,
    p_site_id: input.site_id,
    p_location_id: input.location_id,
    p_reason: input.reason,
  });
  if (error) return { error: placeCorrectionError(error) };
  revalidatePath("/");
  revalidatePath(`/surveys/${input.survey_id}`);
  revalidatePath(`/surveys/${input.survey_id}/place`);
  const readable = await getSessionPlaceSummary(supabase, input.survey_id);
  redirect(
    readable ? `/surveys/${input.survey_id}` : `/surveys/${input.survey_id}/place?corrected=1`,
  );
}

export async function correctObservationPlace(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const input = parse(correctObservationPlaceSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const lifecycleError = await observationWriteError(supabase, input.observation_id);
  if (lifecycleError) return { error: lifecycleError };
  const { data: observation } = await supabase
    .from("observations")
    .select("survey_id")
    .eq("id", input.observation_id)
    .maybeSingle();
  if (!observation) return { error: "観察が見つかりません。" };
  const { error } = await supabase.rpc("correct_observation_place", {
    p_observation_id: input.observation_id,
    p_location_id: input.location_id,
    p_reason: input.reason,
  });
  if (error) return { error: placeCorrectionError(error) };
  revalidatePath(`/surveys/${observation.survey_id}`);
  revalidatePath(`/observations/${input.observation_id}/edit`);
  redirect(`/surveys/${observation.survey_id}`);
}

export async function correctObservationSurvey(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const input = parse(correctObservationSurveySchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const writeError = await observationWriteError(supabase, input.observation_id);
  if (writeError) return { error: writeError };
  const { error } = await supabase.rpc("correct_observation_survey_v1", {
    p_observation_id: input.observation_id,
    p_old_survey_id: input.old_survey_id,
    p_new_survey_id: input.new_survey_id,
    p_reason: input.reason,
    p_request_id: input.request_id,
  });
  if (error) {
    const message = error.message ?? "";
    if (message.includes("survey_correction_location_site_mismatch")) {
      return {
        error:
          "観察地点が移動先Siteに属しません。先に地点を理由付きで「地点なし」に訂正し、所属調査を移してから移動先Siteの地点を理由付きで設定してください。",
      };
    }
    if (message.includes("survey_correction_source_changed")) {
      return { error: "所属調査が別の操作で変更されました。ページを再読み込みしてください。" };
    }
    if (message.includes("survey_correction_archived_site")) {
      return { error: "アーカイブ済みSiteの調査へは訂正できません。" };
    }
    if (error.code === "23505") {
      return { error: "この保存操作は別の内容で使われています。ページを再読み込みしてください。" };
    }
    if (error.code === "P0002" || error.code === "42501") {
      return {
        error: "この観察または移動先調査は訂正できません。ページを再読み込みしてください。",
      };
    }
    return { error: "所属調査を訂正できませんでした。ページを再読み込みして確認してください。" };
  }
  revalidatePath("/");
  revalidatePath(`/surveys/${input.old_survey_id}`);
  revalidatePath(`/surveys/${input.new_survey_id}`);
  revalidatePath(`/observations/${input.observation_id}/edit`);
  redirect(`/observations/${input.observation_id}/edit?survey_corrected=1`);
}

export async function correctObservationTime(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const input = parse(correctObservationTimeSchema, formData);
  if (isError(input)) return input;
  const { supabase } = await verifySession();
  const lifecycleError = await observationWriteError(supabase, input.observation_id);
  if (lifecycleError) return { error: lifecycleError };
  const { data: observation } = await supabase
    .from("observations")
    .select("survey_id")
    .eq("id", input.observation_id)
    .maybeSingle();
  if (!observation) return { error: "観察が見つかりません。" };
  const { data: survey } = await supabase
    .from("surveys")
    .select("time_zone")
    .eq("id", observation.survey_id)
    .maybeSingle();
  if (!survey) return { error: "調査が見つかりません。" };
  const observedAt = wallTimeToInstant(input.observed_at, survey.time_zone);
  if (!observedAt) return { error: "観察日時が不正です。" };
  const { error } = await supabase.rpc("correct_observation_time", {
    p_observation_id: input.observation_id,
    p_observed_at: observedAt.toISOString(),
    p_source: input.observed_at_source,
    p_reason: input.reason,
  });
  if (error) {
    const m = error.message ?? "";
    if (m.includes("time_change_requires_reason")) return { error: "訂正理由を入力してください。" };
    if (m.includes("time_unchanged")) return { error: "日時・出所が変更されていません。" };
    if (error.code === "P0002") return { error: "観察が見つかりません。" };
    return { error: "日時を訂正できませんでした。" };
  }
  revalidatePath(`/surveys/${observation.survey_id}`);
  revalidatePath(`/observations/${input.observation_id}/edit`);
  redirect(`/surveys/${observation.survey_id}`);
}
