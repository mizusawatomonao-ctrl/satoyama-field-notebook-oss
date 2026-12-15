import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it } from "vitest";
import { admin, closeDb } from "../rls/db";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";

afterAll(closeDb);
describe.skipIf(!STACK_AVAILABLE)("G0 real Auth / Data API / official v2 flow", () => {
  it("refuses old-owner HTTP writes and RPCs while official v2 create/save/redisplay and end denial work", async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const signup = await client.auth.signUp({
      email: `g0-api-${randomUUID()}@test.local`,
      password: "Passw0rd!g0-local",
    });
    expect(signup.error).toBeNull();
    const owner = signup.data.user!.id;
    const participant = (
      await admin.query(
        "select participant_id from public.participant_auth_bindings where auth_subject=$1",
        [owner],
      )
    ).rows[0].participant_id;
    const site = (
      await client.from("sites").insert({ name: "G0 legacy API fixture" }).select("id").single()
    ).data!.id;
    const survey = randomUUID(),
      observation = randomUUID();
    const db = await admin.connect();
    try {
      await db.query("begin");
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "insert into public.surveys(id,owner_id,observer_id,creator_participant_id,site_id) values($1,$2,$2,$3,$4)",
        [survey, owner, participant, site],
      );
      await db.query(
        "insert into public.observations(id,owner_id,observer_id,creator_participant_id,survey_id,notes) values($1,$2,$2,$3,$4,'retained note')",
        [observation, owner, participant, survey],
      );
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally {
      db.release();
    }
    expect((await client.from("surveys").insert({ site_id: site })).error?.code).toBe("42501");
    expect(
      (await client.from("surveys").update({ ended_at: new Date().toISOString() }).eq("id", survey))
        .error?.code,
    ).toBe("42501");
    expect(
      (await client.from("observations").update({ notes: "changed" }).eq("id", observation)).error
        ?.code,
    ).toBe("42501");
    expect(
      (
        await client.rpc("upgrade_survey_authorization", {
          p_survey_id: survey,
          p_program_id: randomUUID(),
          p_reason: "old client",
        })
      ).error,
    ).not.toBeNull();
    expect(
      (
        await client.rpc("archive_observation_v1", {
          p_observation_id: observation,
          p_reason: "old client",
          p_request_id: randomUUID(),
        })
      ).error,
    ).not.toBeNull();
    expect(
      (await client.from("observations").select("notes").eq("id", observation).single()).data
        ?.notes,
    ).toBe("retained note");
    await admin.query(
      "insert into public.global_administrators(participant_id,grant_reason) values($1,'isolated G0 fixture')",
      [participant],
    );
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const result = await client.rpc(name, args);
      expect(result.error).toBeNull();
      return result.data;
    };
    const program = await rpc("create_program", { p_name: "G0 official", p_reason: "fixture" });
    await rpc("grant_program_leader", {
      p_program_id: program,
      p_participant_id: participant,
      p_valid_until: null,
      p_reason: "fixture",
    });
    const v2site = await rpc("create_site_v2", { p_name: "G0 official field" });
    const session = await rpc("create_official_survey", {
      p_program_id: program,
      p_site_id: v2site,
      p_location_id: null,
      p_started_at: null,
      p_time_zone: "Asia/Tokyo",
      p_weather: null,
      p_air_temperature_c: null,
      p_notes: null,
      p_client_sync_id: randomUUID(),
    });
    const recorded = await client
      .from("observations")
      .insert({ survey_id: session, current_vernacular_name: "G0 v2 observation" })
      .select("id,current_vernacular_name")
      .single();
    expect(recorded.error).toBeNull();
    expect(
      (
        await client
          .from("observations")
          .select("current_vernacular_name")
          .eq("id", recorded.data!.id)
          .single()
      ).data?.current_vernacular_name,
    ).toBe("G0 v2 observation");
    await rpc("end_official_survey", {
      p_survey_id: session,
      p_field_end_mode: "unknown",
      p_field_ended_at: null,
      p_field_end_unknown_reason: "fixture",
      p_reason: "fixture close",
      p_operation_id: randomUUID(),
    });
    expect((await client.from("observations").insert({ survey_id: session })).error).not.toBeNull();
    expect(
      (
        await client.from("media_assets").insert({
          observation_id: recorded.data!.id,
          media_type: "image",
          storage_path: "forged",
          mime_type: "image/jpeg",
          file_size_bytes: 1,
          client_sync_id: randomUUID(),
        })
      ).error,
    ).not.toBeNull();
    await client.auth.signOut();
  });
});
