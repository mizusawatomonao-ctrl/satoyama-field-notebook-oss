import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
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
} from "./db";

let administrator: TestUser;
let creator: TestUser;
let manager: TestUser;
let target: TestUser;
let program: string;
let site: string;
let targetId: string;
const users: TestUser[] = [];
type Mutation = "grant" | "revoke";
type Role = "viewer" | "contributor";
const grantSql = `select public.grant_session_membership($1,$2,$3,$4,$5,$6) generation`;
const revokeSql = `select public.revoke_session_membership($1,$2,$3) generation`;
const endSql = `select public.end_official_survey($1,'unknown',null,'no field log','close',$2)`;

async function participantId(user: TestUser): Promise<string> {
  return (
    await admin.query<{ id: string }>(
      `select participant_id id from public.participant_auth_bindings
       where auth_subject=$1 order by binding_epoch desc limit 1`,
      [user.id],
    )
  ).rows[0].id;
}

async function newUser(label: string) {
  const user = await createTestUser(`h1-${label}`);
  users.push(user);
  return user;
}

async function createSession(programId = program) {
  return (
    await queryAs<{ id: string }>(
      creator,
      `select public.create_official_survey($1,$2,null,null,'Asia/Tokyo',null,null,null,$3) id`,
      [programId, site, randomUUID()],
    )
  ).rows[0].id;
}

async function grant(
  survey: string,
  role: Role = "viewer",
  user: TestUser | null = manager,
  participant = targetId,
  from: string | null = null,
  until: string | null = null,
  reason = " membership change ",
) {
  return Number(
    (
      await queryAs<{ generation: string }>(user, grantSql, [
        survey,
        participant,
        role,
        from,
        until,
        reason,
      ])
    ).rows[0].generation,
  );
}

async function revoke(survey: string, user: TestUser | null = manager, participant = targetId) {
  return Number(
    (
      await queryAs<{ generation: string }>(user, revokeSql, [
        survey,
        participant,
        " membership revoke ",
      ])
    ).rows[0].generation,
  );
}

async function snapshot(survey: string, participant = targetId) {
  return (
    await admin.query<{ projection: unknown; events: unknown[] }>(
      `select (select to_jsonb(m) from public.session_memberships m
        where m.survey_id=$1 and m.participant_id=$2) projection,
        coalesce((select jsonb_agg(to_jsonb(e) order by generation)
          from public.session_membership_events e
          where e.survey_id=$1 and e.participant_id=$2),'[]'::jsonb) events`,
      [survey, participant],
    )
  ).rows[0];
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
  await client.query("set local statement_timeout='15s'");
}

async function pid(client: PoolClient) {
  return (await client.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
}

async function waitForLock(waiter: number, blocker: number) {
  await expect
    .poll(
      async () => {
        const result = await admin.query<{ blocked: boolean }>(
          `select $2::int=any(pg_blocking_pids($1)) blocked`,
          [waiter, blocker],
        );
        return result.rows[0].blocked;
      },
      { timeout: 5_000 },
    )
    .toBe(true);
}

// Probe lock ownership without adding a wait or changing lock order.
async function expectHeld(sql: string, value: string) {
  const probe = await admin.connect();
  try {
    await probe.query("begin");
    await expect(probe.query(sql, [value])).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await probe.query("rollback");
    probe.release();
  }
}

function pendingMutation(
  client: PoolClient,
  kind: Mutation,
  survey: string,
  participant = targetId,
) {
  return client
    .query<{ generation: string }>(
      kind === "grant" ? grantSql : revokeSql,
      kind === "grant"
        ? [survey, participant, "viewer", null, null, "race"]
        : [survey, participant, "race"],
    )
    .then(
      (result) => ({ generation: Number(result.rows[0].generation), error: null }),
      (error: Error & { code?: string }) => ({ generation: null, error }),
    );
}

beforeAll(async () => {
  [administrator, creator, manager, target] = await Promise.all([
    newUser("admin"),
    newUser("creator"),
    newUser("manager"),
    newUser("target"),
  ]);
  targetId = await participantId(target);
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [await participantId(administrator)],
  );
  program = (
    await queryAs<{ id: string }>(administrator, `select public.create_program('H1','fixture') id`)
  ).rows[0].id;
  for (const user of [creator, manager]) {
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
      program,
      await participantId(user),
    ]);
  }
  site = (await queryAs<{ id: string }>(creator, `select public.create_site_v2('H1 field') id`))
    .rows[0].id;
});

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.5b-H1 membership authorization and lifecycle", () => {
  it("requires neither Site role nor Session membership and keeps actor/reason/event semantics", async () => {
    const survey = await createSession();
    const actor = await participantId(manager);
    expect(
      (await admin.query(`select 1 from public.site_roles where participant_id=$1`, [actor]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await admin.query(`select 1 from public.session_memberships where participant_id=$1`, [
          actor,
        ])
      ).rowCount,
    ).toBe(0);
    expect(await grant(survey)).toBe(1);
    expect(await grant(survey, "contributor")).toBe(2);
    expect(await revoke(survey)).toBe(3);
    const state = await snapshot(survey);
    expect(state.projection).toMatchObject({
      status: "revoked",
      generation: 3,
      granted_by_participant_id: actor,
      grant_reason: "membership change",
      revoked_by_participant_id: actor,
      revoke_reason: "membership revoke",
    });
    expect(state.events).toMatchObject([
      {
        generation: 1,
        action: "granted",
        actor_participant_id: actor,
        reason: "membership change",
      },
      { generation: 2, action: "role_changed", role_before: "viewer", role_after: "contributor" },
      {
        generation: 3,
        action: "revoked",
        role_before: "contributor",
        role_after: null,
        actor_participant_id: actor,
        reason: "membership revoke",
      },
    ]);
    expect(
      (await queryAs(manager, `select id from public.surveys where id=$1`, [survey])).rowCount,
    ).toBe(0);
    await expect(
      queryAs(manager, `select public.get_session_viewer_safe($1)`, [survey]),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.each(["open", "ended"])(
    "%s denies global admin, Site-only, Session-only, unrelated, revoked and expired leaders",
    async (state) => {
      const survey = await createSession();
      const siteOnly = await newUser("site-only");
      const unrelated = await newUser("unrelated");
      const revoked = await newUser("revoked");
      const expired = await newUser("expired");
      await grant(survey);
      await queryAs(creator, `select public.grant_site_role($1,$2,'steward',null,'fixture')`, [
        site,
        await participantId(siteOnly),
      ]);
      const other = (
        await queryAs<{ id: string }>(
          administrator,
          `select public.create_program('other H1','fixture') id`,
        )
      ).rows[0].id;
      await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
        other,
        await participantId(unrelated),
      ]);
      for (const user of [revoked]) {
        await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
          program,
          await participantId(user),
        ]);
      }
      await queryAs(administrator, `select public.revoke_program_leader($1,$2,'fixture')`, [
        program,
        await participantId(revoked),
      ]);
      // Retained expired assignment fixture; immutable grant rows are never rewritten.
      await admin.query(
        `insert into public.program_roles(program_id,participant_id,valid_from,valid_until,
        grant_reason,granted_by_participant_id)
       values($1,$2,clock_timestamp()-interval '2 seconds',clock_timestamp()-interval '1 second',
        'expired fixture',$3)`,
        [program, await participantId(expired), await participantId(administrator)],
      );
      if (state === "ended") await endOfficialSession(manager, survey);
      const before = await snapshot(survey);
      for (const user of [administrator, siteOnly, target, unrelated, revoked, expired]) {
        await expect(grant(survey, "viewer", user)).rejects.toMatchObject({ code: "42501" });
        await expect(revoke(survey, user)).rejects.toMatchObject({ code: "42501" });
      }
      expect(await snapshot(survey)).toEqual(before);
    },
  );

  it("denies anon, absent authentication and anonymous credentials", async () => {
    const survey = await createSession();
    await grant(survey);
    await expect(grant(survey, "viewer", null)).rejects.toMatchObject({ code: "42501" });
    await expect(revoke(survey, null)).rejects.toMatchObject({ code: "42501" });
    for (const [sql, params] of [
      [grantSql, [survey, targetId, "viewer", null, null, "fixture"]],
      [revokeSql, [survey, targetId, "fixture"]],
    ] as const) {
      await expect(
        asUser(manager, (query) => query(sql, [...params]), { sub: null }),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        asUser(manager, (query) => query(sql, [...params]), { is_anonymous: true }),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it.each(["open", "ended"])(
    "%s rejects known inactive, Guest, unconfirmed and unbound target codes",
    async (state) => {
      const survey = await createSession();
      if (state === "ended") await endOfficialSession(manager, survey);
      const disabled = await newUser("disabled");
      const retained = await newUser("retained");
      const unconfirmed = await newUser("unconfirmed");
      const unbound = await newUser("unbound");
      const guest = await newUser("guest");
      const ids = await Promise.all(
        [disabled, retained, unconfirmed, unbound, guest].map(participantId),
      );
      for (const [id, status] of [
        [ids[0], "disabled"],
        [ids[1], "retained"],
      ]) {
        await admin.query(`update public.participants set status=$2 where id=$1`, [id, status]);
      }
      await admin.query(
        `update auth.users set email_confirmed_at=null,phone_confirmed_at=null where id=$1`,
        [unconfirmed.id],
      );
      await admin.query(
        `update public.participant_auth_bindings set revoked_at=clock_timestamp(),
      revoke_reason='fixture' where participant_id=$1`,
        [ids[3]],
      );
      const fixture = await admin.connect();
      try {
        await fixture.query("begin");
        await fixture.query("set local session_replication_role='replica'");
        await fixture.query(
          `update public.participants set origin_kind='guest',current_kind='guest' where id=$1`,
          [ids[4]],
        );
        await fixture.query(
          `update public.participant_auth_bindings set auth_kind='anonymous' where participant_id=$1`,
          [ids[4]],
        );
        await fixture.query(`update auth.users set is_anonymous=true where id=$1`, [guest.id]);
        await fixture.query("commit");
      } finally {
        await fixture.query("rollback");
        fixture.release();
      }
      for (const id of [...ids, randomUUID()]) {
        await expect(grant(survey, "viewer", manager, id)).rejects.toMatchObject({
          message: "active_participant_required",
        });
        expect(await snapshot(survey, id)).toEqual({ projection: null, events: [] });
      }
      await expect(
        asUser(
          guest,
          (query) => query(grantSql, [survey, targetId, "viewer", null, null, "fixture"]),
          { is_anonymous: true },
        ),
      ).rejects.toMatchObject({ code: "42501" });
      // Revocation must not strand a stored-active membership when the target becomes ineligible.
      const account = await newUser("disabled-member");
      const accountId = await participantId(account);
      await grant(survey, "viewer", manager, accountId);
      await admin.query(`update public.participants set status='disabled' where id=$1`, [
        accountId,
      ]);
      expect(await revoke(survey, manager, accountId)).toBe(2);
    },
  );

  it("validates reasons/intervals, preserves explicit-start no-op, and adds no mutation replay", async () => {
    const survey = await createSession();
    await expect(
      grant(survey, "viewer", manager, targetId, null, null, "   "),
    ).rejects.toMatchObject({ message: "membership_reason_required" });
    await expect(
      grant(survey, "viewer", manager, targetId, "2000-01-02T00:00:00Z", "2000-01-01T00:00:00Z"),
    ).rejects.toMatchObject({ message: "membership_interval_invalid" });
    expect(await grant(survey, "viewer", manager, targetId, "2000-01-01T00:00:00Z")).toBe(1);
    expect(await grant(survey, "viewer", manager, targetId, "2000-01-01T00:00:00Z")).toBe(1);
    expect((await snapshot(survey)).events).toHaveLength(1);
    expect(await grant(survey)).toBe(2);
    expect(await grant(survey)).toBe(3);
    expect(await revoke(survey)).toBe(4);
    await expect(revoke(survey)).rejects.toMatchObject({ message: "active_membership_required" });
    await expect(revoke(survey, manager, randomUUID())).rejects.toMatchObject({
      message: "active_membership_required",
    });
    await expect(queryAs(manager, revokeSql, [survey, targetId, "   "])).rejects.toMatchObject({
      message: "membership_reason_required",
    });
    expect((await snapshot(survey)).events).toHaveLength(4);
  });

  it.each(["archived", "archived-open"] as const)(
    "keeps %s grant/change/reactivation closed and revoke available",
    async (state) => {
      const survey = await createSession();
      await grant(survey);
      if (state !== "archived-open") await endOfficialSession(manager, survey);
      {
        await queryAs(
          creator,
          `update public.surveys set archived_at=clock_timestamp() where id=$1`,
          [survey],
        );
      }
      // Existing pre-archive viewers keep the A/B/C bounded relational surface.
      await expect(
        queryAs(target, `select public.get_session_viewer_safe($1)`, [survey]),
      ).resolves.toBeDefined();
      const before = await snapshot(survey);
      for (const role of ["viewer", "contributor"] as const) {
        await expect(grant(survey, role)).rejects.toMatchObject({
          message: "active_v2_session_required",
        });
        await expect(
          grant(survey, role, manager, await participantId(administrator)),
        ).rejects.toMatchObject({ message: "active_v2_session_required" });
      }
      expect(await snapshot(survey)).toEqual(before);
      expect(await revoke(survey)).toBe(2);
      await expect(grant(survey)).rejects.toMatchObject({ message: "active_v2_session_required" });
      await expect(
        queryAs(target, `select public.get_session_viewer_safe($1)`, [survey]),
      ).rejects.toMatchObject({ code: "42501" });
    },
  );

  it.each([
    "new",
    "revoked-viewer",
    "revoked-contributor",
    "expired-viewer",
    "active-viewer",
    "active-contributor",
    "expired-contributor",
  ] as const)(
    "ended %s → viewer preserves stored-transition event/generation and validity",
    async (previous) => {
      const survey = await createSession();
      let generation = 0;
      if (previous !== "new") {
        const role = previous.includes("contributor") ? "contributor" : "viewer";
        generation = await grant(
          survey,
          role,
          manager,
          targetId,
          previous.startsWith("expired") ? "2000-01-01T00:00:00Z" : null,
          previous.startsWith("expired") ? "2000-01-02T00:00:00Z" : null,
        );
        if (previous.startsWith("revoked")) generation = await revoke(survey);
      }
      await endOfficialSession(manager, survey);
      const until = "2099-01-01T00:00:00Z";
      expect(await grant(survey, "viewer", manager, targetId, null, until)).toBe(generation + 1);
      const state = await snapshot(survey);
      const action =
        previous === "active-contributor" || previous === "expired-contributor"
          ? "role_changed"
          : "granted";
      expect(state.events.at(-1)).toMatchObject({
        action,
        generation: generation + 1,
        role_after: "viewer",
        status_after: "active",
        valid_until: "2099-01-01T00:00:00+00:00",
      });
      expect(state.projection).toMatchObject({
        role: "viewer",
        status: "active",
        generation: generation + 1,
        valid_until: "2099-01-01T00:00:00+00:00",
      });
      expect(await grant(survey)).toBe(generation + 2);
      expect((await snapshot(survey)).projection).toMatchObject({ valid_until: null });
      await expect(
        queryAs(target, `select public.get_session_viewer_safe($1)`, [survey]),
      ).resolves.toBeDefined();
      expect(
        (await queryAs(target, `select id from public.surveys where id=$1`, [survey])).rowCount,
      ).toBe(0);
      await expect(
        queryAs(target, `insert into public.observations(survey_id) values($1)`, [survey]),
      ).rejects.toBeDefined();
      for (const table of ["site_roles", "program_roles"])
        expect(
          (await admin.query(`select 1 from public.${table} where participant_id=$1`, [targetId]))
            .rowCount,
        ).toBe(0);
      const before = await snapshot(survey);
      await expect(
        grant(survey, "viewer", manager, targetId, null, "2000-01-02T00:00:00Z"),
      ).rejects.toMatchObject({ message: "membership_interval_invalid" });
      expect(await snapshot(survey)).toEqual(before);
    },
  );

  it.each(["new", "revoked-contributor", "active-viewer", "active-contributor"] as const)(
    "ended %s rejects final contributor without history/projection changes",
    async (previous) => {
      const survey = await createSession();
      if (previous !== "new") {
        await grant(survey, previous === "active-viewer" ? "viewer" : "contributor");
        if (previous === "revoked-contributor") await revoke(survey);
      }
      await endOfficialSession(manager, survey);
      const before = await snapshot(survey);
      await expect(
        grant(survey, "contributor", manager, targetId, null, "2099-01-01T00:00:00Z"),
      ).rejects.toMatchObject({ message: "active_v2_session_required" });
      expect(await snapshot(survey)).toEqual(before);
    },
  );

  it("preserves exact Session scope and v1 owner behavior", async () => {
    const first = await createSession();
    const second = await createSession();
    expect(await grant(first, "contributor")).toBe(1);
    await queryAs(target, `insert into public.observations(survey_id) values($1)`, [first]);
    await expect(
      queryAs(target, `insert into public.observations(survey_id) values($1)`, [second]),
    ).rejects.toBeDefined();
    await expect(
      queryAs(target, `select public.get_session_viewer_safe($1)`, [second]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(revoke(second)).rejects.toMatchObject({ message: "active_membership_required" });
    expect((await snapshot(first)).projection).toMatchObject({ generation: 1, status: "active" });
    expect(await snapshot(second)).toEqual({ projection: null, events: [] });
    const legacy = (
      await queryAs<{ id: string }>(
        creator,
        `insert into public.surveys(site_id) values($1) returning id`,
        [site],
      )
    ).rows[0].id;
    await expect(grant(legacy)).rejects.toMatchObject({ message: "active_v2_session_required" });
    await expect(revoke(legacy)).rejects.toMatchObject({ message: "v2_session_required" });
    await queryAs(creator, `insert into public.observations(survey_id) values($1)`, [legacy]);
    expect(
      (await queryAs(creator, `select id from public.surveys where id=$1`, [legacy])).rowCount,
    ).toBe(1);
  });
});

// One matrix for the existing-Session family: Survey -> Program -> actor
// participant/binding/Auth -> target identity -> membership. Program-role RPCs
// serialize on Program only and must never acquire Survey after Program.
const waits = ["Survey", "Program", "actor", "binding", "Auth", "target", "membership"] as const;
type Wait = (typeof waits)[number];
function blockingRow(stage: Wait, survey: string, actor: string, user: TestUser) {
  switch (stage) {
    case "Survey":
      return { sql: `select 1 from public.surveys where id=$1 for update`, value: survey };
    case "Program":
      return { sql: `select 1 from public.programs where id=$1 for update`, value: program };
    case "actor":
      return { sql: `select 1 from public.participants where id=$1 for update`, value: actor };
    case "binding":
      return {
        sql: `select 1 from public.participant_auth_bindings where auth_subject=$1 for update`,
        value: user.id,
      };
    case "Auth":
      return { sql: `select 1 from auth.users where id=$1 for update`, value: user.id };
    case "target":
      return { sql: `select 1 from public.participants where id=$1 for update`, value: targetId };
    case "membership":
      return {
        sql: `select 1 from public.session_memberships where survey_id=$1 and participant_id='${targetId}'::uuid for update`,
        value: survey,
      };
  }
}

describe("S2.5b-H1 deterministic locking and post-wait authorization", () => {
  it.each(["grant", "revoke"] as const)(
    "%s denies Program leader revocation committed during the wait",
    async (kind) => {
      const actor = await newUser(`revocation-${kind}`);
      const actorId = await participantId(actor);
      await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
        program,
        actorId,
      ]);
      const survey = await createSession();
      await grant(survey);
      if (kind === "grant") await endOfficialSession(manager, survey);
      const before = await snapshot(survey);
      const blocker = await admin.connect();
      const worker = await admin.connect();
      try {
        await beginAs(blocker, administrator);
        await blocker.query(`select public.revoke_program_leader($1,$2,'race')`, [
          program,
          actorId,
        ]);
        await beginAs(worker, actor);
        const workerPid = await pid(worker);
        const pending = pendingMutation(worker, kind, survey);
        await waitForLock(workerPid, await pid(blocker));
        await expectHeld(`select 1 from public.surveys where id=$1 for update nowait`, survey);
        await blocker.query("commit");
        expect((await pending).error).toMatchObject({ code: "42501" });
      } finally {
        await blocker.query("rollback");
        await worker.query("rollback");
        blocker.release();
        worker.release();
      }
      expect(await snapshot(survey)).toEqual(before);
    },
  );

  for (const kind of ["grant", "revoke"] as const) {
    it.each(waits)(`${kind} samples fresh wall time after waiting on %s`, async (stage) => {
      const actor = await newUser(`expiry-${kind}-${stage}`);
      const actorId = await participantId(actor);
      const survey = await createSession();
      await grant(survey);
      if (kind === "grant") await endOfficialSession(manager, survey);
      const before = await snapshot(survey);
      // A real time-limited assignment; no role row is changed during the wait.
      await queryAs(
        administrator,
        `select public.grant_program_leader($1,$2,clock_timestamp()+interval '3 seconds','expiry')`,
        [program, actorId],
      );
      const blocker = await admin.connect();
      const worker = await admin.connect();
      try {
        await blocker.query("begin");
        const row = blockingRow(stage, survey, actorId, actor);
        await blocker.query(row.sql, [row.value]);
        await beginAs(worker, actor);
        const startedAt = (
          await worker.query<{ at: string }>(`select transaction_timestamp()::text at`)
        ).rows[0].at;
        expect(
          (
            await admin.query<{ live: boolean }>(
              `select $3::timestamptz<valid_until and clock_timestamp()<valid_until live
           from public.program_roles where program_id=$1 and participant_id=$2
           and revoked_at is null`,
              [program, actorId, startedAt],
            )
          ).rows[0].live,
        ).toBe(true);
        const workerPid = await pid(worker);
        const pending = pendingMutation(worker, kind, survey);
        await waitForLock(workerPid, await pid(blocker));
        if (stage !== "Survey") {
          await expectHeld(`select 1 from public.surveys where id=$1 for update nowait`, survey);
        }
        if (!["Survey", "Program"].includes(stage)) {
          await expectHeld(`select 1 from public.programs where id=$1 for update nowait`, program);
        }
        if (["target", "membership"].includes(stage)) {
          await expectHeld(
            `select 1 from public.participants where id=$1 for update nowait`,
            actorId,
          );
        }
        if (stage === "membership") {
          await expectHeld(
            `select 1 from public.participants where id=$1 for update nowait`,
            targetId,
          );
        }
        // Wait for the database's real deadline, not a guessed sleep duration.
        await expect
          .poll(
            async () =>
              (
                await admin.query<{ expired: boolean }>(
                  `select clock_timestamp()>=valid_until expired from public.program_roles
             where program_id=$1 and participant_id=$2 and revoked_at is null`,
                  [program, actorId],
                )
              ).rows[0].expired,
            { timeout: 8_000 },
          )
          .toBe(true);
        await blocker.query("commit");
        expect((await pending).error).toMatchObject({
          code: "42501",
          message: "active_program_leader_required",
        });
      } finally {
        await blocker.query("rollback");
        await worker.query("rollback");
        blocker.release();
        worker.release();
      }
      expect(await snapshot(survey)).toEqual(before);
    });
  }

  it.each(["grant", "revoke"] as const)(
    "%s re-resolves canonical identity after binding revocation",
    async (kind) => {
      const actor = await newUser(`binding-${kind}`);
      const actorId = await participantId(actor);
      await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
        program,
        actorId,
      ]);
      const survey = await createSession();
      await grant(survey);
      if (kind === "grant") await endOfficialSession(manager, survey);
      const before = await snapshot(survey);
      const blocker = await admin.connect();
      const worker = await admin.connect();
      try {
        await blocker.query("begin");
        await blocker.query(
          `update public.participant_auth_bindings set revoked_at=clock_timestamp(),
        revoke_reason='race' where participant_id=$1 and revoked_at is null`,
          [actorId],
        );
        await beginAs(worker, actor);
        const workerPid = await pid(worker);
        const pending = pendingMutation(worker, kind, survey);
        await waitForLock(workerPid, await pid(blocker));
        await blocker.query("commit");
        expect((await pending).error).toMatchObject({ code: "42501" });
      } finally {
        await blocker.query("rollback");
        await worker.query("rollback");
        blocker.release();
        worker.release();
      }
      expect(await snapshot(survey)).toEqual(before);
    },
  );

  it("resolves null start after the wait, including interval validation and evidence time", async () => {
    const survey = await createSession();
    const blocker = await admin.connect();
    const worker = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(`select 1 from public.surveys where id=$1 for update`, [survey]);
      await beginAs(worker, manager);
      const workerPid = await pid(worker);
      const pending = pendingMutation(worker, "grant", survey);
      await waitForLock(workerPid, await pid(blocker));
      const releaseAt = (await blocker.query<{ at: string }>(`select clock_timestamp()::text at`))
        .rows[0].at;
      await blocker.query("commit");
      expect((await pending).generation).toBe(1);
      await worker.query("commit");
      const result = await admin.query<{ fresh: boolean; aligned: boolean }>(
        `select m.valid_from>$3::timestamptz fresh,
          m.valid_from=m.granted_at and m.updated_at=e.occurred_at and m.granted_at=e.occurred_at aligned
         from public.session_memberships m join public.session_membership_events e
          using(survey_id,participant_id,generation) where survey_id=$1 and participant_id=$2`,
        [survey, targetId, releaseAt],
      );
      expect(result.rows[0]).toEqual({ fresh: true, aligned: true });
    } finally {
      await blocker.query("rollback");
      await worker.query("rollback");
      blocker.release();
      worker.release();
    }
  });

  it.each(["grant/grant", "grant/revoke", "revoke/grant"] as const)(
    "serializes %s into monotonic distinct generations without deadlock",
    async (order) => {
      const survey = await createSession();
      const seeded = order !== "grant/grant";
      if (seeded) await grant(survey);
      await endOfficialSession(manager, survey);
      const [first, second] = order.split("/") as Mutation[];
      const holder = await admin.connect();
      const waiter = await admin.connect();
      try {
        await beginAs(holder, manager);
        expect((await pendingMutation(holder, first, survey)).generation).toBe(seeded ? 2 : 1);
        await beginAs(waiter, manager);
        const waiterPid = await pid(waiter);
        const pending = pendingMutation(waiter, second, survey);
        await waitForLock(waiterPid, await pid(holder));
        await holder.query("commit");
        expect((await pending).generation).toBe(seeded ? 3 : 2);
        await waiter.query("commit");
      } finally {
        await holder.query("rollback");
        await waiter.query("rollback");
        holder.release();
        waiter.release();
      }
      const state = await snapshot(survey);
      expect(state.events.map((event) => (event as { generation: number }).generation)).toEqual(
        seeded ? [1, 2, 3] : [1, 2],
      );
      expect(state.projection).toMatchObject({
        generation: seeded ? 3 : 2,
        status: second === "revoke" ? "revoked" : "active",
      });
    },
  );

  for (const role of ["viewer", "contributor"] as const) {
    it.each(["grant-first", "end-first"] as const)(`${role} grant vs end: %s`, async (order) => {
      const survey = await createSession();
      const holder = await admin.connect();
      const waiter = await admin.connect();
      try {
        await beginAs(holder, manager);
        await holder.query(
          order === "grant-first" ? grantSql : endSql,
          order === "grant-first"
            ? [survey, targetId, role, null, null, "race"]
            : [survey, randomUUID()],
        );
        await beginAs(waiter, manager);
        const waiterPid = await pid(waiter);
        const pending = waiter
          .query(
            order === "grant-first" ? endSql : grantSql,
            order === "grant-first"
              ? [survey, randomUUID()]
              : [survey, targetId, role, null, null, "race"],
          )
          .then(
            () => null,
            (error: Error) => error.message,
          );
        await waitForLock(waiterPid, await pid(holder));
        await holder.query("commit");
        if (order === "grant-first" || role === "viewer") {
          expect(await pending).toBeNull();
          await waiter.query("commit");
        } else {
          expect(await pending).toBe("active_v2_session_required");
          await waiter.query("rollback");
        }
      } finally {
        await holder.query("rollback");
        await waiter.query("rollback");
        holder.release();
        waiter.release();
      }
      expect((await snapshot(survey)).events).toHaveLength(
        order === "grant-first" || role === "viewer" ? 1 : 0,
      );
      expect(
        (
          await admin.query(
            `select 1 from public.session_lifecycle_events where survey_id=$1 and action='ended'`,
            [survey],
          )
        ).rowCount,
      ).toBe(1);
      if (role === "viewer") {
        await expect(
          queryAs(target, `select public.get_session_viewer_safe($1)`, [survey]),
        ).resolves.toBeDefined();
      } else
        await expect(grant(survey, role)).rejects.toMatchObject({
          message: "active_v2_session_required",
        });
    });
  }

  it.each(["grant-first", "archive-first"] as const)(
    "viewer grant vs archive: %s",
    async (order) => {
      const survey = await createSession();
      const archiveSql = `update public.surveys set archived_at=clock_timestamp() where id=$1`;
      const holder = await admin.connect(),
        waiter = await admin.connect();
      try {
        await beginAs(holder, creator);
        await holder.query(
          order === "grant-first" ? grantSql : archiveSql,
          order === "grant-first" ? [survey, targetId, "viewer", null, null, "race"] : [survey],
        );
        await beginAs(waiter, creator);
        const waiterPid = await pid(waiter);
        const pending = waiter
          .query(
            order === "grant-first" ? archiveSql : grantSql,
            order === "grant-first" ? [survey] : [survey, targetId, "viewer", null, null, "race"],
          )
          .then(
            () => null,
            (error: Error) => error.message,
          );
        await waitForLock(waiterPid, await pid(holder));
        await holder.query("commit");
        expect(await pending).toBe(order === "grant-first" ? null : "active_v2_session_required");
        await waiter.query(order === "grant-first" ? "commit" : "rollback");
      } finally {
        await holder.query("rollback");
        await waiter.query("rollback");
        holder.release();
        waiter.release();
      }
      expect((await snapshot(survey)).events).toHaveLength(order === "grant-first" ? 1 : 0);
      if (order === "grant-first")
        await expect(
          queryAs(target, `select public.get_session_viewer_safe($1)`, [survey]),
        ).resolves.toBeDefined();
    },
  );
});
describe("S2.5b-H1 atomic history, receipts and catalog", () => {
  it("keeps F's receipt bounded, exact-scope and read-only after each mutation", async () => {
    const survey = await createSession();
    const other = await createSession();
    const receiptSql = `select public.get_official_session_membership_reconciliation_receipt_safe($1,$2,$3) payload`;
    await grant(survey);
    const receipt = (
      await queryAs<{
        payload: {
          evaluated_at: string;
          projection: { generation: number };
          latest_event: Record<string, unknown>;
        };
      }>(manager, receiptSql, [survey, targetId, " membership change "])
    ).rows[0].payload;
    expect(Object.keys(receipt).sort()).toEqual(["evaluated_at", "latest_event", "projection"]);
    expect(receipt.projection.generation).toBe(1);
    expect(receipt.latest_event).toMatchObject({
      generation: 1,
      action: "granted",
      actor_is_current: true,
      reason_matches: true,
      status_after: "active",
    });
    expect(Object.keys(receipt.latest_event).sort()).toEqual([
      "action",
      "actor_is_current",
      "generation",
      "occurred_at",
      "reason_matches",
      "role_after",
      "status_after",
      "valid_from",
      "valid_until",
    ]);
    expect(
      (
        await queryAs<{ payload: { projection: null; latest_event: null } }>(manager, receiptSql, [
          other,
          targetId,
          "membership change",
        ])
      ).rows[0].payload,
    ).toMatchObject({ projection: null, latest_event: null });
    const before = await snapshot(survey);
    await queryAs(manager, receiptSql, [survey, targetId, "wrong reason"]);
    expect(await snapshot(survey)).toEqual(before);
    await revoke(survey);
    expect(
      (
        await queryAs<{ payload: { latest_event: unknown } }>(manager, receiptSql, [
          survey,
          targetId,
          "membership revoke",
        ])
      ).rows[0].payload.latest_event,
    ).toMatchObject({
      generation: 2,
      action: "revoked",
      status_after: "revoked",
      reason_matches: true,
    });
    await expect(
      queryAs(administrator, receiptSql, [survey, targetId, "membership revoke"]),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.each(["grant", "revoke"] as const)(
    "rolls back %s projection when its event insert fails",
    async (kind) => {
      const survey = await createSession();
      if (kind === "revoke") await grant(survey);
      const before = await snapshot(survey);
      await admin.query(`create function private.h1_fail_membership_event()
      returns trigger language plpgsql set search_path='' as $fn$
      begin
        if new.survey_id='${survey}'::uuid then raise exception 'h1_event_failure'; end if;
        return new;
      end $fn$;
      create trigger h1_fail_membership_event before insert on public.session_membership_events
        for each row execute function private.h1_fail_membership_event();`);
      try {
        await expect(kind === "grant" ? grant(survey) : revoke(survey)).rejects.toMatchObject({
          message: "h1_event_failure",
        });
      } finally {
        await admin.query(
          `drop trigger h1_fail_membership_event on public.session_membership_events`,
        );
        await admin.query(`drop function private.h1_fail_membership_event()`);
      }
      expect(await snapshot(survey)).toEqual(before);
    },
  );

  it("retains owners, empty search_path, authenticated-only RPCs and private-helper denial", async () => {
    const result = await admin.query<{
      proname: string;
      owner: string;
      prosecdef: boolean;
      provolatile: string;
      proconfig: string[];
      authenticated: boolean;
      anon: boolean;
      public_execute: boolean;
      args: string[];
    }>(`select p.proname,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.provolatile,p.proconfig,
      p.proargnames args,has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
      has_function_privilege('anon',p.oid,'EXECUTE') anon,
      exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where a.grantee=0 and a.privilege_type='EXECUTE') public_execute
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('grant_session_membership','revoke_session_membership')`);
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      expect(row).toMatchObject({
        owner: "postgres",
        prosecdef: true,
        provolatile: "v",
        proconfig: ['search_path=""'],
        authenticated: true,
        anon: false,
        public_execute: false,
      });
      expect(row.args).toEqual(
        row.proname === "grant_session_membership"
          ? [
              "p_survey_id",
              "p_participant_id",
              "p_role",
              "p_valid_from",
              "p_valid_until",
              "p_reason",
            ]
          : ["p_survey_id", "p_participant_id", "p_reason"],
      );
    }
    const helpers = await admin.query<{
      authenticated: boolean;
      anon: boolean;
      public_execute: boolean;
    }>(
      `select has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
        has_function_privilege('anon',p.oid,'EXECUTE') anon,
        exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE') public_execute
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='private' and p.proname in
          ('lock_survey_scope','current_identity','is_effective_program_leader_at','participant_is_program_leader_eligible')`,
    );
    expect(helpers.rows).toHaveLength(4);
    expect(
      helpers.rows.every((row) => !row.authenticated && !row.anon && !row.public_execute),
    ).toBe(true);
  });

  it("keeps membership DML closed and events append-only even for the owner", async () => {
    const survey = await createSession();
    await grant(survey);
    await expect(
      queryAs(manager, `update public.session_memberships set generation=99 where survey_id=$1`, [
        survey,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      queryAs(manager, `delete from public.session_membership_events where survey_id=$1`, [survey]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      admin.query(
        `update public.session_membership_events set reason='rewrite' where survey_id=$1`,
        [survey],
      ),
    ).rejects.toBeDefined();
    await expect(
      admin.query(`delete from public.session_membership_events where survey_id=$1`, [survey]),
    ).rejects.toBeDefined();
    expect((await snapshot(survey)).events).toHaveLength(1);
  });
});

describe("S2.5b-H1 target and interval waits", () => {
  it("rejects a null-start interval whose end elapsed while waiting", async () => {
    const survey = await createSession();
    const blocker = await admin.connect();
    const worker = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(`select 1 from public.surveys where id=$1 for update`, [survey]);
      const deadline = (
        await blocker.query<{ at: string }>(
          `select (clock_timestamp()+interval '2 seconds')::text at`,
        )
      ).rows[0].at;
      await beginAs(worker, manager);
      const workerPid = await pid(worker);
      const pending = worker
        .query(grantSql, [survey, targetId, "viewer", null, deadline, "waited interval"])
        .then(
          () => null,
          (error: Error) => error.message,
        );
      await waitForLock(workerPid, await pid(blocker));
      await expect
        .poll(
          async () =>
            (
              await admin.query<{ expired: boolean }>(
                `select clock_timestamp()>=$1::timestamptz expired`,
                [deadline],
              )
            ).rows[0].expired,
          { timeout: 8_000 },
        )
        .toBe(true);
      await blocker.query("commit");
      expect(await pending).toBe("membership_interval_invalid");
    } finally {
      await blocker.query("rollback");
      await worker.query("rollback");
      blocker.release();
      worker.release();
    }
    expect(await snapshot(survey)).toEqual({ projection: null, events: [] });
  });

  it("rejects target eligibility revoked during the target identity lock wait", async () => {
    const account = await newUser("target-binding-wait");
    const accountId = await participantId(account);
    const survey = await createSession();
    const blocker = await admin.connect();
    const worker = await admin.connect();
    try {
      await blocker.query("begin");
      await blocker.query(
        `update public.participant_auth_bindings set revoked_at=clock_timestamp(),
        revoke_reason='race' where participant_id=$1 and revoked_at is null`,
        [accountId],
      );
      await beginAs(worker, manager);
      const workerPid = await pid(worker);
      const pending = pendingMutation(worker, "grant", survey, accountId);
      await waitForLock(workerPid, await pid(blocker));
      await blocker.query("commit");
      expect((await pending).error).toMatchObject({ message: "active_participant_required" });
    } finally {
      await blocker.query("rollback");
      await worker.query("rollback");
      blocker.release();
      worker.release();
    }
    expect(await snapshot(survey, accountId)).toEqual({ projection: null, events: [] });
  });

  it.each(["scheduled", "expired"] as const)(
    "revokes stored-active %s membership, without requiring effective participation",
    async (status) => {
      const survey = await createSession();
      const from = status === "scheduled" ? "2099-01-01T00:00:00Z" : "2000-01-01T00:00:00Z";
      const until = status === "scheduled" ? null : "2000-01-02T00:00:00Z";
      expect(await grant(survey, "viewer", manager, targetId, from, until)).toBe(1);
      expect(await revoke(survey)).toBe(2);
      expect((await snapshot(survey)).projection).toMatchObject({
        status: "revoked",
        generation: 2,
      });
    },
  );
});
