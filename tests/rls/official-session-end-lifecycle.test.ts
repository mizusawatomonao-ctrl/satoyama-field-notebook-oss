import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  asUser,
  closeDb,
  createTestUser,
  deleteTestUsers,
  queryAs,
  type TestUser,
} from "./db";

let administrator: TestUser;
let leader: TestUser;
let outsider: TestUser;
let program: string;
let site: string;
const additionalUsers: TestUser[] = [];

async function participantId(user: TestUser): Promise<string> {
  return (
    await admin.query<{ id: string }>(
      `select participant_id id from public.participant_auth_bindings
       where auth_subject=$1 and revoked_at is null`,
      [user.id],
    )
  ).rows[0].id;
}

async function createUnboundConfirmedUser(label: string): Promise<TestUser> {
  const user = { id: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@rls-test.local` };
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role='replica'");
    await client.query(
      `insert into auth.users(id,email,email_confirmed_at,is_anonymous,
        raw_user_meta_data,raw_app_meta_data,aud,role)
       values($1,$2,clock_timestamp(),false,'{}'::jsonb,'{}'::jsonb,
        'authenticated','authenticated')`,
      [user.id, user.email],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  additionalUsers.push(user);
  return user;
}

async function createSession(programId = program) {
  return (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey($1,$2,null,null,'Asia/Tokyo',null,null,null,$3) id`,
      [programId, site, randomUUID()],
    )
  ).rows[0].id;
}

async function end(
  survey: string,
  mode: "known" | "unknown",
  at: string | null,
  unknownReason: string | null,
  operation = randomUUID(),
  user = leader,
) {
  return (
    await queryAs<{ result: Record<string, unknown> }>(
      user,
      `select public.end_official_survey($1,$2,$3,$4,' field work complete ',$5) result`,
      [survey, mode, at, unknownReason, operation],
    )
  ).rows[0].result;
}

async function errorMessage(action: () => Promise<unknown>) {
  try {
    await action();
    return "allowed";
  } catch (error) {
    return (error as Error).message;
  }
}

async function beginAs(client: PoolClient, user: TestUser) {
  await client.query("begin");
  await client.query(`select set_config('request.jwt.claims',$1,true)`, [
    JSON.stringify({
      sub: user.id,
      role: "authenticated",
      aud: "authenticated",
      is_anonymous: false,
    }),
  ]);
  await client.query("set local role authenticated");
}

async function waitForLock(pid: number) {
  await expect
    .poll(async () => {
      const result = await admin.query<{ wait_event_type: string | null }>(
        `select wait_event_type from pg_stat_activity where pid=$1`,
        [pid],
      );
      return result.rows[0]?.wait_event_type;
    })
    .toBe("Lock");
}

beforeAll(async () => {
  [administrator, leader, outsider] = await Promise.all([
    createTestUser("end-admin"),
    createTestUser("end-leader"),
    createTestUser("end-outsider"),
  ]);
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason)
     values($1,'end test')`,
    [await participantId(administrator)],
  );
  program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('end test','fixture') id`,
    )
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'end test')`, [
    program,
    await participantId(leader),
  ]);
  site = (await queryAs<{ id: string }>(leader, `select public.create_site_v2('end test') id`))
    .rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([administrator, leader, outsider, ...additionalUsers]);
  await closeDb();
});

describe("official Session end lifecycle", () => {
  it("closes at server time, records one event/audit, and replays exactly", async () => {
    const survey = await createSession();
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    const operation = randomUUID();
    const first = await end(survey, "known", started, null, operation);
    const replay = await end(survey, "known", started, null, operation);
    expect(replay).toEqual(first);
    expect(Date.parse(first.field_ended_at as string)).toBe(Date.parse(started));
    const stored = await admin.query<{
      ended_at: Date;
      field_ended_at: Date;
      field_end_version: number;
    }>(`select ended_at,field_ended_at,field_end_version from public.surveys where id=$1`, [
      survey,
    ]);
    expect(Number(stored.rows[0].field_end_version)).toBe(1);
    expect(stored.rows[0].ended_at.getTime()).toBe(Date.parse(first.ended_at as string));
    expect(stored.rows[0].field_ended_at.toISOString()).toBe(new Date(started).toISOString());
    expect(
      (
        await admin.query(`select 1 from public.session_lifecycle_events where operation_id=$1`, [
          operation,
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (await admin.query(`select 1 from public.audit_events where correlation_id=$1`, [operation]))
        .rowCount,
    ).toBe(1);
    const evidence = (
      await admin.query<{
        action: string;
        requested_field_end_mode: string;
        requested_field_ended_at: Date;
        field_ended_at: Date;
        ended_at: Date;
        occurred_at: Date;
        reason: string;
        correlation_id: string;
        field_end_version: string;
      }>(
        `select action,requested_field_end_mode,requested_field_ended_at,
        field_ended_at,ended_at,occurred_at,reason,correlation_id,field_end_version
        from public.session_lifecycle_events where operation_id=$1`,
        [operation],
      )
    ).rows[0];
    expect(evidence.action).toBe("ended");
    expect(evidence.requested_field_end_mode).toBe("known");
    expect(evidence.requested_field_ended_at).toEqual(evidence.field_ended_at);
    expect(evidence.ended_at).toEqual(evidence.occurred_at);
    expect(evidence.reason).toBe("field work complete");
    expect(evidence.correlation_id).toBe(operation);
    expect(Number(evidence.field_end_version)).toBe(1);
    expect(await errorMessage(() => end(survey, "known", started, null))).toContain(
      "session_already_ended",
    );
    expect(
      await errorMessage(() => end(survey, "unknown", null, "uncertain", operation)),
    ).toContain("operation_id_reuse_conflict");
    expect(
      await errorMessage(() => end(survey, "known", started, "unexpected", operation)),
    ).toContain("operation_id_reuse_conflict");
  });

  it("keeps unknown actual finish null and appends a versioned correction", async () => {
    const survey = await createSession();
    const result = await end(survey, "unknown", null, " lead unavailable ");
    expect(result.field_ended_at).toBeNull();
    const beforeCorrection = (
      await queryAs<{ payload: { session: { field_end: unknown } } }>(
        leader,
        `select public.get_session_viewer_safe($1) payload`,
        [survey],
      )
    ).rows[0].payload;
    expect(beforeCorrection.session.field_end).toEqual({ mode: "unknown", at: null });
    const endEvidence = (
      await admin.query<{ field_end_unknown_reason: string; reason: string }>(
        `select field_end_unknown_reason,reason from public.session_lifecycle_events
         where operation_id=$1`,
        [result.operation_id],
      )
    ).rows[0];
    expect(endEvidence).toEqual({
      field_end_unknown_reason: "lead unavailable",
      reason: "field work complete",
    });
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    const operation = randomUUID();
    const args = [survey, 1, started, " field log ", " verified ", operation];
    const sql = `select public.correct_official_survey_field_end($1,$2,$3,$4,$5,$6) result`;
    const corrected = (await queryAs<{ result: Record<string, unknown> }>(leader, sql, args))
      .rows[0].result;
    expect(corrected.field_end_version).toBe(2);
    expect((await queryAs<{ result: unknown }>(leader, sql, args)).rows[0].result).toEqual(
      corrected,
    );
    const projection = (
      await admin.query<{ ended_at: Date; field_ended_at: Date }>(
        `select ended_at,field_ended_at from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0];
    expect(projection.ended_at.getTime()).toBe(Date.parse(result.ended_at as string));
    expect(projection.field_ended_at.toISOString()).toBe(new Date(started).toISOString());
    const safe = (
      await queryAs<{ payload: { session: { field_end: unknown } } }>(
        leader,
        `select public.get_session_viewer_safe($1) payload`,
        [survey],
      )
    ).rows[0].payload;
    expect(safe.session.field_end).toEqual({ mode: "known", at: corrected.field_ended_at });
    const correctionEvidence = (
      await admin.query<{
        old_field_end_mode: string;
        old_field_ended_at: Date | null;
        correction_source: string;
        reason: string;
        version: string;
      }>(
        `select old_field_end_mode,old_field_ended_at,correction_source,reason,
          field_end_version::text version from public.session_lifecycle_events where operation_id=$1`,
        [operation],
      )
    ).rows[0];
    expect(correctionEvidence).toEqual({
      old_field_end_mode: "unknown",
      old_field_ended_at: null,
      correction_source: "field log",
      reason: "verified",
      version: "2",
    });
    expect(
      await errorMessage(() =>
        queryAs(leader, sql, [survey, 1, started, "other", "verified", randomUUID()]),
      ),
    ).toContain("field_end_version_conflict");
    expect(
      await errorMessage(() =>
        queryAs(leader, sql, [survey, 2, started, "field log", "verified", randomUUID()]),
      ),
    ).toContain("field_end_unchanged");
  });

  it("rejects unauthorized callers and direct projection updates", async () => {
    const survey = await createSession();
    expect(
      await errorMessage(() => end(survey, "unknown", null, "unknown", randomUUID(), outsider)),
    ).toContain("official_session_end_unavailable");
    for (const assignment of [
      `ended_at=clock_timestamp()`,
      `field_ended_at=clock_timestamp()`,
      `field_end_version=1`,
    ]) {
      expect(
        await errorMessage(() =>
          queryAs(leader, `update public.surveys set ${assignment} where id=$1`, [survey]),
        ),
      ).toContain("rpc_required");
    }
    for (const marker of [
      "satoyama.official_session_end",
      "satoyama.official_session_field_end_correction",
    ]) {
      expect(
        await errorMessage(() =>
          asUser(leader, async (query) => {
            await query(`select set_config($1,'on',true)`, [marker]);
            await query(`update public.surveys set ended_at=clock_timestamp() where id=$1`, [
              survey,
            ]);
          }),
        ),
      ).toContain("rpc_required");
    }
    const ended = await createSession();
    await end(ended, "unknown", null, "unknown");
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [ended],
      )
    ).rows[0].started_at;
    expect(
      await errorMessage(() =>
        asUser(leader, async (query) => {
          await query(
            `select set_config('satoyama.official_session_field_end_correction','on',true)`,
          );
          await query(
            `update public.surveys set field_ended_at=$2,field_end_version=2 where id=$1`,
            [ended, started],
          );
        }),
      ),
    ).toContain("official_session_field_end_correction_rpc_required");
    expect(
      await errorMessage(() =>
        queryAs(
          administrator,
          `select public.correct_official_survey_field_end($1,1,$2,'log','reason',$3)`,
          [ended, started, randomUUID()],
        ),
      ),
    ).toContain("official_session_field_end_correction_unavailable");
  });

  it("preserves v1 owner end while denying direct E provenance and allowing an open cutover", async () => {
    const legacy = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.surveys(site_id) values($1) returning id`,
        [site],
      )
    ).rows[0].id;
    for (const assignment of ["field_ended_at=clock_timestamp()", "field_end_version=1"]) {
      expect(
        await errorMessage(() =>
          queryAs(leader, `update public.surveys set ${assignment} where id=$1`, [legacy]),
        ),
      ).toContain("official_session_end_rpc_required");
    }
    await queryAs(leader, `select public.upgrade_survey_authorization($1,$2,'open cutover')`, [
      legacy,
      program,
    ]);
    expect(
      (
        await admin.query<{ authz_version: number; field_ended_at: Date | null; version: string }>(
          `select authz_version,field_ended_at,field_end_version::text version
           from public.surveys where id=$1`,
          [legacy],
        )
      ).rows[0],
    ).toEqual({ authz_version: 2, field_ended_at: null, version: "0" });

    const endedLegacy = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.surveys(site_id) values($1) returning id`,
        [site],
      )
    ).rows[0].id;
    const legacyEnd = (
      await queryAs<{ ended_at: Date }>(
        leader,
        `update public.surveys set ended_at=clock_timestamp() where id=$1 returning ended_at`,
        [endedLegacy],
      )
    ).rows[0].ended_at;
    await queryAs(leader, `select public.upgrade_survey_authorization($1,$2,'ended cutover')`, [
      endedLegacy,
      program,
    ]);
    expect(
      (
        await admin.query<{
          authz_version: number;
          ended_at: Date;
          field_ended_at: Date | null;
          version: string;
        }>(
          `select authz_version,ended_at,field_ended_at,field_end_version::text version
           from public.surveys where id=$1`,
          [endedLegacy],
        )
      ).rows[0],
    ).toEqual({
      authz_version: 2,
      ended_at: legacyEnd,
      field_ended_at: null,
      version: "0",
    });
    expect(
      (
        await admin.query(`select 1 from public.session_lifecycle_events where survey_id=$1`, [
          endedLegacy,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("rejects forged same-statement cutover with end or field projection changes", async () => {
    const legacy = (
      await queryAs<{ id: string }>(
        leader,
        `insert into public.surveys(site_id) values($1) returning id`,
        [site],
      )
    ).rows[0].id;
    for (const assignment of [
      "ended_at=clock_timestamp()",
      "field_ended_at=clock_timestamp()",
      "field_end_version=1",
    ]) {
      expect(
        await errorMessage(() =>
          asUser(leader, async (query) => {
            await query(`select set_config('satoyama.authz_cutover','on',true)`);
            await query(
              `update public.surveys set authz_version=2,program_id=$2,${assignment} where id=$1`,
              [legacy, program],
            );
          }),
        ),
      ).toContain("official_session_end_rpc_required");
    }
    expect(
      (
        await admin.query<{
          authz_version: number;
          ended_at: Date | null;
          field_ended_at: Date | null;
          version: string;
        }>(
          `select authz_version,ended_at,field_ended_at,field_end_version::text version
           from public.surveys where id=$1`,
          [legacy],
        )
      ).rows[0],
    ).toEqual({ authz_version: 1, ended_at: null, field_ended_at: null, version: "0" });
  });

  it("validates known and unknown payloads separately", async () => {
    const survey = await createSession();
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    expect(await errorMessage(() => end(survey, "known", null, null))).toContain(
      "known_shape_invalid",
    );
    expect(await errorMessage(() => end(survey, "known", started, "unneeded"))).toContain(
      "known_shape_invalid",
    );
    expect(await errorMessage(() => end(survey, "unknown", null, "   "))).toContain(
      "unknown_shape_invalid",
    );
    expect(await errorMessage(() => end(survey, "unknown", started, "uncertain"))).toContain(
      "unknown_shape_invalid",
    );
    expect(await errorMessage(() => end(survey, "known", "2000-01-01T00:00:00Z", null))).toContain(
      "field_end_before_start",
    );
    expect(await errorMessage(() => end(survey, "known", "2099-01-01T00:00:00Z", null))).toContain(
      "field_end_after_close",
    );
    const rows = await admin.query<{ ended_at: Date | null; field_end_version: string }>(
      `select ended_at,field_end_version from public.surveys where id=$1`,
      [survey],
    );
    expect(rows.rows[0].ended_at).toBeNull();
    expect(Number(rows.rows[0].field_end_version)).toBe(0);
    expect(
      await errorMessage(() =>
        queryAs(leader, `select public.end_official_survey($1,'unknown',null,'unknown','   ',$2)`, [
          survey,
          randomUUID(),
        ]),
      ),
    ).toContain("official_session_end_reason_required");
    expect(
      await errorMessage(() =>
        queryAs(
          leader,
          `select public.end_official_survey($1,'unknown',null,'unknown','close',null)`,
          [survey],
        ),
      ),
    ).toContain("official_session_operation_id_required");
    expect(await errorMessage(() => end(randomUUID(), "unknown", null, "unknown"))).toContain(
      "official_session_end_unavailable",
    );
    const archivedOpen = await createSession();
    await queryAs(leader, `update public.surveys set archived_at=clock_timestamp() where id=$1`, [
      archivedOpen,
    ]);
    expect(await errorMessage(() => end(archivedOpen, "unknown", null, "unknown"))).toContain(
      "session_not_endable",
    );
  });

  it("retains a pre-E ended projection as unknown without inventing an end event", async () => {
    const survey = await createSession();
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role='replica'");
      await client.query(`update public.surveys set ended_at=clock_timestamp() where id=$1`, [
        survey,
      ]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    const before = (
      await admin.query<{ field_ended_at: Date | null; version: string; events: string }>(
        `select field_ended_at,field_end_version::text version,
          (select count(*)::text from public.session_lifecycle_events where survey_id=$1) events
         from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0];
    expect(before).toEqual({ field_ended_at: null, version: "0", events: "0" });
    const safe = (
      await queryAs<{ payload: { session: { field_end: unknown } } }>(
        leader,
        `select public.get_session_viewer_safe($1) payload`,
        [survey],
      )
    ).rows[0].payload;
    expect(safe.session.field_end).toEqual({ mode: "unknown", at: null });
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    await queryAs(
      leader,
      `select public.correct_official_survey_field_end($1,0,$2,'historical log','verified',$3)`,
      [survey, started, randomUUID()],
    );
    const history = await admin.query<{ action: string }>(
      `select action from public.session_lifecycle_events where survey_id=$1`,
      [survey],
    );
    expect(history.rows).toEqual([{ action: "field_end_corrected" }]);
  });

  it("converges concurrent same-ID calls and rejects competing IDs", async () => {
    const survey = await createSession();
    const operation = randomUUID();
    const results = await Promise.all([
      end(survey, "unknown", null, "uncertain", operation),
      end(survey, "unknown", null, "uncertain", operation),
    ]);
    expect(results[0]).toEqual(results[1]);
    const counts = await admin.query<{ events: string; audits: string }>(
      `select (select count(*) from public.session_lifecycle_events where survey_id=$1) events,
        (select count(*) from public.audit_events where correlation_id=$2) audits`,
      [survey, operation],
    );
    expect(counts.rows[0]).toEqual({ events: "1", audits: "1" });
    const secondSurvey = await createSession();
    expect(
      await errorMessage(() => end(secondSurvey, "unknown", null, "uncertain", operation)),
    ).toContain("operation_id_reuse_conflict");
    const competing = await createSession();
    const outcomes = await Promise.allSettled([
      end(competing, "unknown", null, "uncertain"),
      end(competing, "unknown", null, "uncertain"),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect(
      (outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason
        .message,
    ).toContain("session_already_ended");
    const conflictingSurvey = await createSession();
    const conflictingOperation = randomUUID();
    const changed = await Promise.allSettled([
      end(conflictingSurvey, "unknown", null, "source A", conflictingOperation),
      end(conflictingSurvey, "unknown", null, "source B", conflictingOperation),
    ]);
    expect(changed.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(
      (changed.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason
        .message,
    ).toContain("operation_id_reuse_conflict");
  });

  it("orders an Observation write before the authoritative close after a lock wait", async () => {
    const survey = await createSession();
    const writer = await admin.connect();
    const ending = await admin.connect();
    try {
      await beginAs(writer, leader);
      const observation = (
        await writer.query<{ id: string }>(
          `insert into public.observations(survey_id) values($1) returning id`,
          [survey],
        )
      ).rows[0].id;
      const beforeClose = (await writer.query<{ at: Date }>(`select clock_timestamp() at`)).rows[0]
        .at;
      await beginAs(ending, leader);
      const pid = (await ending.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = ending.query(
        `select public.end_official_survey($1,'unknown',null,'uncertain','field complete',$2) result`,
        [survey, randomUUID()],
      );
      await waitForLock(pid);
      await writer.query("commit");
      const closed = (await pending).rows[0].result as { ended_at: string };
      await ending.query("commit");
      expect(Date.parse(closed.ended_at)).toBeGreaterThan(beforeClose.getTime());
      expect(
        (await admin.query(`select id from public.observations where id=$1`, [observation]))
          .rowCount,
      ).toBe(1);
      const beforeCorrection = (
        await admin.query<{ observed_at: Date }>(
          `select observed_at from public.observations where id=$1`,
          [observation],
        )
      ).rows[0].observed_at;
      const started = (
        await admin.query<{ started_at: string }>(
          `select started_at::text from public.surveys where id=$1`,
          [survey],
        )
      ).rows[0].started_at;
      await queryAs(
        leader,
        `select public.correct_official_survey_field_end($1,1,$2,'field log','actual finish',$3)`,
        [survey, started, randomUUID()],
      );
      const afterCorrection = (
        await admin.query<{ observed_at: Date }>(
          `select observed_at from public.observations where id=$1`,
          [observation],
        )
      ).rows[0].observed_at;
      expect(afterCorrection).toEqual(beforeCorrection);
      expect(
        await errorMessage(() =>
          queryAs(leader, `insert into public.observations(survey_id) values($1)`, [survey]),
        ),
      ).not.toBe("allowed");
    } finally {
      await writer.query("rollback").catch(() => undefined);
      await ending.query("rollback").catch(() => undefined);
      writer.release();
      ending.release();
    }
  });

  it("allows an effective leader without Site role or membership, including after Program archive", async () => {
    const independent = await createTestUser("end-independent-leader");
    additionalUsers.push(independent);
    const archivedProgram = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('end archive','fixture') id`,
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'end authority')`, [
      archivedProgram,
      await participantId(leader),
    ]);
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'end authority')`, [
      archivedProgram,
      await participantId(independent),
    ]);
    const survey = await createSession(archivedProgram);
    expect(
      (
        await admin.query(
          `select 1 from public.session_memberships where survey_id=$1 and participant_id=$2`,
          [survey, await participantId(independent)],
        )
      ).rowCount,
    ).toBe(0);
    await queryAs(administrator, `select public.archive_program($1,'end authority test')`, [
      archivedProgram,
    ]);
    const result = await end(
      survey,
      "unknown",
      null,
      "field log absent",
      randomUUID(),
      independent,
    );
    expect(result.field_end_mode).toBe("unknown");
    const source = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    await queryAs(leader, `update public.surveys set archived_at=clock_timestamp() where id=$1`, [
      survey,
    ]);
    const corrected = await queryAs<{ result: { field_end_version: number } }>(
      independent,
      `select public.correct_official_survey_field_end($1,1,$2,'field log','verified',$3) result`,
      [survey, source, randomUUID()],
    );
    expect(corrected.rows[0].result.field_end_version).toBe(2);
  });

  it("denies Site, Session, administrator, unrelated, revoked, expired, and invalid-binding authority", async () => {
    const siteOnly = await createTestUser("end-site-only");
    const revoked = await createTestUser("end-revoked-leader");
    const expiring = await createTestUser("end-expiring-leader");
    const invalidBinding = await createTestUser("end-invalid-binding");
    additionalUsers.push(siteOnly, revoked, expiring, invalidBinding);
    const survey = await createSession();
    await queryAs(leader, `select public.grant_site_role($1,$2,'steward',null,'site only')`, [
      site,
      await participantId(siteOnly),
    ]);
    await queryAs(
      leader,
      `select public.grant_session_membership($1,$2,'viewer',null,null,'viewer only')`,
      [survey, await participantId(siteOnly)],
    );
    for (const user of [siteOnly, administrator, outsider]) {
      expect(
        await errorMessage(() => end(survey, "unknown", null, "uncertain", randomUUID(), user)),
      ).toContain("official_session_end_unavailable");
    }
    await queryAs(
      leader,
      `select public.grant_session_membership($1,$2,'contributor',null,null,'contributor only')`,
      [survey, await participantId(siteOnly)],
    );
    expect(
      await errorMessage(() => end(survey, "unknown", null, "uncertain", randomUUID(), siteOnly)),
    ).toContain("official_session_end_unavailable");
    const otherProgram = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('end unrelated','fixture') id`,
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'unrelated')`, [
      otherProgram,
      await participantId(siteOnly),
    ]);
    expect(
      await errorMessage(() => end(survey, "unknown", null, "uncertain", randomUUID(), siteOnly)),
    ).toContain("official_session_end_unavailable");
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'revoked')`, [
      program,
      await participantId(revoked),
    ]);
    await queryAs(administrator, `select public.revoke_program_leader($1,$2,'revoked')`, [
      program,
      await participantId(revoked),
    ]);
    expect(
      await errorMessage(() => end(survey, "unknown", null, "uncertain", randomUUID(), revoked)),
    ).toContain("official_session_end_unavailable");
    await queryAs(administrator, `select public.grant_program_leader($1,$2,$3,'expires')`, [
      program,
      await participantId(expiring),
      new Date(Date.now() + 1_000).toISOString(),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(
      await errorMessage(() => end(survey, "unknown", null, "uncertain", randomUUID(), expiring)),
    ).toContain("official_session_end_unavailable");
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'binding')`, [
      program,
      await participantId(invalidBinding),
    ]);
    await admin.query(
      `update public.participant_auth_bindings
      set revoked_at=clock_timestamp(),revoke_reason='test invalid binding'
      where auth_subject=$1 and revoked_at is null`,
      [invalidBinding.id],
    );
    expect(
      await errorMessage(() =>
        end(survey, "unknown", null, "uncertain", randomUUID(), invalidBinding),
      ),
    ).toContain("official_session_end_unavailable");
    expect(
      await errorMessage(() => end(survey, "unknown", null, "uncertain", randomUUID(), leader)),
    ).not.toContain("official_session_end_unavailable");
    expect(
      await errorMessage(() =>
        queryAs(null, `select public.end_official_survey($1,'unknown',null,'unknown','close',$2)`, [
          survey,
          randomUUID(),
        ]),
      ),
    ).not.toBe("allowed");
  });

  it("replays an older correction after a newer correction and rejects cross-kind reuse", async () => {
    const survey = await createSession();
    const endOperation = randomUUID();
    const closed = await end(survey, "unknown", null, "unknown", endOperation);
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    const later = closed.ended_at as string;
    const operation = randomUUID();
    const sql = `select public.correct_official_survey_field_end($1,$2,$3,$4,$5,$6) result`;
    const firstArgs = [survey, 1, started, "field log", "first", operation];
    const first = (await queryAs<{ result: unknown }>(leader, sql, firstArgs)).rows[0].result;
    const second = (
      await queryAs<{ result: { field_end_version: number } }>(leader, sql, [
        survey,
        2,
        later,
        "revised log",
        "second",
        randomUUID(),
      ])
    ).rows[0].result;
    expect(second.field_end_version).toBe(3);
    expect((await queryAs<{ result: unknown }>(leader, sql, firstArgs)).rows[0].result).toEqual(
      first,
    );
    expect(
      await errorMessage(() =>
        queryAs(leader, sql, [survey, 1, started, "field log", "first", endOperation]),
      ),
    ).toContain("operation_id_reuse_conflict");
    expect(closed.ended_at).toBeTruthy();
  });

  it("replays end and correction across Auth binding replacement for the same participant", async () => {
    const original = await createTestUser("end-binding-original");
    additionalUsers.push(original);
    const participant = await participantId(original);
    await queryAs(
      administrator,
      `select public.grant_program_leader($1,$2,null,'binding replay')`,
      [program, participant],
    );
    const survey = await createSession();
    const endOperation = randomUUID();
    const firstEnd = await end(survey, "unknown", null, "unknown", endOperation, original);
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    const correctionOperation = randomUUID();
    const correctionSql = `select public.correct_official_survey_field_end($1,1,$2,'field log','verified',$3) result`;
    const firstCorrection = (
      await queryAs<{ result: unknown }>(original, correctionSql, [
        survey,
        started,
        correctionOperation,
      ])
    ).rows[0].result;
    const replacement = await createUnboundConfirmedUser("end-binding-replacement");
    await admin.query(
      `update public.participant_auth_bindings
       set revoked_at=clock_timestamp(),revoke_reason='binding replacement fixture'
       where auth_subject=$1 and participant_id=$2 and revoked_at is null`,
      [original.id, participant],
    );
    await admin.query(
      `insert into public.participant_auth_bindings
       (auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch)
       values($1,$1,$2,'permanent',2)`,
      [replacement.id, participant],
    );
    expect(await end(survey, "unknown", null, "unknown", endOperation, replacement)).toEqual(
      firstEnd,
    );
    expect(
      (
        await queryAs<{ result: unknown }>(replacement, correctionSql, [
          survey,
          started,
          correctionOperation,
        ])
      ).rows[0].result,
    ).toEqual(firstCorrection);
    expect(
      await errorMessage(() => end(survey, "unknown", null, "unknown", endOperation, original)),
    ).toContain("official_session_end_unavailable");
    expect(
      await errorMessage(() =>
        queryAs(original, correctionSql, [survey, started, correctionOperation]),
      ),
    ).toContain("official_session_field_end_correction_unavailable");
  });

  it("rolls back projection, lifecycle, and audit when any end write fails", async () => {
    for (const [name, table, event, condition] of [
      ["projection", "public.surveys", "update", "new.id"],
      ["lifecycle", "public.session_lifecycle_events", "insert", "new.operation_id"],
      ["audit", "public.audit_events", "insert", "new.correlation_id"],
    ] as const) {
      const survey = await createSession();
      const operation = randomUUID();
      const match = name === "projection" ? survey : operation;
      await admin.query(`
        create function private.s25be_fail_end_${name}()
        returns trigger language plpgsql set search_path='' as $fn$
        begin
          if ${condition}='${match}'::uuid then raise exception 's25be_${name}_failure'; end if;
          return new;
        end $fn$;
        create trigger s25be_fail_end_${name} before ${event} on ${table}
          for each row execute function private.s25be_fail_end_${name}();
      `);
      try {
        expect(
          await errorMessage(() => end(survey, "unknown", null, "unknown", operation)),
        ).toContain(`s25be_${name}_failure`);
      } finally {
        await admin.query(`drop trigger s25be_fail_end_${name} on ${table}`);
        await admin.query(`drop function private.s25be_fail_end_${name}()`);
      }
      const state = await admin.query<{
        ended_at: Date | null;
        field_ended_at: Date | null;
        version: string;
        events: string;
        audits: string;
      }>(
        `select s.ended_at,s.field_ended_at,s.field_end_version::text version,
          (select count(*)::text from public.session_lifecycle_events where operation_id=$2) events,
          (select count(*)::text from public.audit_events where correlation_id=$2) audits
         from public.surveys s where s.id=$1`,
        [survey, operation],
      );
      expect(state.rows[0]).toEqual({
        ended_at: null,
        field_ended_at: null,
        version: "0",
        events: "0",
        audits: "0",
      });
    }
  });

  it("converges correction replay, serializes stale versions, and rolls back failed correction writes", async () => {
    const sql = `select public.correct_official_survey_field_end($1,$2,$3,$4,$5,$6) result`;
    const survey = await createSession();
    const endResult = await end(survey, "unknown", null, "unknown");
    const started = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [survey],
      )
    ).rows[0].started_at;
    const operation = randomUUID();
    const args = [survey, 1, started, "log", "verified", operation];
    const same = await Promise.all([
      queryAs<{ result: unknown }>(leader, sql, args),
      queryAs<{ result: unknown }>(leader, sql, args),
    ]);
    expect(same[0].rows[0].result).toEqual(same[1].rows[0].result);
    expect(
      await errorMessage(() =>
        queryAs(leader, sql, [survey, 1, started, "different log", "verified", operation]),
      ),
    ).toContain("operation_id_reuse_conflict");
    const secondSurvey = await createSession();
    const secondEnd = await end(secondSurvey, "unknown", null, "unknown");
    const secondStart = (
      await admin.query<{ started_at: string }>(
        `select started_at::text from public.surveys where id=$1`,
        [secondSurvey],
      )
    ).rows[0].started_at;
    expect(
      await errorMessage(() =>
        queryAs(leader, sql, [secondSurvey, 1, secondStart, "log", "verified", operation]),
      ),
    ).toContain("operation_id_reuse_conflict");
    const competing = await Promise.allSettled([
      queryAs(leader, sql, [secondSurvey, 1, secondStart, "log", "first", randomUUID()]),
      queryAs(leader, sql, [secondSurvey, 1, secondEnd.ended_at, "log", "second", randomUUID()]),
    ]);
    expect(competing.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(
      (competing.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason
        .message,
    ).toContain("field_end_version_conflict");
    for (const [name, table, column] of [
      ["event", "public.session_lifecycle_events", "operation_id"],
      ["audit", "public.audit_events", "correlation_id"],
    ] as const) {
      const target = await createSession();
      const closed = await end(target, "unknown", null, "unknown");
      const targetStart = (
        await admin.query<{ started_at: string }>(
          `select started_at::text from public.surveys where id=$1`,
          [target],
        )
      ).rows[0].started_at;
      const failureOperation = randomUUID();
      await admin.query(`
        create function private.s25be_fail_correction_${name}()
        returns trigger language plpgsql set search_path='' as $fn$
        begin
          if new.${column}='${failureOperation}'::uuid then raise exception 'correction_${name}_failure'; end if;
          return new;
        end $fn$;
        create trigger s25be_fail_correction_${name} before insert on ${table}
          for each row execute function private.s25be_fail_correction_${name}();
      `);
      try {
        expect(
          await errorMessage(() =>
            queryAs(leader, sql, [target, 1, targetStart, "log", "verified", failureOperation]),
          ),
        ).toContain(`correction_${name}_failure`);
      } finally {
        await admin.query(`drop trigger s25be_fail_correction_${name} on ${table}`);
        await admin.query(`drop function private.s25be_fail_correction_${name}()`);
      }
      const state = (
        await admin.query<{
          ended_at: Date;
          field_ended_at: Date | null;
          version: string;
          events: string;
          audits: string;
        }>(
          `select ended_at,field_ended_at,field_end_version::text version,
            (select count(*)::text from public.session_lifecycle_events where operation_id=$2) events,
            (select count(*)::text from public.audit_events where correlation_id=$2) audits
           from public.surveys where id=$1`,
          [target, failureOperation],
        )
      ).rows[0];
      expect(state.field_ended_at).toBeNull();
      expect(state.version).toBe("1");
      expect(state.ended_at.getTime()).toBe(Date.parse(closed.ended_at as string));
      expect(state.events).toBe("0");
      expect(state.audits).toBe("0");
    }
    expect(endResult.ended_at).toBeTruthy();
  });

  it("lets Program revoke win and rechecks leader expiry after a lock wait", async () => {
    const target = await createTestUser("end-race-leader");
    additionalUsers.push(target);
    const participant = await participantId(target);
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'race')`, [
      program,
      participant,
    ]);
    const survey = await createSession();
    const revoker = await admin.connect();
    const ending = await admin.connect();
    try {
      await beginAs(revoker, administrator);
      await revoker.query(`select public.revoke_program_leader($1,$2,'race')`, [
        program,
        participant,
      ]);
      await beginAs(ending, target);
      const pid = (await ending.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = ending
        .query(`select public.end_official_survey($1,'unknown',null,'unknown','close',$2)`, [
          survey,
          randomUUID(),
        ])
        .then(
          () => "allowed",
          (error: Error) => error.message,
        );
      await waitForLock(pid);
      await revoker.query("commit");
      expect(await pending).toContain("official_session_end_unavailable");
    } finally {
      await revoker.query("rollback").catch(() => undefined);
      await ending.query("rollback").catch(() => undefined);
      revoker.release();
      ending.release();
    }
    const expiring = await createTestUser("end-wait-expiring");
    additionalUsers.push(expiring);
    await queryAs(administrator, `select public.grant_program_leader($1,$2,$3,'expires')`, [
      program,
      await participantId(expiring),
      new Date(Date.now() + 1_000).toISOString(),
    ]);
    const blocker = await admin.connect();
    const delayed = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(`select 1 from public.surveys where id=$1 for update`, [survey]);
      await beginAs(delayed, expiring);
      const pid = (await delayed.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = delayed
        .query(`select public.end_official_survey($1,'unknown',null,'unknown','close',$2)`, [
          survey,
          randomUUID(),
        ])
        .then(
          () => "allowed",
          (error: Error) => error.message,
        );
      await waitForLock(pid);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await blocker.query("commit");
      expect(await pending).toContain("official_session_end_unavailable");
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      await delayed.query("rollback").catch(() => undefined);
      blocker.release();
      delayed.release();
    }
  });

  it("allows an archived Program's retained Session to end after archive wins the Program lock", async () => {
    const archivedProgram = (
      await queryAs<{ id: string }>(
        administrator,
        `select public.create_program('end archive race','fixture') id`,
      )
    ).rows[0].id;
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'archive race')`, [
      archivedProgram,
      await participantId(leader),
    ]);
    const survey = await createSession(archivedProgram);
    const archiver = await admin.connect();
    const ending = await admin.connect();
    try {
      await beginAs(archiver, administrator);
      await archiver.query(`select public.archive_program($1,'archive race')`, [archivedProgram]);
      await beginAs(ending, leader);
      const pid = (await ending.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = ending.query(
        `select public.end_official_survey($1,'unknown',null,'unknown','close',$2) result`,
        [survey, randomUUID()],
      );
      await waitForLock(pid);
      await archiver.query("commit");
      expect((await pending).rows[0].result.ended_at).toBeTruthy();
      await ending.query("commit");
    } finally {
      await archiver.query("rollback").catch(() => undefined);
      await ending.query("rollback").catch(() => undefined);
      archiver.release();
      ending.release();
    }
  });

  it("fails closed when an Auth binding revocation wins the identity lock race", async () => {
    const target = await createTestUser("end-binding-race");
    additionalUsers.push(target);
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'binding race')`, [
      program,
      await participantId(target),
    ]);
    const survey = await createSession();
    const revoker = await admin.connect();
    const ending = await admin.connect();
    try {
      await revoker.query("begin");
      await revoker.query(
        `update public.participant_auth_bindings
         set revoked_at=clock_timestamp(),revoke_reason='binding race'
         where auth_subject=$1 and revoked_at is null`,
        [target.id],
      );
      await beginAs(ending, target);
      const pid = (await ending.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = ending
        .query(`select public.end_official_survey($1,'unknown',null,'unknown','close',$2)`, [
          survey,
          randomUUID(),
        ])
        .then(
          () => "allowed",
          (error: Error) => error.message,
        );
      await waitForLock(pid);
      await revoker.query("commit");
      expect(await pending).toContain("official_session_end_unavailable");
      expect(
        (
          await admin.query<{ ended_at: Date | null }>(
            `select ended_at from public.surveys where id=$1`,
            [survey],
          )
        ).rows[0].ended_at,
      ).toBeNull();
    } finally {
      await revoker.query("rollback").catch(() => undefined);
      await ending.query("rollback").catch(() => undefined);
      revoker.release();
      ending.release();
    }
  });

  it("does not take a late Site row lock during a one-way official close", async () => {
    const survey = await createSession();
    const blocker = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(`select 1 from public.sites where id=$1 for update`, [site]);
      const result = await Promise.race([
        end(survey, "unknown", null, "unknown"),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("end waited on Site")), 2_000),
        ),
      ]);
      expect(result.ended_at).toBeTruthy();
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
  });

  it("keeps the RPC catalog and lifecycle table closed to ordinary clients", async () => {
    const functions = await admin.query<{
      proname: string;
      owner: string;
      prosecdef: boolean;
      provolatile: string;
      proconfig: string[] | null;
      authenticated: boolean;
      anon: boolean;
      everyone: boolean;
    }>(`select p.proname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.provolatile,p.proconfig,
      has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
      has_function_privilege('anon',p.oid,'EXECUTE') anon,
      coalesce((select bool_or(a.grantee=0 and a.privilege_type='EXECUTE')
        from aclexplode(p.proacl) a),false) everyone
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('end_official_survey','correct_official_survey_field_end')`);
    expect(functions.rows).toHaveLength(2);
    for (const fn of functions.rows) {
      expect(fn.owner).toBe("postgres");
      expect(fn.prosecdef).toBe(true);
      expect(fn.provolatile).toBe("v");
      expect(fn.proconfig).toContain('search_path=""');
      expect(fn.authenticated).toBe(true);
      expect(fn.anon).toBe(false);
      expect(fn.everyone).toBe(false);
    }
    const table = (
      await admin.query<{ rls: boolean; read: boolean; insert: boolean; operations: string }>(
        `select c.relrowsecurity rls,
          has_table_privilege('authenticated',c.oid,'SELECT') read,
          has_table_privilege('authenticated',c.oid,'INSERT') insert,
          (select count(*)::text from pg_constraint k where k.conrelid=c.oid and k.contype='u') operations
         from pg_class c where c.oid='public.session_lifecycle_events'::regclass`,
      )
    ).rows[0];
    expect(table).toEqual({ rls: true, read: false, insert: false, operations: "1" });
    const helpers = await admin.query<{
      proname: string;
      prosecdef: boolean;
      authenticated: boolean;
      anon: boolean;
      source: string;
    }>(`select p.proname,p.prosecdef,
      has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
      has_function_privilege('anon',p.oid,'EXECUTE') anon,
      pg_get_functiondef(p.oid) source
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='private' and p.proname in (
        'guard_official_survey_end_projection','lock_official_end_scope',
        'is_effective_program_leader_at','reject_session_lifecycle_mutation')`);
    expect(helpers.rows).toHaveLength(4);
    for (const helper of helpers.rows) {
      expect(helper.authenticated).toBe(false);
      expect(helper.anon).toBe(false);
      if (helper.proname === "guard_official_survey_end_projection") {
        expect(helper.prosecdef).toBe(false);
        expect(helper.source).toContain("current_user");
        expect(helper.source).toContain("::regprocedure");
        expect(helper.source).toContain("satoyama.official_session_end");
      }
    }
    const trigger = (
      await admin.query<{ definition: string }>(
        `select pg_get_triggerdef(t.oid) definition from pg_trigger t
         where t.tgrelid='public.surveys'::regclass
           and t.tgname='surveys_00a_guard_end_projection'`,
      )
    ).rows[0].definition;
    expect(trigger).toContain(
      "BEFORE UPDATE OF authz_version, ended_at, field_ended_at, field_end_version",
    );
    const auditConstraint = (
      await admin.query<{ definition: string }>(
        `select pg_get_constraintdef(oid) definition from pg_constraint
         where conname='audit_events_action_target_match'`,
      )
    ).rows[0].definition;
    expect(auditConstraint).toContain("official_session_ended");
    expect(auditConstraint).toContain("official_session_field_end_corrected");
  });
});
