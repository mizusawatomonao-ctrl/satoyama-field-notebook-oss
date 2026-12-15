import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../src/lib/supabase/database.types";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";

describe.skipIf(!STACK_AVAILABLE)("S2.5b-D creation over the local Data API", () => {
  const users: TestUser[] = [];
  let administrator: TestUser;
  let leader: TestUser;
  let leaderClient: SupabaseClient<Database>;
  let outsiderClient: SupabaseClient<Database>;
  let program: string;
  let site: string;
  let location: string;

  async function signUp(label: string) {
    const client = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const email = `s25bd-http-${label}-${randomUUID()}@stack-test.local`;
    const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!stack-test" });
    if (error || !data.user || !data.session) throw new Error("local test sign-up failed");
    const user = { id: data.user.id, email };
    users.push(user);
    return { user, client };
  }

  async function participant(user: TestUser) {
    return (
      await admin.query<{ id: string }>(
        `select p.id from public.participants p
         join public.participant_auth_bindings b on b.participant_id=p.id
         where b.auth_subject=$1 and b.revoked_at is null`,
        [user.id],
      )
    ).rows[0].id;
  }

  function payload(operationId: string, notes = "HTTP D") {
    return {
      p_program_id: program,
      p_site_id: site,
      p_location_id: location,
      p_started_at: null,
      p_time_zone: "Asia/Tokyo",
      p_weather: "晴れ",
      p_air_temperature_c: 20.5,
      p_notes: notes,
      p_client_sync_id: operationId,
    };
  }

  beforeAll(async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    ({ user: administrator } = await signUp("administrator"));
    ({ user: leader, client: leaderClient } = await signUp("leader"));
    ({ client: outsiderClient } = await signUp("outsider"));
    await admin.query(
      `insert into public.global_administrators(participant_id,grant_reason)
       values($1,'HTTP D fixture')`,
      [await participant(administrator)],
    );
    program = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('HTTP D Program','fixture') id`,
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
      program,
      await participant(leader),
    ]);
    site = (await queryAs<{ id: string }>(leader, `select public.create_site_v2('HTTP D Site') id`))
      .rows[0].id;
    location = (
      await queryAs<{ id: string }>(
        leader,
        `select public.create_location_v2($1,null,'area',null,'HTTP D Location') id`,
        [site],
      )
    ).rows[0].id;
  }, 120_000);

  afterAll(async () => {
    await deleteTestUsers(users);
    await closeDb();
  });

  it("creates, replays a lost response, and converges concurrent duplicates", async () => {
    const operationId = randomUUID();
    const first = await leaderClient.rpc("create_official_survey", payload(operationId));
    expect(first.error).toBeNull();
    const ignoredFirstResponse = first.data;
    const retry = await leaderClient.rpc("create_official_survey", payload(operationId));
    expect(retry).toMatchObject({ data: ignoredFirstResponse, error: null });

    const concurrentId = randomUUID();
    const concurrent = await Promise.all([
      leaderClient.rpc("create_official_survey", payload(concurrentId)),
      leaderClient.rpc("create_official_survey", payload(concurrentId)),
    ]);
    expect(concurrent.every((result) => result.error === null)).toBe(true);
    expect(new Set(concurrent.map((result) => result.data)).size).toBe(1);
    const counts = await admin.query<{ surveys: string; receipts: string; audits: string }>(
      `select
        (select count(*) from public.surveys where client_sync_id=$1)::text surveys,
        (select count(*) from private.official_survey_create_operations where operation_id=$1)::text receipts,
        (select count(*) from public.audit_events where correlation_id=$1)::text audits`,
      [concurrentId],
    );
    expect(counts.rows[0]).toEqual({ surveys: "1", receipts: "1", audits: "1" });
  });

  it("returns a safe content conflict for changed reuse", async () => {
    const operationId = randomUUID();
    const first = await leaderClient.rpc("create_official_survey", payload(operationId, "A"));
    expect(first.error).toBeNull();
    const conflict = await leaderClient.rpc("create_official_survey", payload(operationId, "B"));
    expect(conflict.error).toMatchObject({
      code: "22023",
      message: "official_session_idempotency_conflict",
    });
    expect(JSON.stringify(conflict.error)).not.toContain(first.data as string);
  });

  it("rejects missing and explicit-null operation IDs at the HTTP boundary", async () => {
    const token = (await leaderClient.auth.getSession()).data.session!.access_token;
    const missing = await fetch(`${SUPABASE_URL}/rest/v1/rpc/create_official_survey`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_program_id: program,
        p_site_id: site,
        p_location_id: location,
        p_started_at: null,
        p_time_zone: "Asia/Tokyo",
        p_weather: null,
        p_air_temperature_c: null,
        p_notes: null,
      }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "PGRST202" });

    const explicitNull = await leaderClient.rpc("create_official_survey", {
      ...payload(randomUUID()),
      p_client_sync_id: null,
    } as never);
    expect(explicitNull.error).toMatchObject({
      code: "22023",
      message: "official_session_operation_id_required",
    });
  });

  it("keeps raw v2 INSERT and unauthorized/anonymous RPC paths closed", async () => {
    const raw = await leaderClient.from("surveys").insert({
      site_id: site,
      program_id: program,
      authz_version: 2,
      client_sync_id: randomUUID(),
    } as never);
    expect(raw.error?.code).toBe("42501");

    const denied = await outsiderClient.rpc("create_official_survey", payload(randomUUID()));
    expect(denied.error).toMatchObject({
      code: "42501",
      message: "official_session_creation_unavailable",
    });
    const anonymous = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
    });
    const anon = await anonymous.rpc("create_official_survey", payload(randomUUID()));
    expect(anon.error?.code).toBe("42501");
  });

  it("does not expose the receipt or one-shot gate through the Data API", async () => {
    const token = (await leaderClient.auth.getSession()).data.session!.access_token;
    for (const table of ["official_survey_create_operations", "official_survey_create_gate"]) {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=*`, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`,
          "Accept-Profile": "private",
        },
      });
      expect(response.status).toBe(406);
      expect(await response.json()).toMatchObject({ code: "PGRST106" });
    }
  });
});
