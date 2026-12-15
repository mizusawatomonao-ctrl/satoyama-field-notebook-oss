import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { getObservationViewerSafe, getSessionViewerSafe } from "./session-viewer";
import { getSessionPlaceSummary } from "./session-place";
import type { ViewerSession } from "./session-viewer-contract";

type Client = SupabaseClient<Database>;
const membershipsSchema = z
  .array(
    z
      .object({
        survey_id: z.uuid(),
        role: z.enum(["viewer", "contributor"]),
        status: z.enum(["active", "revoked"]),
      })
      .strict(),
  )
  .refine((rows) => new Set(rows.map((row) => row.survey_id)).size === rows.length);

/** Self-only discovery hints, never an authorization decision or UI props. */
export async function listSessionRouteMemberships(client: Client) {
  return (await readSessionRouteMemberships(client)) ?? [];
}

export async function readSessionRouteMemberships(client: Client) {
  const { data, error } = await client
    .from("session_memberships")
    .select("survey_id, role, status");
  const parsed = membershipsSchema.safeParse(data);
  return !error && parsed.success ? parsed.data : null;
}

function contributorIds(rows: Awaited<ReturnType<typeof listSessionRouteMemberships>>) {
  return rows
    .filter((row) => row.status === "active" && row.role === "contributor")
    .map((row) => row.survey_id);
}

/** Version and exact-membership scope precede every direct v2 read. RLS remains authoritative. */
export async function getSessionRoute(client: Client, id: string) {
  if (!z.uuid().safeParse(id).success) return null;
  const memberships = await listSessionRouteMemberships(client);
  if (contributorIds(memberships).includes(id)) {
    const { data, error } = await client
      .from("surveys")
      .select("*")
      .eq("authz_version", 2)
      .eq("id", id)
      .maybeSingle();
    if (!error && data?.id === id && data.authz_version === 2) {
      return { kind: "direct" as const, survey: data };
    }
  }
  const payload = await getSessionViewerSafe(client, id);
  if (payload) return { kind: "viewer" as const, payload };
  // A failed safe lookup can only try the independently authorized legacy version.
  const { data, error } = await client
    .from("surveys")
    .select("*")
    .eq("authz_version", 1)
    .eq("id", id)
    .maybeSingle();
  return !error && data?.id === id && data.authz_version === 1
    ? { kind: "direct" as const, survey: data }
    : null;
}

const observationProof = z.object({ id: z.uuid(), survey_id: z.uuid() }).strict();
const legacyObservationProof = observationProof
  .extend({
    surveys: z.object({ authz_version: z.literal(1) }).strict(),
  })
  .strict();

async function directObservation(client: Client, id: string, surveyId: string, version: 1 | 2) {
  const { data: survey, error: surveyError } = await client
    .from("surveys")
    .select("id, site_id, time_zone, location_id, authz_version, started_at, archived_at")
    .eq("authz_version", version)
    .eq("id", surveyId)
    .maybeSingle();
  if (surveyError || survey?.id !== surveyId || survey.authz_version !== version) return null;
  const { data: observation, error } = await client
    .from("observations")
    .select("*")
    .eq("id", id)
    .eq("survey_id", surveyId)
    .maybeSingle();
  return !error && observation?.id === id && observation.survey_id === surveyId
    ? { kind: "direct" as const, survey, observation }
    : null;
}

export async function getObservationRoute(client: Client, id: string) {
  if (!z.uuid().safeParse(id).success) return null;
  const [payload, memberships] = await Promise.all([
    getObservationViewerSafe(client, id),
    listSessionRouteMemberships(client),
  ]);
  const contributors = contributorIds(memberships);
  // Uncertain routing always retains the parsed, read-only safe surface.
  if (payload && !contributors.includes(payload.session.survey_id)) {
    return { kind: "viewer" as const, payload };
  }
  if (contributors.length > 0) {
    // Also preserves contributor access to archived Observations excluded by the safe RPC.
    const { data, error } = await client
      .from("observations")
      .select("id, survey_id")
      .eq("id", id)
      .in("survey_id", contributors)
      .maybeSingle();
    const proof = observationProof.safeParse(data);
    if (
      !error &&
      proof.success &&
      proof.data.id === id &&
      contributors.includes(proof.data.survey_id)
    ) {
      const direct = await directObservation(client, id, proof.data.survey_id, 2);
      if (direct) return direct;
    }
  }
  if (payload) return { kind: "viewer" as const, payload };
  // Prove v1 through the FK join BEFORE reading a complete legacy Observation.
  // Broad B-stage viewer RLS must never turn a failed RPC into a raw v2 fallback.
  const { data, error } = await client
    .from("observations")
    .select("id, survey_id, surveys!inner(authz_version)")
    .eq("id", id)
    .eq("surveys.authz_version", 1)
    .maybeSingle();
  const proof = legacyObservationProof.safeParse(data);
  return !error && proof.success && proof.data.id === id
    ? directObservation(client, id, proof.data.survey_id, 1)
    : null;
}

export type HomeSession = Pick<
  ViewerSession,
  "survey_id" | "started_at" | "time_zone" | "state"
> & {
  field_name: string;
};

export async function listHomeSessions(
  client: Client,
  siteNames: Map<string, string>,
): Promise<HomeSession[]> {
  const memberships = await listSessionRouteMemberships(client);
  const contributors = contributorIds(memberships);
  const viewers = memberships.filter((row) => row.role === "viewer" && row.status === "active");
  const [legacy, direct, safe] = await Promise.all([
    client
      .from("surveys")
      .select("id, site_id, started_at, time_zone")
      .eq("authz_version", 1)
      .is("ended_at", null)
      .is("archived_at", null)
      .order("started_at", { ascending: false })
      .limit(5),
    contributors.length > 0
      ? client
          .from("surveys")
          .select("id, started_at, time_zone")
          .eq("authz_version", 2)
          .in("id", contributors)
          .is("ended_at", null)
          .is("archived_at", null)
          .order("started_at", { ascending: false })
          .limit(5)
      : Promise.resolve({ data: [], error: null }),
    Promise.all(viewers.map((row) => getSessionViewerSafe(client, row.survey_id))),
  ]);
  const contributorSessions = await Promise.all(
    (direct.error ? [] : (direct.data ?? [])).map(async (survey) => {
      const summary = await getSessionPlaceSummary(client, survey.id);
      return {
        survey_id: survey.id,
        started_at: survey.started_at,
        time_zone: survey.time_zone,
        state: "open" as const,
        field_name:
          summary?.fields.find((field) => field.id === summary.field_id)?.name ?? "位置非公開",
      };
    }),
  );
  return [
    ...(legacy.error ? [] : (legacy.data ?? [])).map((survey) => ({
      survey_id: survey.id,
      started_at: survey.started_at,
      time_zone: survey.time_zone,
      state: "open" as const,
      field_name: siteNames.get(survey.site_id) ?? "サイト",
    })),
    ...contributorSessions,
    ...safe.flatMap((payload) =>
      payload
        ? [
            {
              survey_id: payload.session.survey_id,
              started_at: payload.session.started_at,
              time_zone: payload.session.time_zone,
              state: payload.session.state,
              field_name: payload.session.place.field_name,
            },
          ]
        : [],
    ),
  ].sort((a, b) => b.started_at.localeCompare(a.started_at));
}
