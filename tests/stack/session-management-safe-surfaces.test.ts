import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../src/lib/supabase/database.types";
import {
  sessionManagementContextSchema,
  sessionRosterSchema,
  membershipReconciliationReceiptSchema,
} from "../../src/lib/field/session-management-contract";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";

describe.skipIf(!STACK_AVAILABLE)("S2.5b-F management reads over the local Data API", () => {
  const users: TestUser[] = [];
  let administrator: TestUser;
  let owner: TestUser;
  let managerClient: SupabaseClient<Database>;
  let outsiderClient: SupabaseClient<Database>;
  let managerCode: string;
  let ownerCode: string;
  let program: string;
  let survey: string;

  async function signUp(label: string) {
    const client = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const email = `s25f-http-${label}-${randomUUID()}@stack-test.local`;
    const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!stack-test" });
    if (error || !data.user || !data.session) throw new Error("local test sign-up failed");
    const user = { id: data.user.id, email };
    users.push(user);
    const code = (
      await admin.query<{ id: string }>(
        `select participant_id id from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null`,
        [user.id],
      )
    ).rows[0].id;
    return { user, client, code };
  }

  beforeAll(async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const a = await signUp("admin");
    administrator = a.user;
    ({ user: owner, code: ownerCode } = await signUp("owner"));
    ({ client: managerClient, code: managerCode } = await signUp("manager"));
    ({ client: outsiderClient } = await signUp("outsider"));
    await admin.query(
      `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
      [a.code],
    );
    program = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('HTTP F','fixture') id`,
      )
    ).rows[0].id;
    for (const code of [ownerCode, managerCode])
      await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
        program,
        code,
      ]);
    const site = (
      await queryAs<{ id: string }>(owner, `select public.create_site_v2('HTTP reviewed Field') id`)
    ).rows[0].id;
    survey = (
      await queryAs<{ id: string }>(
        owner,
        `select public.create_official_survey($1,$2,null,null,'Asia/Tokyo',null,null,'PRIVATE_HTTP_NOTES',$3) id`,
        [program, site, randomUUID()],
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.archive_program($1,'fixture')`, [program]);
  }, 120_000);

  afterAll(async () => {
    await deleteTestUsers(users);
    await closeDb();
  });

  it("returns all seven safe surfaces to a leader without membership or Site role", async () => {
    const candidates = await managerClient.rpc("list_active_leader_programs_safe");
    expect(candidates.error).toBeNull();
    expect(candidates.data).toEqual([]);
    const programs = await managerClient.rpc("list_leader_programs_for_session_management_safe");
    expect(programs.error).toBeNull();
    expect(programs.data).toEqual([{ program_id: program, name: "HTTP F", state: "archived" }]);
    const list = await managerClient.rpc("list_official_sessions_for_management_safe", {
      p_program_id: program,
    });
    expect(list.error).toBeNull();
    const context = await managerClient.rpc("get_official_session_management_context", {
      p_survey_id: survey,
    });
    expect(context.error).toBeNull();
    const parsed = sessionManagementContextSchema.parse(context.data);
    expect(parsed).toMatchObject({
      survey_id: survey,
      session_code: survey,
      state: "open",
      field_end_version: 0,
    });
    expect(parsed.place).toEqual({ field_name: "HTTP reviewed Field", location: null });
    const roster = await managerClient.rpc("get_official_session_roster_safe", {
      p_survey_id: survey,
    });
    expect(roster.error).toBeNull();
    expect(sessionRosterSchema.parse(roster.data).entries.map((e) => e.participant_code)).toEqual([
      ownerCode,
    ]);
    const verified = await managerClient.rpc("verify_participant_code_for_session", {
      p_survey_id: survey,
      p_participant_code: ownerCode,
    });
    expect(verified).toMatchObject({ data: true, error: null });
    const receipt = await managerClient.rpc(
      "get_official_session_membership_reconciliation_receipt_safe",
      {
        p_survey_id: survey,
        p_participant_code: ownerCode,
        p_expected_reason: "official_session_creator",
      },
    );
    expect(receipt.error).toBeNull();
    expect(membershipReconciliationReceiptSchema.parse(receipt.data).latest_event).toMatchObject({
      generation: 1,
      actor_is_current: false,
      reason_matches: true,
    });
    const raw = await managerClient.from("surveys").select("*").eq("id", survey);
    expect(raw).toMatchObject({ data: [], error: null });
    expect(JSON.stringify([list.data, context.data, roster.data, receipt.data])).not.toContain(
      "PRIVATE_",
    );
  });
  it("denies exact/nonexistent Session and participant probes uniformly, and denies anon execution", async () => {
    for (const target of [survey, randomUUID()]) {
      for (const code of [ownerCode, randomUUID(), "bad"]) {
        const result = await outsiderClient.rpc("verify_participant_code_for_session", {
          p_survey_id: target,
          p_participant_code: code,
        });
        expect(result.error).toMatchObject({
          code: "42501",
          message: "official_session_management_unavailable",
        });
        expect(result.data).toBeNull();
      }
    }
    const anon = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
    });
    expect(
      (await anon.rpc("get_official_session_roster_safe", { p_survey_id: survey })).error?.code,
    ).toBe("42501");
  });
  it("removes context and receipt on current leadership revocation", async () => {
    await queryAs(administrator, `select public.revoke_program_leader($1,$2,'fixture')`, [
      program,
      managerCode,
    ]);
    const context = await managerClient.rpc("get_official_session_management_context", {
      p_survey_id: survey,
    });
    expect(context.error).toMatchObject({
      code: "42501",
      message: "official_session_management_unavailable",
    });
    const receipt = await managerClient.rpc(
      "get_official_session_membership_reconciliation_receipt_safe",
      {
        p_survey_id: survey,
        p_participant_code: ownerCode,
        p_expected_reason: "official_session_creator",
      },
    );
    expect(receipt.error).toMatchObject({
      code: "42501",
      message: "official_session_management_unavailable",
    });
    expect(JSON.stringify([context, receipt])).not.toContain("HTTP reviewed Field");
  });
});
