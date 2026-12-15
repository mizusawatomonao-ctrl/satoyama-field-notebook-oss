import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  asUser,
  closeDb,
  createTestUser,
  deleteTestUsers,
  endOfficialSession,
  queryAs,
  type TestUser,
  type UserQuery,
} from "./db";

let owner: TestUser;
let other: TestUser;
let administrator: TestUser;
let guest: TestUser;
let program: string;
let officialSite: string;
let v2Survey: string;
const extraUsers: TestUser[] = [];
const start = "2026-08-27T00:00:00Z";
const end = "2026-08-27T04:00:00Z";
const proposedStart = "2026-08-26T23:00:00Z";
const proposedEnd = "2026-08-27T05:00:00Z";
const reviewSql = "select * from public.review_survey_time_v1($1,$2,$3,$4)";
const correctSql = "select public.correct_survey_time_v1($1,$2,$3,$4,$5,$6,$7) as id";
type Review = {
  review_receipt: string;
  outside_observation_count: string;
  confirmation_required: boolean;
};
const ownerQ: UserQuery = (sql, params) => queryAs(owner, sql, params);
async function fixture(q: UserQuery = ownerQ, siteId?: string, ended = true) {
  const site =
    siteId ?? (await q("insert into public.sites(name) values('UX-B1a') returning id")).rows[0].id;
  const survey = (
    await q(
      "insert into public.surveys(site_id,started_at,ended_at,time_zone) values($1,$2,$3,'Asia/Tokyo') returning id",
      [site, start, ended ? end : null],
    )
  ).rows[0].id as string;
  return { site: site as string, survey };
}
async function child(survey: string, at = "2026-08-27T02:00:00Z", q: UserQuery = ownerQ) {
  return (
    await q(
      `insert into public.observations(survey_id,observed_at,current_scientific_name,notes)
     values($1,$2,'Test species','preserved') returning id`,
      [survey, at],
    )
  ).rows[0].id as string;
}
async function review(
  survey: string,
  request = randomUUID(),
  from = proposedStart,
  to = proposedEnd,
  actor = owner,
) {
  return (await queryAs<Review>(actor, reviewSql, [survey, from, to, request])).rows[0];
}
async function correct(
  survey: string,
  request: string,
  receipt: string | null,
  from = proposedStart,
  to = proposedEnd,
  confirm: boolean | null = false,
  reason: string | null = "原記録と照合",
  actor: TestUser | null = owner,
) {
  return (
    await queryAs<{ id: string }>(actor, correctSql, [
      survey,
      from,
      to,
      reason,
      request,
      receipt,
      confirm,
    ])
  ).rows[0].id;
}
async function events(survey: string) {
  return (
    await admin.query(
      "select * from public.survey_time_change_events where survey_id=$1 order by changed_at,id",
      [survey],
    )
  ).rows;
}
async function state(survey: string) {
  return (
    await admin.query("select to_jsonb(s) as row from public.surveys s where id=$1", [survey])
  ).rows[0].row;
}
async function archive(kind: "survey" | "observation", id: string) {
  await ownerQ(`select public.archive_${kind}_v1($1,'fixture archive',$2)`, [id, randomUUID()]);
}
async function waitForLock(application: string) {
  for (let i = 0; i < 200; i++) {
    if (
      (
        await admin.query(
          "select 1 from pg_stat_activity where application_name=$1 and wait_event_type='Lock'",
          [application],
        )
      ).rowCount
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("expected Survey serialization wait");
}

beforeAll(async () => {
  [owner, other, administrator] = await Promise.all([
    createTestUser("survey-time-owner"),
    createTestUser("survey-time-other"),
    createTestUser("survey-time-admin"),
  ]);
  guest = { id: randomUUID(), email: `time-guest-${randomUUID()}@rls-test.local` };
  const db = await admin.connect();
  try {
    await db.query("begin");
    // Explicit historical Guest fixture; production anonymous provisioning is closed.
    await db.query("set local session_replication_role='replica'");
    await db.query(
      `insert into auth.users(id,email,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
      values($1,$2,true,'{}','{}','authenticated','authenticated')`,
      [guest.id, guest.email],
    );
    await db.query("set local session_replication_role='origin'");
    const participant = (
      await db.query(`insert into public.participants(origin_kind,current_kind,status)
      values('guest','guest','active') returning id`)
    ).rows[0].id;
    await db.query(
      `insert into public.participant_auth_bindings(auth_subject,auth_user_id,participant_id,auth_kind,binding_epoch)
      values($1,$1,$2,'anonymous',1)`,
      [guest.id, participant],
    );
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
  const participants = (
    await admin.query(
      "select auth_subject,participant_id from public.participant_auth_bindings where auth_subject=any($1::uuid[])",
      [[owner.id, administrator.id]],
    )
  ).rows;
  const participant = (u: TestUser) =>
    participants.find((r) => r.auth_subject === u.id)!.participant_id;
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'test')",
    [participant(administrator)],
  );
  program = (
    await queryAs(administrator, "select public.create_program('survey time fixture','test') as id")
  ).rows[0].id;
  await queryAs(administrator, "select public.grant_program_leader($1,$2,null,'test')", [
    program,
    participant(owner),
  ]);
  officialSite = (
    await ownerQ("select public.create_site_v2('survey time official fixture') as id")
  ).rows[0].id;
  v2Survey = (
    await ownerQ(
      "select public.create_official_survey($1,$2,null,now(),'Asia/Tokyo',null,null,'test',gen_random_uuid()) as id",
      [program, officialSite],
    )
  ).rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers([owner, other, administrator, guest, ...extraUsers]);
  await closeDb();
});

describe("UX-B1b restrictive v1 Survey time boundary", () => {
  const gate = "private.v1_survey_time_transition_gate";
  const guard = "private.guard_v1_survey_time_mutation()";
  async function noGate(survey: string) {
    expect((await admin.query(`select * from ${gate} where survey_id=$1`, [survey])).rows).toEqual(
      [],
    );
  }

  it.each([
    ["started_at=$2", "survey_time_correction_rpc_required"],
    ["ended_at=$3", "survey_time_correction_rpc_required"],
    ["started_at=$2,ended_at=$3", "survey_time_correction_rpc_required"],
    ["ended_at=null", "survey_time_reopen_forbidden"],
    ["started_at=$2,notes='smuggled'", "survey_time_fields_immutable"],
    ["ended_at=$3,time_zone='UTC'", "survey_time_fields_immutable"],
  ])("rejects ended-v1 bare UPDATE (%s), even with forged GUCs", async (set, message) => {
    const f = await fixture();
    const before = await state(f.survey);
    await expect(
      asUser(owner, async (q) => {
        await q(
          "select set_config('satoyama.survey_time_correction','on',true), set_config('satoyama.authz_cutover','on',true)",
        );
        // Use all parameters even for a constant-only SET clause.
        await q(
          `update public.surveys set ${set} where id=$1 and $2::timestamptz is not null and $3::timestamptz is not null`,
          [f.survey, proposedStart, proposedEnd],
        );
      }),
    ).rejects.toMatchObject({ code: "42501", message });
    expect(await state(f.survey)).toEqual(before);
    expect(await events(f.survey)).toEqual([]);
    await noGate(f.survey);
  });

  it.each(["started_at=$2", "notes='smuggled'", "time_zone='UTC'", "updated_at='2000-01-01Z'"])(
    "rejects mixed initial end with %s after BEFORE mutators",
    async (set) => {
      const f = await fixture(ownerQ, undefined, false);
      const before = await state(f.survey);
      // set_updated_at intentionally overwrites caller-supplied updated_at.
      // For that case, instrument a later BEFORE mutator to test the final row.
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("select set_config('request.jwt.claims',$1,true)", [
          JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
        ]);
        if (set.startsWith("updated_at")) {
          await db.query(`create function pg_temp.time_mutator() returns trigger language plpgsql as $$
            begin new.updated_at := '2000-01-01Z'::timestamptz; return new; end $$;
            create trigger surveys_zzb_test_time_mutator before update on public.surveys
            for each row execute function pg_temp.time_mutator()`);
        }
        await db.query("set local role authenticated");
        await expect(
          db.query(
            `update public.surveys set ended_at=$3,${set} where id=$1 and $2::timestamptz is not null`,
            [f.survey, proposedStart, end],
          ),
        ).rejects.toMatchObject({ message: "survey_time_fields_immutable" });
      } finally {
        await db.query("rollback");
        db.release();
      }
      expect(await state(f.survey)).toEqual(before);
      expect(await events(f.survey)).toEqual([]);
      await noGate(f.survey);
    },
  );

  it("retains open-v1 edits and ended-v1 non-time edits, including no-op time assignments", async () => {
    const f = await fixture(ownerQ, undefined, false);
    await ownerQ("update public.surveys set started_at=$2,notes='open edit' where id=$1", [
      f.survey,
      proposedStart,
    ]);
    await ownerQ("update public.surveys set ended_at=$2 where id=$1", [f.survey, end]);
    await ownerQ(
      "update public.surveys set started_at=started_at,ended_at=ended_at,notes='ended edit' where id=$1",
      [f.survey],
    );
    expect((await state(f.survey)).notes).toBe("ended edit");
    expect(await events(f.survey)).toEqual([]);
    await archive("survey", f.survey);
    await expect(
      ownerQ("update public.surveys set ended_at=$2 where id=$1", [f.survey, proposedEnd]),
    ).rejects.toMatchObject({ message: "archived_v1_survey_read_only" });
    await ownerQ("select public.restore_survey_v1($1,'restore',$2)", [f.survey, randomUUID()]);
    const request = randomUUID();
    const r = await review(f.survey, request);
    await correct(f.survey, request, r.review_receipt);
    await noGate(f.survey);
  });

  it.each(["anon", "authenticated", "service_role"])(
    "denies %s direct gate access and private helper calls",
    async (role) => {
      const privileges = (
        await admin.query(
          `select
      has_table_privilege($1,$2,'select,insert,update,delete,truncate,references,trigger') as gate,
      has_function_privilege($1,$3,'execute') as guard,
      has_function_privilege($1,'private.lock_v1_survey_time_scope(uuid)','execute') as helper`,
          [role, gate, guard],
        )
      ).rows[0];
      expect(privileges).toEqual({ gate: false, guard: false, helper: false });
      for (const sql of [
        `select * from ${gate}`,
        `insert into ${gate} default values`,
        `select ${guard}`,
        "select private.lock_v1_survey_time_scope(gen_random_uuid())",
      ]) {
        const db = await admin.connect();
        try {
          await db.query("begin");
          await db.query(`set local role ${role}`);
          await expect(db.query(sql)).rejects.toMatchObject({ code: "42501" });
        } finally {
          await db.query("rollback");
          db.release();
        }
      }
    },
  );

  it.each(["survey", "actor", "old start", "old end", "new start", "new end", "transaction"])(
    "rejects a privileged test gate with mismatched %s",
    async (mismatch) => {
      const f = await fixture();
      const before = await state(f.survey);
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("select set_config('request.jwt.claims',$1,true)", [
          JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
        ]);
        await db.query(
          `insert into ${gate}(transaction_id,survey_id,actor_id,old_started_at,old_ended_at,new_started_at,new_ended_at,request_id)
          values(case when $1 then '1'::xid8 else pg_current_xact_id() end,$2,$3,$4,$5,$6,$7,$8)`,
          [
            mismatch === "transaction",
            mismatch === "survey" ? randomUUID() : f.survey,
            mismatch === "actor" ? other.id : owner.id,
            mismatch === "old start" ? proposedStart : start,
            mismatch === "old end" ? proposedEnd : end,
            mismatch === "new start" ? start : proposedStart,
            mismatch === "new end" ? end : proposedEnd,
            randomUUID(),
          ],
        );
        await db.query("set local role authenticated");
        await expect(
          db.query("update public.surveys set started_at=$2,ended_at=$3 where id=$1", [
            f.survey,
            proposedStart,
            proposedEnd,
          ]),
        ).rejects.toMatchObject({ message: "survey_time_correction_rpc_required" });
      } finally {
        await db.query("rollback");
        db.release();
      }
      expect(await state(f.survey)).toEqual(before);
      expect(await events(f.survey)).toEqual([]);
      await noGate(f.survey);
    },
  );

  it("cannot reuse an actually committed residual gate from another transaction", async () => {
    const f = await fixture();
    // Only postgres test instrumentation can create a residual row.
    await admin.query(
      `insert into ${gate}(survey_id,actor_id,old_started_at,old_ended_at,new_started_at,new_ended_at,request_id)
      values($1,$2,$3,$4,$5,$6,$7)`,
      [f.survey, owner.id, start, end, proposedStart, proposedEnd, randomUUID()],
    );
    try {
      await expect(
        ownerQ("update public.surveys set started_at=$2,ended_at=$3 where id=$1", [
          f.survey,
          proposedStart,
          proposedEnd,
        ]),
      ).rejects.toMatchObject({ message: "survey_time_correction_rpc_required" });
      expect(await events(f.survey)).toEqual([]);
    } finally {
      await admin.query(`delete from ${gate} where survey_id=$1`, [f.survey]);
    }
    await noGate(f.survey);
  });

  it("consumes correction authority once and exact replay never creates another gate", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    const db = await admin.connect();
    try {
      await db.query("begin");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
      ]);
      const args = [
        f.survey,
        proposedStart,
        proposedEnd,
        "reason",
        request,
        r.review_receipt,
        false,
      ];
      const event = (await db.query(correctSql, args)).rows[0].id;
      expect((await db.query(`select * from ${gate} where survey_id=$1`, [f.survey])).rows).toEqual(
        [],
      );
      await db.query("savepoint bare");
      await expect(
        db.query("update public.surveys set ended_at=$2 where id=$1", [f.survey, end]),
      ).rejects.toMatchObject({ message: "survey_time_correction_rpc_required" });
      await db.query("rollback to savepoint bare");
      await db.query(`create function pg_temp.no_replay_gate() returns trigger language plpgsql as $$
        begin raise exception 'replay_created_gate'; end $$;
        create trigger test_no_replay_gate before insert on ${gate}
        for each row execute function pg_temp.no_replay_gate()`);
      const before = (
        await db.query("select to_jsonb(s) as row from public.surveys s where id=$1", [f.survey])
      ).rows[0].row;
      expect((await db.query(correctSql, args)).rows[0].id).toBe(event);
      expect(
        (await db.query("select to_jsonb(s) as row from public.surveys s where id=$1", [f.survey]))
          .rows[0].row,
      ).toEqual(before);
      expect(
        (
          await db.query("select id from public.survey_time_change_events where survey_id=$1", [
            f.survey,
          ])
        ).rows,
      ).toEqual([{ id: event }]);
    } finally {
      await db.query("rollback");
      db.release();
    }
    expect(await events(f.survey)).toEqual([]);
    await noGate(f.survey);
  });

  it("rolls back time, history and gate atomically and permits a valid retry", async () => {
    const f = await fixture();
    const before = await state(f.survey);
    const request = randomUUID();
    const r = await review(f.survey, request);
    await expect(
      asUser(owner, async (q) => {
        await q(correctSql, [
          f.survey,
          proposedStart,
          proposedEnd,
          "reason",
          request,
          r.review_receipt,
          false,
        ]);
        throw new Error("rollback requested by test");
      }),
    ).rejects.toThrow("rollback requested by test");
    expect(await state(f.survey)).toEqual(before);
    expect(await events(f.survey)).toEqual([]);
    await noGate(f.survey);
    await correct(f.survey, request, r.review_receipt, proposedStart, proposedEnd, false, "reason");
    expect(await events(f.survey)).toHaveLength(1);
    await noGate(f.survey);
  });

  it("catalog confirms final BEFORE trigger order, ownership, search_path and closed RLS", async () => {
    const names = (
      await admin.query(`select tgname from pg_trigger where tgrelid='public.surveys'::regclass
      and not tgisinternal and (tgtype & 2)=2 and (tgtype & 1)=1 order by tgname`)
    ).rows.map((r) => r.tgname);
    expect(names).toEqual([
      "surveys_00_guard_authorization",
      "surveys_00a_guard_end_projection",
      "surveys_00z_guard_v2_site_change",
      "surveys_01_guard_site_lifecycle",
      "surveys_enforce_consistency",
      "surveys_set_updated_at",
      "surveys_zz_guard_v1_archive",
      "surveys_zzz_guard_v1_time",
    ]);
    expect(
      (
        await admin.query(
          `select pg_get_userbyid(proowner) as owner,prosecdef,proconfig
      from pg_proc where oid=$1::regprocedure`,
          [guard],
        )
      ).rows[0],
    ).toEqual({ owner: "postgres", prosecdef: true, proconfig: ['search_path=""'] });
    expect(
      (
        await admin.query(
          `select relrowsecurity,pg_get_userbyid(relowner) as owner,
      (select count(*)::int from pg_policy where polrelid=c.oid) as policies
      from pg_class c where oid=$1::regclass`,
          [gate],
        )
      ).rows[0],
    ).toEqual({ relrowsecurity: true, owner: "postgres", policies: 0 });
  });

  it("keeps existing official v2 end/correction behavior and denies the v1 RPC on v2", async () => {
    await endOfficialSession(owner, v2Survey);
    const closed = await state(v2Survey);
    await ownerQ(
      "select public.correct_official_survey_field_end($1,1,$2,'manual','existing v2 correction',$3)",
      [v2Survey, closed.started_at, randomUUID()],
    );
    const corrected = await state(v2Survey);
    expect(corrected.ended_at).toBe(closed.ended_at);
    expect(corrected.field_end_version).toBe(2);
    expect(corrected.field_ended_at).toBe(closed.started_at);
    await expect(review(v2Survey)).rejects.toMatchObject({ message: "survey_time_v1_required" });
    expect(await events(v2Survey)).toEqual([]);
    await noGate(v2Survey);
  });
});

describe("UX-B1a additive v1 Survey interval foundation", () => {
  it.each([
    [proposedStart, end],
    [start, proposedEnd],
    [proposedStart, proposedEnd],
  ])("corrects start/end atomically (%s, %s) and records one canonical event", async (from, to) => {
    const f = await fixture();
    const before = await state(f.survey);
    const request = randomUUID();
    const r = await review(f.survey, request, from, to);
    expect(r).toMatchObject({ confirmation_required: false, outside_observation_count: "0" });
    expect(r.review_receipt).toMatch(/^[0-9a-f]{64}$/);
    expect(await state(f.survey)).toEqual(before);
    expect(await events(f.survey)).toEqual([]);
    const id = await correct(
      f.survey,
      request,
      r.review_receipt,
      from,
      to,
      false,
      " \t原記録と照合\n ",
    );
    const after = await state(f.survey);
    expect({
      ...after,
      started_at: before.started_at,
      ended_at: before.ended_at,
      updated_at: before.updated_at,
    }).toEqual(before);
    expect(new Date(after.started_at).toISOString()).toBe(new Date(from).toISOString());
    expect(new Date(after.ended_at).toISOString()).toBe(new Date(to).toISOString());
    const history = await events(f.survey);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id,
      changed_by: owner.id,
      request_id: request,
      reason: "原記録と照合",
      outside_observation_count: "0",
      conflict_confirmation_required: false,
    });
    expect(history[0].old_started_at.toISOString()).toBe(new Date(start).toISOString());
    expect(history[0].old_ended_at.toISOString()).toBe(new Date(end).toISOString());
    expect(history[0].new_started_at.toISOString()).toBe(new Date(from).toISOString());
    expect(history[0].new_ended_at.toISOString()).toBe(new Date(to).toISOString());
    expect(history[0].actor_participant_id).toBeTruthy();
    expect(history[0].actor_binding_id).toBeTruthy();
    expect(history[0].changed_at).toBeInstanceOf(Date);
  });

  it("allows ended historical Survey correction at an archived Site", async () => {
    const f = await fixture();
    await ownerQ("update public.sites set archived_at=now() where id=$1", [f.site]);
    const request = randomUUID();
    const r = await review(f.survey, request);
    await correct(f.survey, request, r.review_receipt);
    expect(await events(f.survey)).toHaveLength(1);
  });

  it.each(["review", "correct"])(
    "%s denies foreign, administrator, anonymous and Guest with no authority widening",
    async (op) => {
      const f = await fixture();
      const request = randomUUID();
      const r = await review(f.survey, request);
      const sql = op === "review" ? reviewSql : correctSql;
      const args =
        op === "review"
          ? [f.survey, proposedStart, proposedEnd, request]
          : [f.survey, proposedStart, proposedEnd, "reason", request, r.review_receipt, false];
      for (const actor of [other, administrator, null])
        await expect(queryAs(actor, sql, args)).rejects.toMatchObject({ code: "42501" });
      await expect(queryAs(guest, sql, args, { is_anonymous: true })).rejects.toMatchObject({
        code: "42501",
      });
      expect(await events(f.survey)).toEqual([]);
    },
  );

  it.each(["revoked", "disabled", "deleted", "anonymous-claim"])(
    "rejects current ineligible owner (%s), including successful replay",
    async (kind) => {
      const user = await createTestUser(`time-ineligible-${kind}`);
      extraUsers.push(user);
      const q: UserQuery = (sql, args) => queryAs(user, sql, args);
      const f = await fixture(q);
      const request = randomUUID();
      const r = await review(f.survey, request, proposedStart, proposedEnd, user);
      await correct(
        f.survey,
        request,
        r.review_receipt,
        proposedStart,
        proposedEnd,
        false,
        "reason",
        user,
      );
      if (kind === "revoked")
        await admin.query(
          "update public.participant_auth_bindings set revoked_at=now(),revoke_reason='test' where auth_subject=$1",
          [user.id],
        );
      if (kind === "disabled")
        await admin.query(
          "update public.participants set status='disabled' where id=(select participant_id from public.participant_auth_bindings where auth_subject=$1)",
          [user.id],
        );
      if (kind === "deleted")
        await admin.query("update auth.users set deleted_at=now() where id=$1", [user.id]);
      const overrides = kind === "anonymous-claim" ? { is_anonymous: true } : {};
      await expect(
        queryAs(user, reviewSql, [f.survey, start, end, randomUUID()], overrides),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        queryAs(
          user,
          correctSql,
          [f.survey, proposedStart, proposedEnd, "reason", request, r.review_receipt, false],
          overrides,
        ),
      ).rejects.toMatchObject({ code: "42501" });
    },
  );

  it.each(["open", "archived", "v2"])("rejects %s Survey review and correction", async (kind) => {
    const f = await fixture(ownerQ, undefined, kind !== "open");
    if (kind === "archived") await archive("survey", f.survey);
    const id = kind === "v2" ? v2Survey : f.survey;
    for (const run of [() => review(id), () => correct(id, randomUUID(), "0".repeat(64))])
      await expect(run()).rejects.toMatchObject({
        message: kind === "v2" ? "survey_time_v1_required" : "survey_time_ended_active_required",
      });
    expect(await events(id)).toEqual([]);
  });

  it.each([
    [null, end],
    [start, null],
    [end, start],
    [start, end],
    ["infinity", end],
    [start, "infinity"],
  ])("rejects invalid or unchanged review interval (%s, %s)", async (from, to) => {
    const f = await fixture();
    await expect(ownerQ(reviewSql, [f.survey, from, to, randomUUID()])).rejects.toMatchObject({
      message: "survey_time_invalid_interval",
      code: "22023",
    });
    expect(await events(f.survey)).toEqual([]);
  });

  it("validates explicit inputs, human reason and reviewed confirmation", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    for (const reason of [null, "", " \n\t ", "x".repeat(2001)])
      await expect(
        correct(f.survey, request, r.review_receipt, proposedStart, proposedEnd, false, reason),
      ).rejects.toMatchObject({ message: "survey_time_reason_required" });
    await expect(
      correct(f.survey, request, r.review_receipt, proposedStart, proposedEnd, null),
    ).rejects.toMatchObject({ message: "survey_time_invalid_request" });
    await expect(
      ownerQ(reviewSql, [null, proposedStart, proposedEnd, request]),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      ownerQ(reviewSql, [f.survey, proposedStart, proposedEnd, null]),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(correct(f.survey, request, null)).rejects.toMatchObject({
      message: "survey_time_re_review_required",
    });
    await correct(
      f.survey,
      request,
      r.review_receipt,
      proposedStart,
      proposedEnd,
      false,
      "x".repeat(2000),
    );
  });

  it("includes active and archived children; warning changes no rows and requires explicit reviewed confirmation", async () => {
    const f = await fixture();
    await child(f.survey, start);
    await child(f.survey, end);
    await child(f.survey, "2026-08-26T23:59:59Z");
    const archived = await child(f.survey, "2026-08-27T04:00:01Z");
    await archive("observation", archived);
    const request = randomUUID();
    const before = await state(f.survey);
    const r = await review(f.survey, request, start, "2026-08-27T03:00:00Z");
    expect(r).toMatchObject({ outside_observation_count: "3", confirmation_required: true });
    expect(await state(f.survey)).toEqual(before);
    expect(await events(f.survey)).toEqual([]);
    await expect(
      correct(f.survey, request, r.review_receipt, start, "2026-08-27T03:00:00Z"),
    ).rejects.toMatchObject({ message: "survey_time_confirmation_required" });
    expect(await state(f.survey)).toEqual(before);
    expect(await events(f.survey)).toEqual([]);
    await correct(f.survey, request, r.review_receipt, start, "2026-08-27T03:00:00Z", true);
    expect((await events(f.survey))[0]).toMatchObject({
      outside_observation_count: "3",
      conflict_confirmation_required: true,
    });
  });

  it.each(["survey", "insert", "time", "archive", "restore", "membership", "archive-restore-ABA"])(
    "requires re-review after changed %s state",
    async (kind) => {
      const f = await fixture();
      const o = await child(f.survey);
      const target = await fixture();
      if (kind === "restore") await archive("observation", o);
      const request = randomUUID();
      const r = await review(f.survey, request);
      if (kind === "survey") {
        const competing = randomUUID();
        const reviewed = await review(f.survey, competing, start, "2026-08-27T03:30Z");
        await correct(f.survey, competing, reviewed.review_receipt, start, "2026-08-27T03:30Z");
      }
      if (kind === "insert") await child(f.survey);
      if (kind === "time")
        await ownerQ(
          "select public.correct_observation_time($1,'2026-08-27T03:00Z','manual','time correction')",
          [o],
        );
      if (kind === "archive" || kind === "archive-restore-ABA") await archive("observation", o);
      if (kind === "restore" || kind === "archive-restore-ABA")
        await ownerQ("select public.restore_observation_v1($1,'restore',$2)", [o, randomUUID()]);
      if (kind === "membership")
        await ownerQ("select public.correct_observation_survey_v1($1,$2,$3,'membership',$4)", [
          o,
          f.survey,
          target.survey,
          randomUUID(),
        ]);
      const before = await state(f.survey);
      await expect(
        correct(f.survey, request, r.review_receipt, proposedStart, proposedEnd, true),
      ).rejects.toMatchObject({ message: "survey_time_re_review_required" });
      expect(await state(f.survey)).toEqual(before);
      expect((await events(f.survey)).filter((event) => event.request_id === request)).toEqual([]);
      const fresh = await review(f.survey, request);
      await correct(f.survey, request, fresh.review_receipt, proposedStart, proposedEnd, true);
    },
  );

  it("binds receipt to proposal, target and logical request and ignores forged GUC authority", async () => {
    const f = await fixture();
    const otherTarget = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    for (const args of [
      [f.survey, proposedStart, proposedEnd, "reason", randomUUID(), r.review_receipt, true],
      [otherTarget.survey, proposedStart, proposedEnd, "reason", request, r.review_receipt, true],
      [f.survey, start, proposedEnd, "reason", request, r.review_receipt, true],
      [f.survey, proposedStart, proposedEnd, "reason", request, "0".repeat(64), true],
    ])
      await expect(
        asUser(owner, async (q) => {
          await q("select set_config('satoyama.survey_time_correction','on',true)");
          await q(correctSql, args);
        }),
      ).rejects.toMatchObject({ message: "survey_time_re_review_required" });
    expect(await events(f.survey)).toEqual([]);
  });

  it.each(["survey", "observation"])(
    "detects %s change-and-back even with the same transaction xmin",
    async (kind) => {
      const f = await fixture();
      const o = await child(f.survey);
      const request = randomUUID();
      await expect(
        asUser(owner, async (q) => {
          // Make the reviewed tuple already belong to this transaction. xmin alone
          // cannot distinguish the following same-transaction tuple replacements.
          const table = kind === "survey" ? "surveys" : "observations";
          const id = kind === "survey" ? f.survey : o;
          await q(`update public.${table} set updated_at=updated_at where id=$1`, [id]);
          const r = (await q<Review>(reviewSql, [f.survey, proposedStart, proposedEnd, request]))
            .rows[0];
          if (kind === "survey") {
            // Two legitimate corrections restore the instants but replace the tuple.
            for (const from of ["2026-08-26T23:30Z", start]) {
              const competing = randomUUID();
              const reviewed = (await q<Review>(reviewSql, [id, from, end, competing])).rows[0];
              await q(correctSql, [
                id,
                from,
                end,
                "change-and-back",
                competing,
                reviewed.review_receipt,
                false,
              ]);
            }
          } else {
            await q(
              "select public.correct_observation_time($1,'2026-08-27T03:00Z','manual','change')",
              [id],
            );
            await q(
              "select public.correct_observation_time($1,'2026-08-27T02:00Z','manual','back')",
              [id],
            );
          }
          await q(correctSql, [
            f.survey,
            proposedStart,
            proposedEnd,
            "stale",
            request,
            r.review_receipt,
            true,
          ]);
        }),
      ).rejects.toMatchObject({ message: "survey_time_re_review_required" });
      expect(await events(f.survey)).toEqual([]);
    },
  );

  it("uses absolute instants independent of caller display timezone", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await asUser(owner, async (q) => {
      await q("set local timezone='Pacific/Honolulu'");
      return (await q<Review>(reviewSql, [f.survey, proposedStart, proposedEnd, request])).rows[0];
    });
    await asUser(owner, async (q) => {
      await q("set local timezone='Asia/Tokyo'");
      await q(correctSql, [
        f.survey,
        proposedStart,
        proposedEnd,
        "reason",
        request,
        r.review_receipt,
        false,
      ]);
    });
    expect((await state(f.survey)).time_zone).toBe("Asia/Tokyo");
  });

  it("replays original event after later correction/archive and rejects conflicting UUID reuse", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    const id = await correct(f.survey, request, r.review_receipt);
    const second = randomUUID();
    const r2 = await review(f.survey, second, start, end);
    await correct(f.survey, second, r2.review_receipt, start, end);
    await archive("survey", f.survey);
    const before = await state(f.survey);
    expect(await correct(f.survey, request, r.review_receipt)).toBe(id);
    expect(await state(f.survey)).toEqual(before);
    expect(await events(f.survey)).toHaveLength(2);
    const target = await fixture();
    for (const run of [
      () => correct(f.survey, request, r.review_receipt, start, proposedEnd),
      () =>
        correct(
          f.survey,
          request,
          r.review_receipt,
          proposedStart,
          proposedEnd,
          false,
          "different reason",
        ),
      () => correct(target.survey, request, r.review_receipt),
      () => correct(f.survey, request, "0".repeat(64)),
    ])
      await expect(run()).rejects.toMatchObject({
        message: "survey_time_request_conflict",
        code: "23505",
      });
    await expect(
      correct(
        f.survey,
        request,
        r.review_receipt,
        proposedStart,
        proposedEnd,
        false,
        "原記録と照合",
        other,
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("retains history at v1→v2 cutover, removes v1 history/replay authority and adds no v2 disclosure", async () => {
    const f = await fixture(ownerQ, officialSite);
    const request = randomUUID();
    const r = await review(f.survey, request);
    await correct(f.survey, request, r.review_receipt);
    expect(
      (
        await ownerQ("select * from public.survey_time_change_events where survey_id=$1", [
          f.survey,
        ])
      ).rows,
    ).toHaveLength(1);
    await ownerQ("select public.upgrade_survey_authorization($1,$2,'cutover')", [
      f.survey,
      program,
    ]);
    expect(await events(f.survey)).toHaveLength(1);
    expect(
      (
        await ownerQ("select * from public.survey_time_change_events where survey_id=$1", [
          f.survey,
        ])
      ).rows,
    ).toEqual([]);
    await expect(correct(f.survey, request, r.review_receipt)).rejects.toMatchObject({
      message: "survey_time_v1_required",
    });
  });

  it("restricts history reads and structurally rejects UPDATE/DELETE even as trusted SQL", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    const id = await correct(f.survey, request, r.review_receipt);
    await archive("survey", f.survey);
    expect(
      (await ownerQ("select * from public.survey_time_change_events where id=$1", [id])).rows,
    ).toHaveLength(1);
    for (const actor of [other, administrator])
      expect(
        (await queryAs(actor, "select * from public.survey_time_change_events where id=$1", [id]))
          .rows,
      ).toEqual([]);
    for (const sql of [
      "update public.survey_time_change_events set reason='tamper' where id=$1",
      "delete from public.survey_time_change_events where id=$1",
    ]) {
      await expect(ownerQ(sql, [id])).rejects.toMatchObject({ code: "42501" });
      await expect(admin.query(sql, [id])).rejects.toMatchObject({
        message: "survey_time_history_append_only",
      });
    }
    await expect(
      ownerQ(
        "insert into public.survey_time_change_events select * from public.survey_time_change_events where id=$1",
        [id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    for (const role of ["anon", "authenticated", "service_role"]) {
      const privileges = (
        await admin.query(
          `select has_table_privilege($1,'private.survey_time_review_key','select,insert,update,delete') as secret,
        has_table_privilege($1,'public.survey_time_change_events','insert,update,delete,truncate') as history,
        has_function_privilege($1,'private.v1_survey_time_review_state(public.surveys,timestamptz,timestamptz,uuid)','execute') as helper`,
          [role],
        )
      ).rows[0];
      expect(privileges).toEqual({ secret: false, history: false, helper: false });
    }
  });

  it("preserves complete Observation/Media values and existing correction provenance", async () => {
    const f = await fixture();
    const o = await child(f.survey);
    await ownerQ(
      "select public.correct_observation_time($1,'2026-08-27T03:00Z','manual','time provenance')",
      [o],
    );
    const location = (
      await ownerQ(
        "insert into public.locations(site_id,name) values($1,'retained place') returning id",
        [f.site],
      )
    ).rows[0].id;
    await ownerQ("select public.correct_survey_place($1,$2,$3,'place provenance')", [
      f.survey,
      f.site,
      location,
    ]);
    await ownerQ("select public.correct_observation_place($1,$2,'place provenance')", [
      o,
      location,
    ]);
    await ownerQ(
      `insert into public.media_assets(observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,captured_at,captured_at_source)
      values($1,$2,'image',$3,'image/jpeg',123,'2026-08-27T01:00Z','exif')`,
      [o, randomUUID(), `${owner.id}/survey-time/original.jpg`],
    );
    const snapshot = async () =>
      (
        await admin.query(
          `select
      (select to_jsonb(s)-'started_at'-'ended_at'-'updated_at' from public.surveys s where id=$1) as survey,
      (select jsonb_agg(o order by id) from public.observations o where survey_id=$1) as observations,
      (select jsonb_agg(m order by id) from public.media_assets m where observation_id=$2) as media,
      (select jsonb_agg(e order by id) from public.place_change_events e where survey_id=$1 or observation_id=$2) as places,
      (select jsonb_agg(e order by id) from public.observation_time_change_events e where observation_id=$2) as times`,
          [f.survey, o],
        )
      ).rows[0];
    const before = await snapshot();
    for (const value of Object.values(before)) expect(value).not.toBeNull();
    const request = randomUUID();
    const r = await review(f.survey, request);
    await correct(f.survey, request, r.review_receipt);
    expect(await snapshot()).toEqual(before);
  });

  it("preserves the endSurvey initial-close UPDATE without correction history", async () => {
    const f = await fixture(ownerQ, undefined, false);
    const before = await state(f.survey);
    await ownerQ("update public.surveys set ended_at=$2 where id=$1", [f.survey, end]);
    const after = await state(f.survey);
    expect({ ...after, ended_at: null, updated_at: before.updated_at }).toEqual(before);
    expect(new Date(after.ended_at).toISOString()).toBe(new Date(end).toISOString());
    expect(await events(f.survey)).toEqual([]);
  });

  it.each(["repeatable read", "serializable"])(
    "rejects fixed %s snapshots instead of accepting stale child review",
    async (isolation) => {
      const f = await fixture();
      const db = await admin.connect();
      try {
        await db.query(`begin isolation level ${isolation}`);
        await db.query("select set_config('request.jwt.claims',$1,true)", [
          JSON.stringify({ sub: owner.id, role: "authenticated", is_anonymous: false }),
        ]);
        await db.query("set local role authenticated");
        await expect(
          db.query(reviewSql, [f.survey, proposedStart, proposedEnd, randomUUID()]),
        ).rejects.toMatchObject({ message: "survey_time_read_committed_required", code: "25001" });
      } finally {
        await db.query("rollback");
        db.release();
      }
    },
  );

  it.each(["insert", "time", "archive", "membership", "correction", "same-proposal"])(
    "rechecks after waiting for concurrent %s writer",
    async (kind) => {
      const f = await fixture();
      const o = await child(f.survey);
      const target = await fixture();
      const request = randomUUID();
      const r = await review(f.survey, request);
      const competing = randomUUID();
      const competingStart = kind === "same-proposal" ? proposedStart : start;
      const otherReview = await review(f.survey, competing, competingStart, proposedEnd);
      const application = `survey-time-${randomUUID()}`;
      let pending: Promise<unknown> | undefined;
      await asUser(owner, async (q) => {
        if (kind === "insert") await child(f.survey, "2026-08-27T06:00Z", q);
        if (kind === "time")
          await q(
            "select public.correct_observation_time($1,'2026-08-27T06:00Z','manual','concurrent time')",
            [o],
          );
        if (kind === "archive")
          await q("select public.archive_observation_v1($1,'concurrent archive',$2)", [
            o,
            randomUUID(),
          ]);
        if (kind === "membership")
          await q(
            "select public.correct_observation_survey_v1($1,$2,$3,'concurrent membership',$4)",
            [o, f.survey, target.survey, randomUUID()],
          );
        if (kind === "correction" || kind === "same-proposal")
          await q(correctSql, [
            f.survey,
            competingStart,
            proposedEnd,
            "competing",
            competing,
            otherReview.review_receipt,
            false,
          ]);
        pending = asUser(owner, async (waitingQ) => {
          await waitingQ("select set_config('application_name',$1,true)", [application]);
          await waitingQ(correctSql, [
            f.survey,
            proposedStart,
            proposedEnd,
            "stale",
            request,
            r.review_receipt,
            true,
          ]);
        }).then(
          () => "unexpected success",
          (error: Error) => error.message,
        );
        await waitForLock(application);
      });
      expect(await pending).toBe("survey_time_re_review_required");
      expect((await events(f.survey)).filter((e) => e.request_id === request)).toEqual([]);
    },
  );

  it("makes child writers wait behind correction without descendant-first locking", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    const application = `survey-child-${randomUUID()}`;
    let pending: Promise<string> | undefined;
    await asUser(owner, async (q) => {
      await q(correctSql, [
        f.survey,
        proposedStart,
        proposedEnd,
        "correction",
        request,
        r.review_receipt,
        false,
      ]);
      pending = asUser(owner, async (waitingQ) => {
        await waitingQ("select set_config('application_name',$1,true)", [application]);
        return child(f.survey, "2026-08-27T02:00Z", waitingQ);
      });
      await waitForLock(application);
    });
    expect(await pending).toBeTruthy();
    expect(await events(f.survey)).toHaveLength(1);
  });

  it("serializes concurrent exact retries into one successful event", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    const results = await Promise.all([
      correct(f.survey, request, r.review_receipt),
      correct(f.survey, request, r.review_receipt),
    ]);
    expect(results[0]).toBe(results[1]);
    expect(await events(f.survey)).toHaveLength(1);
  });

  it.each(["review", "correct"])(
    "%s re-authorizes after waiting for canonical binding revocation",
    async (operation) => {
      const user = await createTestUser("survey-time-binding-race");
      extraUsers.push(user);
      const q: UserQuery = (sql, args) => queryAs(user, sql, args);
      const f = await fixture(q);
      const request = randomUUID();
      const r = await review(f.survey, request, proposedStart, proposedEnd, user);
      const db = await admin.connect();
      const application = `time-identity-${randomUUID()}`;
      let pending: Promise<string> | undefined;
      try {
        await db.query("begin");
        await db.query(
          "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='race' where auth_subject=$1",
          [user.id],
        );
        pending = asUser(user, async (waitingQ) => {
          await waitingQ("select set_config('application_name',$1,true)", [application]);
          if (operation === "review")
            await waitingQ(reviewSql, [f.survey, proposedStart, proposedEnd, request]);
          else
            await waitingQ(correctSql, [
              f.survey,
              proposedStart,
              proposedEnd,
              "race",
              request,
              r.review_receipt,
              false,
            ]);
          return "unexpected success";
        }).catch((error: Error) => error.message);
        await waitForLock(application);
        await db.query("commit");
        expect(await pending).toBe("survey_time_unavailable");
      } finally {
        await db.query("rollback");
        db.release();
        await pending;
      }
      expect(await events(f.survey)).toEqual([]);
    },
  );

  it.each(["archive", "cutover"])(
    "rejects a correction after concurrent Survey %s wins",
    async (operation) => {
      const f = await fixture(ownerQ, officialSite);
      const request = randomUUID();
      const r = await review(f.survey, request);
      const application = `time-lifecycle-${randomUUID()}`;
      let pending: Promise<string> | undefined;
      await asUser(owner, async (q) => {
        if (operation === "archive")
          await q("select public.archive_survey_v1($1,'race',$2)", [f.survey, randomUUID()]);
        else
          await q("select public.upgrade_survey_authorization($1,$2,'race')", [f.survey, program]);
        pending = asUser(owner, async (waitingQ) => {
          await waitingQ("select set_config('application_name',$1,true)", [application]);
          await waitingQ(correctSql, [
            f.survey,
            proposedStart,
            proposedEnd,
            "race",
            request,
            r.review_receipt,
            false,
          ]);
          return "unexpected success";
        }).catch((error: Error) => error.message);
        await waitForLock(application);
      });
      expect(await pending).toBe(
        operation === "archive" ? "survey_time_ended_active_required" : "survey_time_v1_required",
      );
      expect(await events(f.survey)).toEqual([]);
    },
  );

  it("rejects unrelated changes introduced by a later trigger and rolls the correction back", async () => {
    const f = await fixture();
    const request = randomUUID();
    const r = await review(f.survey, request);
    const before = await state(f.survey);
    // A narrowly scoped test-only trigger models a future normal mutable column.
    await admin.query(`create function private.test_survey_time_shape() returns trigger
      language plpgsql set search_path='' as $$ begin
        if new.id='${f.survey}'::uuid then new.time_zone := 'UTC'; end if;
        return new; end; $$;
      create trigger zzz_test_survey_time_shape before update on public.surveys
        for each row execute function private.test_survey_time_shape()`);
    try {
      await expect(correct(f.survey, request, r.review_receipt)).rejects.toMatchObject({
        message: "survey_time_fields_immutable",
      });
      expect(await state(f.survey)).toEqual(before);
      expect(await events(f.survey)).toEqual([]);
      expect(
        (
          await admin.query(
            "select * from private.v1_survey_time_transition_gate where survey_id=$1",
            [f.survey],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await admin.query(
        "drop trigger zzz_test_survey_time_shape on public.surveys; drop function private.test_survey_time_shape()",
      );
    }
  });
});
