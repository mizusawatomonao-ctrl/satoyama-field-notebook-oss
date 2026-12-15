import { z } from "zod";
import { LOCATION_TYPES } from "./schemas";

const instant = z.iso.datetime({ offset: true });
const source = z.enum([
  "device_clock",
  "exif",
  "exif_assumed_zone",
  "filename",
  "file_time",
  "supporting_evidence",
  "manual",
  "unknown",
]);
export const viewerPlaceSchema = z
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
export const viewerSessionSchema = z
  .object({
    survey_id: z.uuid(),
    started_at: instant,
    ended_at: instant.nullable(),
    field_end: z
      .discriminatedUnion("mode", [
        z.object({ mode: z.literal("known"), at: instant }).strict(),
        z.object({ mode: z.literal("unknown"), at: z.null() }).strict(),
      ])
      .nullable(),
    time_zone: z.string().refine((value) => {
      try {
        new Intl.DateTimeFormat("ja-JP", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }),
    weather: z.string().nullable(),
    air_temperature_c: z.number().finite().nullable(),
    state: z.enum(["open", "ended", "archived"]),
    place: viewerPlaceSchema,
  })
  .strict()
  .refine((s) => {
    if (s.state === "open") return s.ended_at === null && s.field_end === null;
    if (s.field_end === null || (s.state === "ended" && s.ended_at === null)) return false;
    return (
      s.field_end.mode === "unknown" ||
      (s.ended_at !== null &&
        Date.parse(s.started_at) <= Date.parse(s.field_end.at) &&
        Date.parse(s.field_end.at) <= Date.parse(s.ended_at))
    );
  });
export const viewerObservationSchema = z
  .object({
    observation_id: z.uuid(),
    survey_id: z.uuid(),
    observed_at: instant,
    observed_at_source: source,
    current_scientific_name: z.string().nullable(),
    current_vernacular_name: z.string().nullable(),
    taxonomic_group: z.string().nullable(),
    presence: z.enum(["present", "absent", "uncertain"]),
    count_value: z.number().int().nonnegative().nullable(),
    count_basis: z.enum(["exact", "estimate", "minimum", "not_counted"]),
    abundance_text: z.string().nullable(),
    participant_entered_identification_status: z.enum(["unidentified", "provisional", "confirmed"]),
    place: viewerPlaceSchema,
  })
  .strict()
  .refine((o) => (o.count_basis === "not_counted") === (o.count_value === null));
const placeHistory = z
  .object({
    target_kind: z.enum(["survey", "observation"]),
    observation_id: z.uuid().nullable(),
    changed_at: instant,
    old_place: viewerPlaceSchema,
    new_place: viewerPlaceSchema,
  })
  .strict()
  .refine((e) => (e.target_kind === "survey") === (e.observation_id === null));
const timeHistory = z
  .object({
    observation_id: z.uuid(),
    old_observed_at: instant,
    new_observed_at: instant,
    old_source: source,
    new_source: source,
    changed_at: instant,
  })
  .strict();
const histories = { place_history: z.array(placeHistory), time_history: z.array(timeHistory) };
export const sessionViewerSchema = z
  .object({
    session: viewerSessionSchema,
    observations: z.array(viewerObservationSchema),
    ...histories,
  })
  .strict()
  .refine((payload) => {
    const ids = new Set(payload.observations.map((o) => o.observation_id));
    return (
      ids.size === payload.observations.length &&
      payload.observations.every((o) => o.survey_id === payload.session.survey_id) &&
      payload.place_history.every((e) => e.observation_id === null || ids.has(e.observation_id)) &&
      payload.time_history.every((e) => ids.has(e.observation_id))
    );
  });
export const observationViewerSchema = z
  .object({
    session: viewerSessionSchema,
    observation: viewerObservationSchema,
    ...histories,
  })
  .strict()
  .refine(
    (p) =>
      p.observation.survey_id === p.session.survey_id &&
      p.place_history.every((e) => e.observation_id === p.observation.observation_id) &&
      p.time_history.every((e) => e.observation_id === p.observation.observation_id),
  );
export type ViewerPlace = z.infer<typeof viewerPlaceSchema>;
export type ViewerSession = z.infer<typeof viewerSessionSchema>;
export type ViewerObservation = z.infer<typeof viewerObservationSchema>;
export type SessionViewer = z.infer<typeof sessionViewerSchema>;
export type ObservationViewer = z.infer<typeof observationViewerSchema>;
