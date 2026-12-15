import { z } from "zod";
import { LOCATION_TYPES } from "./schemas";

const instant = z.iso.datetime({ offset: true });
const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const role = z.enum(["viewer", "contributor"]);
const status = z.enum(["active", "revoked"]);
const timeZone = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat("ja-JP", { timeZone: value });
    return true;
  } catch {
    return false;
  }
});

export const leaderProgramSchema = z.object({ program_id: z.uuid(), name: z.string() }).strict();
export const managementProgramSchema = leaderProgramSchema.extend({
  state: z.enum(["active", "archived"]),
});
export const managementPlaceSchema = z
  .object({
    field_name: z.string(),
    location: z
      .object({
        name: z.string(),
        code: z.string().nullable(),
        location_type: z.enum(LOCATION_TYPES).nullable(),
        archived: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();
const sessionShape = {
  survey_id: z.uuid(),
  session_code: z.uuid(),
  program_id: z.uuid(),
  program_name: z.string(),
  place: managementPlaceSchema,
  started_at: instant,
  ended_at: instant.nullable(),
  field_end: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("known"), at: instant }).strict(),
      z.object({ mode: z.literal("unknown"), at: z.null() }).strict(),
    ])
    .nullable(),
  time_zone: timeZone,
  state: z.enum(["open", "ended", "archived"]),
};
type SessionShape = z.infer<z.ZodObject<typeof sessionShape>>;
function validSession(s: SessionShape) {
  if (s.session_code !== s.survey_id) return false;
  if (s.state === "open") return s.ended_at === null && s.field_end === null;
  if (s.field_end === null || (s.state === "ended" && s.ended_at === null)) return false;
  return (
    s.field_end.mode === "unknown" ||
    (s.ended_at !== null &&
      Date.parse(s.started_at) <= Date.parse(s.field_end.at) &&
      Date.parse(s.field_end.at) <= Date.parse(s.ended_at))
  );
}
export const managedSessionSummarySchema = z.object(sessionShape).strict().refine(validSession);
export const sessionManagementContextSchema = z
  .object({
    ...sessionShape,
    field_end_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(validSession);

export const safeRosterEntrySchema = z
  .object({
    participant_code: z.uuid(),
    role,
    stored_status: status,
    effective_status: z.enum(["active", "revoked", "expired", "scheduled"]),
    valid_from: instant,
    valid_until: instant.nullable(),
    generation,
  })
  .strict()
  .refine((m) => m.valid_until === null || Date.parse(m.valid_from) < Date.parse(m.valid_until));
export const sessionRosterSchema = z
  .object({ evaluated_at: instant, time_zone: timeZone, entries: z.array(safeRosterEntrySchema) })
  .strict()
  .refine((r) => new Set(r.entries.map((e) => e.participant_code)).size === r.entries.length);
export const membershipReconciliationReceiptSchema = z
  .object({
    evaluated_at: instant,
    projection: safeRosterEntrySchema.nullable(),
    latest_event: z
      .object({
        action: z.enum(["granted", "role_changed", "revoked"]),
        generation,
        role_after: role.nullable(),
        status_after: status,
        valid_from: instant,
        valid_until: instant.nullable(),
        occurred_at: instant,
        actor_is_current: z.boolean(),
        reason_matches: z.boolean(),
      })
      .strict()
      .refine(
        (e) =>
          (e.valid_until === null || Date.parse(e.valid_from) < Date.parse(e.valid_until)) &&
          (e.action === "revoked"
            ? e.role_after === null && e.status_after === "revoked"
            : e.role_after !== null && e.status_after === "active"),
      )
      .nullable(),
  })
  .strict();

export type LeaderProgram = z.infer<typeof leaderProgramSchema>;
export type ManagementProgram = z.infer<typeof managementProgramSchema>;
export type ManagedSessionSummary = z.infer<typeof managedSessionSummarySchema>;
export type SessionManagementContext = z.infer<typeof sessionManagementContextSchema>;
export type SafeRosterEntry = z.infer<typeof safeRosterEntrySchema>;
export type SessionRoster = z.infer<typeof sessionRosterSchema>;
// Read-only evidence. No field in this type proves that an HTTP request committed.
export type MembershipReconciliationReceipt = z.infer<typeof membershipReconciliationReceiptSchema>;
