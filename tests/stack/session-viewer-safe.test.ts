import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../src/lib/supabase/database.types";
import {
  observationViewerSchema,
  sessionViewerSchema,
} from "../../src/lib/field/session-viewer-contract";
import {
  admin,
  closeDb,
  deleteTestUsers,
  endOfficialSession,
  queryAs,
  type TestUser,
} from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";

describe.skipIf(!STACK_AVAILABLE)("viewer-safe RPCs over the local Data API", () => {
  const users: TestUser[] = [];
  const clients: SupabaseClient<Database>[] = [];
  let administrator: TestUser, leader: TestUser, viewer: TestUser, contributor: TestUser;
  let surveyId: string,
    observationId: string,
    siteId: string,
    oldLocation: string,
    location: string;
  let otherSurvey: string,
    otherObservation: string,
    legacySurvey: string,
    legacyObservation: string;
  let placeEvent: string, timeEvent: string;
  let participantsForViewer: string;
  async function signUp(label: string) {
    const client = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const email = `s25a-http-${label}-${randomUUID()}@stack-test.local`;
    const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!stack-test" });
    if (error || !data.user || !data.session) throw new Error("local test sign-up failed");
    const user = { id: data.user.id, email };
    users.push(user);
    clients.push(client);
    return user;
  }
  async function participant(user: TestUser) {
    return (
      await admin.query<{ id: string }>(
        `select id from public.participants where legacy_profile_id=$1`,
        [user.id],
      )
    ).rows[0].id;
  }
  beforeAll(async () => {
    // Test fixtures never run against Hosted, even if env variables are stale.
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    administrator = await signUp("administrator");
    leader = await signUp("leader");
    viewer = await signUp("viewer");
    contributor = await signUp("contributor");
    participantsForViewer = await participant(viewer);
    await signUp("outsider");
    const siteOnly = await signUp("site-only");
    const expired = await signUp("expired");
    const revoked = await signUp("revoked");
    await admin.query(
      `insert into public.global_administrators(participant_id,grant_reason) values($1,'HTTP fixture')`,
      [await participant(administrator)],
    );
    const program = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('RPC HTTP fixture','fixture') id`,
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
      program,
      await participant(leader),
    ]);
    siteId = (
      await queryAs<{ id: string }>(
        leader,
        `select public.create_site_v2('HTTP Reviewed Field') id`,
      )
    ).rows[0].id;
    oldLocation = (
      await queryAs(
        leader,
        `select public.create_location_v2($1,null,'area','OLD','HTTP Old') id`,
        [siteId],
      )
    ).rows[0].id;
    location = (
      await queryAs(
        leader,
        `select public.create_location_v2($1,null,'area','NEW','HTTP New') id`,
        [siteId],
      )
    ).rows[0].id;
    await queryAs(leader, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
      siteId,
      await participant(siteOnly),
    ]);
    surveyId = (
      await queryAs<{ id: string }>(
        leader,
        `select public.create_official_survey($1,$2,null,null,null,null,null,'PRIVATE_HTTP_SESSION_NOTES',gen_random_uuid()) id`,
        [program, siteId],
      )
    ).rows[0].id;
    await queryAs(
      leader,
      `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
      [surveyId, await participant(viewer)],
    );
    await queryAs(
      leader,
      `select public.grant_session_membership($1,$2,'contributor',null,null,'fixture')`,
      [surveyId, await participant(contributor)],
    );
    observationId = (
      await queryAs<{ id: string }>(
        contributor,
        `insert into public.observations(survey_id,current_vernacular_name,identification_status,notes)
       values($1,'HTTP Participant name','confirmed','PRIVATE_HTTP_OBSERVATION_NOTES') returning id`,
        [surveyId],
      )
    ).rows[0].id;
    await queryAs(
      contributor,
      `select public.correct_observation_place($1,$2,'HTTP_PRIVATE_REASON')`,
      [observationId, oldLocation],
    );
    await queryAs(
      contributor,
      `select public.correct_observation_time($1,now(),'manual','HTTP_PRIVATE_TIME')`,
      [observationId],
    );
    placeEvent = (
      await admin.query(`select id from public.place_change_events where observation_id=$1`, [
        observationId,
      ])
    ).rows[0].id;
    timeEvent = (
      await admin.query(
        `select id from public.observation_time_change_events where observation_id=$1`,
        [observationId],
      )
    ).rows[0].id;
    for (const user of [expired, revoked])
      await queryAs(
        leader,
        `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
        [surveyId, await participant(user)],
      );
    await queryAs(leader, `select public.revoke_session_membership($1,$2,'fixture')`, [
      surveyId,
      await participant(revoked),
    ]);
    await admin.query(
      `update public.session_memberships set valid_from=now()-interval '2 days',valid_until=now()-interval '1 day' where survey_id=$1 and participant_id=$2`,
      [surveyId, await participant(expired)],
    );
    otherSurvey = (
      await queryAs(
        leader,
        `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid()) id`,
        [program, siteId],
      )
    ).rows[0].id;
    otherObservation = (
      await queryAs(leader, `insert into public.observations(survey_id) values($1) returning id`, [
        otherSurvey,
      ])
    ).rows[0].id;
    await queryAs(leader, `select public.correct_observation_place($1,$2,'other HTTP')`, [
      otherObservation,
      location,
    ]);
    await queryAs(
      leader,
      `select public.correct_observation_time($1,now(),'manual','other HTTP')`,
      [otherObservation],
    );
    legacySurvey = (
      await queryAs(
        leader,
        `insert into public.surveys(site_id,location_id) values($1,$2) returning id`,
        [siteId, location],
      )
    ).rows[0].id;
    legacyObservation = (
      await queryAs(
        leader,
        `insert into public.observations(survey_id,location_id) values($1,$2) returning id`,
        [legacySurvey, location],
      )
    ).rows[0].id;
    await queryAs(leader, `select public.correct_observation_place($1,$2,'legacy HTTP')`, [
      legacyObservation,
      oldLocation,
    ]);
    await queryAs(
      leader,
      `select public.correct_observation_time($1,now(),'manual','legacy HTTP')`,
      [legacyObservation],
    );
  });
  afterAll(async () => {
    for (const client of clients) await client.auth.signOut();
    await deleteTestUsers(users);
    await closeDb();
  });
  it("returns only the fixed JSON shape for viewer/contributor and denies the old viewer read", async () => {
    for (const client of [clients[2], clients[3]]) {
      const list = await client.rpc("get_session_viewer_safe", { p_survey_id: surveyId });
      const detail = await client.rpc("get_observation_viewer_safe", {
        p_observation_id: observationId,
      });
      expect(list.error).toBeNull();
      expect(detail.error).toBeNull();
      const parsed = sessionViewerSchema.parse(list.data);
      expect(parsed.observations[0]).toEqual(
        observationViewerSchema.parse(detail.data).observation,
      );
      expect(parsed.session.place.field_name).toBe("HTTP Reviewed Field");
      const captured = JSON.stringify([list.data, detail.data]);
      for (const sentinel of [
        siteId,
        viewer.id,
        contributor.id,
        "PRIVATE_HTTP_",
        "media_count",
        "has_media",
      ])
        expect(captured).not.toContain(sentinel);
      expect(captured).not.toContain('"identification_status":');
      expect(parsed.observations[0].participant_entered_identification_status).toBe("confirmed");
    }
    const old = await clients[2]
      .from("surveys")
      .select("id,site_id,notes")
      .eq("id", surveyId)
      .maybeSingle();
    expect(old.error).toBeNull();
    expect(old.data).toBeNull();
  });
  async function directRows(
    client: SupabaseClient<Database>,
    expected: number,
    session = surveyId,
    observation = observationId,
    place = placeEvent,
    time = timeEvent,
  ) {
    for (const [table, id] of [
      ["surveys", session],
      ["observations", observation],
      ["place_change_events", place],
      ["observation_time_change_events", time],
    ] as const) {
      const known = await client.from(table).select("*").eq("id", id);
      const missing = await client.from(table).select("*").eq("id", randomUUID());
      expect(known.error).toBeNull();
      expect(known.data).toHaveLength(expected);
      expect(missing.error).toBeNull();
      expect(missing.data).toEqual([]);
      if (expected === 0) expect(known.status).toBe(missing.status);
    }
  }
  async function oldDenied(client: SupabaseClient<Database>, session = surveyId) {
    for (const id of [session, randomUUID()]) {
      const result = await client.rpc("get_session_place_summary", { p_survey_id: id });
      expect(result.data).toBeNull();
      expect(result.error).toEqual({
        code: "42501",
        message: "session_place_unavailable",
        details: null,
        hint: null,
      });
      expect(result.status).toBe(403);
    }
    for (const [sites, locations] of [
      [[siteId], [oldLocation, location]],
      [[randomUUID()], [randomUUID()]],
    ]) {
      const result = await client.rpc("resolve_safe_place_history_labels", {
        p_site_ids: sites,
        p_location_ids: locations,
      });
      expect(result.error).toBeNull();
      expect(result.data).toEqual({ sites: [], locations: [] });
      expect(result.status).toBe(200);
    }
  }
  it("proves all four raw tables and old RPCs closed for viewer, unauthorized, Site-only, expired and revoked over HTTP", async () => {
    for (const client of [clients[2], ...clients.slice(4)]) {
      await directRows(client, 0);
      await oldDenied(client);
      if (client !== clients[2]) {
        expect(
          (await client.rpc("get_session_viewer_safe", { p_survey_id: surveyId })).error,
        ).toMatchObject({ code: "42501", message: "session_unavailable" });
        expect(
          (await client.rpc("get_observation_viewer_safe", { p_observation_id: observationId }))
            .error,
        ).toMatchObject({ code: "42501", message: "observation_unavailable" });
      }
    }
    expect((await clients[5].rpc("get_site_safe_catalog", { p_site_id: siteId })).error).toBeNull();
    for (const table of ["session_memberships", "session_membership_events"] as const) {
      const own = await clients[2].from(table).select("participant_id");
      expect(own.error).toBeNull();
      expect(own.data!.length).toBeGreaterThan(0);
      expect(own.data!.every((row) => row.participant_id === participantsForViewer)).toBe(true);
    }
  });
  it("preserves contributor/v1 Data API rows, histories, old RPCs and exact-Session isolation", async () => {
    await directRows(clients[3], 1);
    const legacyPlace = (
      await admin.query(`select id from public.place_change_events where observation_id=$1`, [
        legacyObservation,
      ])
    ).rows[0].id;
    const legacyTime = (
      await admin.query(
        `select id from public.observation_time_change_events where observation_id=$1`,
        [legacyObservation],
      )
    ).rows[0].id;
    await directRows(clients[1], 1, legacySurvey, legacyObservation, legacyPlace, legacyTime);
    for (const [client, session] of [
      [clients[3], surveyId],
      [clients[1], legacySurvey],
    ] as const) {
      expect(
        (await client.rpc("get_session_place_summary", { p_survey_id: session })).error,
      ).toBeNull();
      const labels = await client.rpc("resolve_safe_place_history_labels", {
        p_site_ids: [siteId],
        p_location_ids: [oldLocation],
      });
      expect(labels.error).toBeNull();
      expect(labels.data).toEqual({
        sites: [{ id: siteId, name: "HTTP Reviewed Field" }],
        locations: [{ id: oldLocation, name: "HTTP Old", code: "OLD" }],
      });
      expect(
        (await client.rpc("get_session_entry_place_catalog", { p_survey_id: session })).error,
      ).toBeNull();
    }
    const otherPlace = (
      await admin.query(`select id from public.place_change_events where observation_id=$1`, [
        otherObservation,
      ])
    ).rows[0].id;
    const otherTime = (
      await admin.query(
        `select id from public.observation_time_change_events where observation_id=$1`,
        [otherObservation],
      )
    ).rows[0].id;
    await directRows(clients[2], 0, otherSurvey, otherObservation, otherPlace, otherTime);
    await oldDenied(clients[2], otherSurvey);
    expect(
      (await clients[2].rpc("get_session_viewer_safe", { p_survey_id: otherSurvey })).error,
    ).toMatchObject({ code: "42501", message: "session_unavailable" });
    expect(
      (await clients[2].rpc("get_observation_viewer_safe", { p_observation_id: otherObservation }))
        .error,
    ).toMatchObject({ code: "42501", message: "observation_unavailable" });
  });
  it("keeps private policy helpers outside the Data API", async () => {
    const token = (await clients[2].auth.getSession()).data.session!.access_token;
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/can_read_survey_direct`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Profile": "private",
      },
      body: JSON.stringify({ p_survey_id: surveyId }),
    });
    expect(response.status).toBe(406);
    expect(await response.json()).toMatchObject({ code: "PGRST106" });
  });
  it("retains ended/archived safe viewer and contributor reads over HTTP while raw viewer paths remain closed", async () => {
    for (const state of ["ended", "archived"]) {
      if (state === "ended") await endOfficialSession(leader, surveyId);
      else
        await queryAs(
          leader,
          `update public.surveys set archived_at=clock_timestamp() where id=$1`,
          [surveyId],
        );
      await directRows(clients[2], 0);
      await oldDenied(clients[2]);
      await directRows(clients[3], 1);
      expect(
        (await clients[3].rpc("get_session_place_summary", { p_survey_id: surveyId })).error,
      ).toBeNull();
      expect(
        (await clients[3].rpc("get_session_entry_place_catalog", { p_survey_id: surveyId })).error
          ?.code,
      ).toBe("42501");
      for (const client of [clients[2], clients[3]]) {
        const session = await client.rpc("get_session_viewer_safe", { p_survey_id: surveyId });
        const observation = await client.rpc("get_observation_viewer_safe", {
          p_observation_id: observationId,
        });
        expect(session.error).toBeNull();
        expect(observation.error).toBeNull();
        expect(sessionViewerSchema.parse(session.data).session).toMatchObject({
          state,
          field_end: { mode: "unknown", at: null },
        });
        expect(observationViewerSchema.parse(observation.data).observation.observation_id).toBe(
          observationId,
        );
      }
    }
  });
  it("rejects missing and unauthorized targets identically and blocks anonymous EXECUTE", async () => {
    for (const id of [surveyId, randomUUID()]) {
      const denied = await clients[4].rpc("get_session_viewer_safe", { p_survey_id: id });
      expect(denied.data).toBeNull();
      expect(denied.error).toMatchObject({ code: "42501", message: "session_unavailable" });
      expect(JSON.stringify(denied.error)).not.toMatch(
        /PRIVATE_HTTP_|HTTP Reviewed Field|HTTP Participant name/,
      );
    }
    const anon = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
    });
    expect((await anon.rpc("get_session_viewer_safe", { p_survey_id: surveyId })).error?.code).toBe(
      "42501",
    );
    expect(
      (await anon.rpc("get_observation_viewer_safe", { p_observation_id: observationId })).error
        ?.code,
    ).toBe("42501");
    const denied = await clients[4].rpc("get_observation_viewer_safe", {
      p_observation_id: observationId,
    });
    expect(denied.error).toMatchObject({ code: "42501", message: "observation_unavailable" });
  });
});
