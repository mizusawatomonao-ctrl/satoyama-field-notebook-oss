import "server-only";

import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.generated";
import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import { DeliveryError } from "@/lib/media/delivery/protocol";
import { getPublicEnv } from "@/lib/env";
import {
  createTestDeleteDb,
  testDeleteDbConfig,
  TestDeleteRejected,
} from "@/lib/test-delete/server";
import { isValidTimeZone } from "@/lib/time/zoned";
import {
  observationSearchPage,
  type ObservationSearchInput,
} from "./owner-observation-search-contract";

const PAGE_SIZE = 20;

export async function searchOwnObservations(request: Request, input: ObservationSearchInput) {
  const env = getPublicEnv();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
  const transport: typeof fetch = async (url, options) => {
    const response = await fetch(url, { ...options, cache: "no-store", redirect: "error" });
    if (response.status >= 500 || response.status === 429) throw new Error("search_transport");
    return response;
  };
  const verify = createUploadIdentityVerifier(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    transport,
  );
  const identity = await verify(request, signal);
  if (identity.anonymous || !identity.authSessionId) throw new DeliveryError(403);

  if (input.withoutAttachments) {
    const db = createTestDeleteDb(testDeleteDbConfig());
    try {
      const result = observationSearchPage.parse(
        await db.searchWithoutAttachments(identity, input),
      );
      if (result.rows.some((row) => row.attachmentState === undefined))
        throw new Error("search_attachment_state_unavailable");
      const current = await verify(request, signal);
      if (current.subject !== identity.subject || current.binding !== identity.binding)
        throw new DeliveryError(403);
      return {
        ...result,
        rows: result.rows.map((row) => ({
          ...row,
          surveyTimeZone: isValidTimeZone(row.surveyTimeZone) ? row.surveyTimeZone : "UTC",
        })),
      };
    } catch (error) {
      if (error instanceof TestDeleteRejected) throw new DeliveryError(403);
      throw error;
    }
  }

  // All reads use the same verified Bearer and remain subject to contributor RLS.
  const client = createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      accessToken: async () => request.headers.get("authorization")!.slice(7),
      global: { fetch: transport },
    },
  );
  const { data: participants, error: participantError } = await client
    .rpc("current_participant")
    .abortSignal(signal);
  if (participantError) throw new Error("search_participant_query");
  const participant = participants?.[0];
  const [, , participantId, bindingId, bindingEpoch] = JSON.parse(identity.binding) as [
    string,
    string,
    string,
    string,
    number,
  ];
  if (
    !participant ||
    participant.auth_kind !== "permanent" ||
    participant.participant_id !== participantId ||
    participant.binding_id !== bindingId ||
    participant.binding_epoch !== bindingEpoch
  )
    throw new DeliveryError(403);

  const now = new Date().toISOString();
  let query = client
    .from("observations")
    .select(
      "id,survey_id,observed_at,current_vernacular_name,current_scientific_name,notes,surveys!inner(authz_version,started_at,time_zone,sites(name),session_memberships!inner(participant_id))",
    )
    .eq("surveys.authz_version", 2)
    .eq("surveys.session_memberships.participant_id", participantId)
    .eq("surveys.session_memberships.role", "contributor")
    .eq("surveys.session_memberships.status", "active")
    .lte("surveys.session_memberships.valid_from", now)
    .or(`valid_until.is.null,valid_until.gt.${now}`, {
      referencedTable: "surveys.session_memberships",
    })
    .eq("creator_participant_id", participantId)
    .eq("observer_id", identity.subject)
    .eq("owner_id", identity.subject)
    .is("archived_at", null);
  if (input.surveyId) query = query.eq("survey_id", input.surveyId);
  if (input.from) query = query.gte("observed_at", input.from);
  if (input.through) query = query.lte("observed_at", input.through);
  if (input.unnamed) {
    query = query
      .or("current_vernacular_name.is.null,current_vernacular_name.eq.")
      .or("current_scientific_name.is.null,current_scientific_name.eq.");
  }
  if (input.cursor) {
    const { at, id } = input.cursor;
    query = query.or(`observed_at.lt.${at},and(observed_at.eq.${at},id.lt.${id})`);
  }

  const { data, error } = await query
    .order("observed_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(PAGE_SIZE + 1)
    .abortSignal(signal);
  if (error) throw new Error("search_observations_query");
  const page = data.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  // Recheck the live installation before disclosing query results.
  const current = await verify(request, signal);
  if (current.subject !== identity.subject || current.binding !== identity.binding)
    throw new DeliveryError(403);

  return observationSearchPage.parse({
    rows: page.map((row) => ({
      id: row.id,
      observedAt: row.observed_at,
      name: row.current_vernacular_name?.trim() || row.current_scientific_name?.trim() || null,
      note: row.notes?.trim().slice(0, 180) || null,
      surveyId: row.survey_id,
      surveyStartedAt: row.surveys.started_at,
      surveyTimeZone: isValidTimeZone(row.surveys.time_zone) ? row.surveys.time_zone : "UTC",
      surveyLabel: row.surveys.sites?.name ?? null,
    })),
    next: data.length > PAGE_SIZE && last ? { at: last.observed_at, id: last.id } : null,
  });
}
