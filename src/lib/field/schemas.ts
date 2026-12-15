import { z } from "zod";

/** Form-input schemas shared by server actions. Empty strings become null. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v));

const uuid = z.uuid();
const optionalUuid = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : v))
  .pipe(uuid.nullable());

const wallTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/, "日時の形式が不正です");
const timeZone = z.string().trim().min(1).max(64);

const optionalNumber = (min: number, max: number) =>
  z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : Number(v)))
    .pipe(z.number().min(min).max(max).nullable());

export const LOCATION_TYPES = [
  "area",
  "subarea",
  "route",
  "transect",
  "camera_station",
  "monitoring_point",
  "other",
] as const;

export const LOCATION_TYPE_LABELS: Record<(typeof LOCATION_TYPES)[number], string> = {
  area: "エリア",
  subarea: "サブエリア",
  route: "ルート",
  transect: "トランセクト",
  camera_station: "カメラ設置点",
  monitoring_point: "モニタリング地点",
  other: "その他",
};

export const siteSchema = z.object({
  name: z.string().trim().min(1, "サイト名は必須です").max(200),
  description: optionalText(4000),
});

export const updateSiteSchema = z.object({
  site_id: uuid,
  name: z.string().trim().min(1, "サイト名は必須です").max(200),
  description: optionalText(4000),
});

const changeReason = z
  .string()
  .trim()
  .min(1, "訂正理由を入力してください")
  .max(2000, "訂正理由は 2000 文字以内にしてください");

export const correctSurveyPlaceSchema = z.object({
  survey_id: uuid,
  site_id: uuid,
  location_id: optionalUuid,
  reason: changeReason,
});

export const correctObservationPlaceSchema = z.object({
  observation_id: uuid,
  location_id: optionalUuid,
  reason: changeReason,
});

export const SURVEY_CORRECTION_REASON_VALUES = [
  "wrong_date",
  "wrong_place",
  "source_record_review",
  "other",
] as const;
export const SURVEY_CORRECTION_REASON_LABELS: Record<
  (typeof SURVEY_CORRECTION_REASON_VALUES)[number],
  string
> = {
  wrong_date: "調査日を選び間違えた",
  wrong_place: "場所が異なる調査を選んだ",
  source_record_review: "原記録との照合で訂正",
  other: "その他",
};

export const correctObservationSurveySchema = z
  .object({
    observation_id: uuid,
    old_survey_id: uuid,
    new_survey_id: uuid,
    request_id: uuid,
    reason_code: z.enum(SURVEY_CORRECTION_REASON_VALUES, {
      error: "訂正理由を選んでください",
    }),
    reason_other: optionalText(1995),
  })
  .superRefine((input, ctx) => {
    if (input.reason_code === "other" && !input.reason_other) {
      ctx.addIssue({
        code: "custom",
        path: ["reason_other"],
        message: "「その他」の具体的な理由を入力してください",
      });
    }
  })
  .transform((input) => ({
    ...input,
    reason:
      input.reason_code === "other"
        ? `その他: ${input.reason_other}`
        : SURVEY_CORRECTION_REASON_LABELS[input.reason_code],
  }));

export const locationSchema = z.object({
  site_id: uuid,
  parent_location_id: optionalUuid,
  location_type: z.enum(LOCATION_TYPES),
  code: optionalText(50),
  name: z.string().trim().min(1, "地点名は必須です").max(200),
});

export const startSurveySchema = z.object({
  site_id: uuid,
  client_sync_id: uuid,
  location_id: optionalUuid,
  started_at: wallTime,
  time_zone: timeZone,
  weather: optionalText(200),
  air_temperature_c: optionalNumber(-60, 70),
  notes: optionalText(4000),
});

export const endSurveySchema = z.object({
  survey_id: uuid,
  ended_at: wallTime,
});

export const PRESENCE_VALUES = ["present", "absent", "uncertain"] as const;
export const PRESENCE_LABELS: Record<(typeof PRESENCE_VALUES)[number], string> = {
  present: "確認した",
  absent: "探したが見つからず",
  uncertain: "不確か",
};

export const COUNT_BASIS_VALUES = ["exact", "estimate", "minimum", "not_counted"] as const;
export const COUNT_BASIS_LABELS: Record<(typeof COUNT_BASIS_VALUES)[number], string> = {
  exact: "実数",
  estimate: "推定",
  minimum: "最低",
  not_counted: "数えていない",
};

export const IDENTIFICATION_STATUS_VALUES = ["unidentified", "provisional", "confirmed"] as const;
export const IDENTIFICATION_STATUS_LABELS: Record<
  (typeof IDENTIFICATION_STATUS_VALUES)[number],
  string
> = {
  unidentified: "未同定",
  provisional: "暫定",
  confirmed: "確定",
};

export const LOCATION_VISIBILITY_VALUES = ["exact", "approximate", "hidden"] as const;
export const LOCATION_VISIBILITY_LABELS: Record<
  (typeof LOCATION_VISIBILITY_VALUES)[number],
  string
> = {
  exact: "正確",
  approximate: "おおよそ",
  hidden: "非表示",
};

export const TAXONOMIC_GROUP_SUGGESTIONS = [
  "植物",
  "哺乳類",
  "鳥類",
  "両生類",
  "爬虫類",
  "魚類",
  "チョウ",
  "トンボ",
  "ホタル",
  "昆虫（その他）",
  "クモ",
  "貝",
  "菌類",
  "その他",
];

export const OBSERVED_AT_SOURCE_VALUES = [
  "device_clock",
  "exif",
  "exif_assumed_zone",
  "filename",
  "file_time",
  "supporting_evidence",
  "manual",
  "unknown",
] as const;
export const OBSERVED_AT_SOURCE_LABELS: Record<(typeof OBSERVED_AT_SOURCE_VALUES)[number], string> =
  {
    device_clock: "端末の時計（記録時）",
    exif: "写真の EXIF（タイムゾーン付き）",
    exif_assumed_zone: "写真の EXIF（タイムゾーンを解釈）",
    filename: "ファイル名の日時",
    file_time: "ファイルの更新時刻",
    supporting_evidence: "補助証拠（スクリーンショット等）から転記",
    manual: "手入力",
    unknown: "不明（Phase 3.6 以前の記録）",
  };

const observationFields = {
  location_id: optionalUuid,
  observed_at: wallTime,
  observed_at_source: z.enum(OBSERVED_AT_SOURCE_VALUES).default("device_clock"),
  current_vernacular_name: optionalText(200),
  current_scientific_name: optionalText(200),
  taxonomic_group: optionalText(100),
  presence: z.enum(PRESENCE_VALUES),
  count_value: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : Number(v)))
    .pipe(z.number().int("個体数は整数で入力してください").min(0).max(1_000_000).nullable()),
  count_basis: z.enum(COUNT_BASIS_VALUES),
  abundance_text: optionalText(200),
  identification_status: z.enum(IDENTIFICATION_STATUS_VALUES),
  location_visibility: z.enum(LOCATION_VISIBILITY_VALUES),
  notes: optionalText(4000),
};

export const observationFieldsSchema = z.object(observationFields);
export type ObservationFields = z.infer<typeof observationFieldsSchema>;

/**
 * The same fields AFTER form normalisation (what the Field Queue stores and
 * what sync server actions receive): nullable strings/numbers, not form
 * strings. Server-side ingestion must validate against this shape.
 */
export const normalizedObservationFieldsSchema = z.object({
  location_id: z.uuid().nullable(),
  observed_at: wallTime,
  observed_at_source: z.enum(OBSERVED_AT_SOURCE_VALUES).default("device_clock"),
  current_vernacular_name: z.string().max(200).nullable(),
  current_scientific_name: z.string().max(200).nullable(),
  taxonomic_group: z.string().max(100).nullable(),
  presence: z.enum(PRESENCE_VALUES),
  count_value: z.number().int().min(0).max(1_000_000).nullable(),
  count_basis: z.enum(COUNT_BASIS_VALUES),
  abundance_text: z.string().max(200).nullable(),
  identification_status: z.enum(IDENTIFICATION_STATUS_VALUES),
  location_visibility: z.enum(LOCATION_VISIBILITY_VALUES),
  notes: z.string().max(4000).nullable(),
});

/** Mirrors the DB CHECK constraints so users get a readable message. */
function checkObservation(
  o: Pick<ObservationFields, "count_basis" | "count_value" | "presence">,
  ctx: z.RefinementCtx,
): void {
  if ((o.count_basis === "not_counted") !== (o.count_value === null)) {
    ctx.addIssue({
      code: "custom",
      path: ["count_value"],
      message: "個体数を入力した場合は計数方法を、入力しない場合は「数えていない」を選んでください",
    });
  }
  if (o.presence === "absent" && (o.count_value ?? 0) !== 0) {
    ctx.addIssue({
      code: "custom",
      path: ["count_value"],
      message: "「探したが見つからず」の場合、個体数は 0 か空欄にしてください",
    });
  }
}

export const createObservationSchema = observationFieldsSchema
  .extend({ survey_id: uuid })
  .superRefine(checkObservation);

/** Generic edit: observed_at and location_id are excluded (reason-required corrections). */
export const updateObservationSchema = observationFieldsSchema
  .omit({ observed_at: true, observed_at_source: true, location_id: true })
  .extend({ observation_id: uuid })
  .superRefine(checkObservation);

export const correctObservationTimeSchema = z.object({
  observation_id: uuid,
  observed_at: wallTime,
  observed_at_source: z.enum(OBSERVED_AT_SOURCE_VALUES).exclude(["unknown", "device_clock"]),
  reason: changeReason,
});

export type FormState = { error?: string; fieldErrors?: Record<string, string> };

export function firstIssueMessage(error: z.ZodError): string {
  return error.issues[0]?.message ?? "入力内容を確認してください";
}
