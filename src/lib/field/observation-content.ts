import type { ObservationPresence } from "@/lib/supabase/database.types";

export type ObservationContentCandidate = {
  current_vernacular_name?: string | null;
  current_scientific_name?: string | null;
  taxonomic_group?: string | null;
  abundance_text?: string | null;
  notes?: string | null;
  count_value?: string | number | null;
  presence?: ObservationPresence | string | null;
};

const hasText = (value: string | null | undefined) => Boolean(value?.trim());

/**
 * Content that can help someone understand or identify an observation later.
 * Time, the default `present` value, identification defaults, visibility, and
 * the initially selected place deliberately do not count as evidence.
 */
export function hasSubstantiveObservationContent(
  observation: ObservationContentCandidate,
  hasAttachment: boolean,
): boolean {
  return (
    hasAttachment ||
    hasText(observation.current_vernacular_name) ||
    hasText(observation.current_scientific_name) ||
    hasText(observation.taxonomic_group) ||
    hasText(observation.abundance_text) ||
    hasText(observation.notes) ||
    (observation.count_value !== null &&
      observation.count_value !== undefined &&
      String(observation.count_value).trim() !== "") ||
    (Boolean(observation.presence) && observation.presence !== "present")
  );
}
