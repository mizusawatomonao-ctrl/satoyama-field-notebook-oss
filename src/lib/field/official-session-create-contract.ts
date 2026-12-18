import { z } from "zod";
import { startSurveySchema } from "./schemas";
import { isValidTimeZone, wallTimeToInstant } from "@/lib/time/zoned";

export const officialCreateFields = [
  "program_id",
  "site_id",
  "location_id",
  "start_mode",
  "started_at",
  "time_zone",
  "weather",
  "air_temperature_c",
  "notes",
  "client_sync_id",
] as const;

export const officialCreateSchema = startSurveySchema
  .extend({
    program_id: z.uuid(),
    start_mode: z.enum(["server_time", "explicit"]),
    started_at: z.string().max(19),
    time_zone: z.string().trim().min(1).max(64).refine(isValidTimeZone),
  })
  .superRefine((input, ctx) => {
    if (input.start_mode === "explicit" && !wallTimeToInstant(input.started_at, input.time_zone))
      ctx.addIssue({ code: "custom", path: ["started_at"], message: "開始日時が不正です。" });
  });

export type OfficialCreateResult =
  | { redirectTo: string; surveyId: string }
  | { error: string; kind: "invalid" | "denied" | "conflict" | "uncertain" | "disposed" };

export const uncertainCreateMessage =
  "作成結果を確認できません。同じ操作を再試行してください。入力を変更する場合は、新しい操作を開始してください。";

// Only request values, never discovered labels or authority, survive a reload.
export const officialCreateStorageKey = "official-session-create:v1";
export const savedCreateOperationSchema = z
  .object({
    id: z.uuid(),
    surveyId: z.uuid().optional(),
    values: z
      .object(
        Object.fromEntries(
          officialCreateFields.map((key) => [key, z.string().max(4000)]),
        ) as Record<(typeof officialCreateFields)[number], z.ZodString>,
      )
      .strict(),
  })
  .strict()
  .refine((op) => op.id === op.values.client_sync_id);
export type SavedCreateOperation = z.infer<typeof savedCreateOperationSchema>;

export function readSavedCreateOperation(value: string | null): SavedCreateOperation | null {
  try {
    const parsed = savedCreateOperationSchema.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function operationFormData(operation: SavedCreateOperation) {
  const data = new FormData();
  for (const key of officialCreateFields) data.set(key, operation.values[key]);
  return data;
}
