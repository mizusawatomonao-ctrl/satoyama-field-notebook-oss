import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  endOfficialSession,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

const users: TestUser[] = [];
let administrator: TestUser;
let owner: TestUser;
let leader: TestUser;
let stewardLeader: TestUser;
let leaderWithoutSite: TestUser;
let member: TestUser;
let outsider: TestUser;
let program: string;
let source: string;
let destination: string;
let stewardDestination: string;
let noRoleDestination: string;
let v1Destination: string;
let archivedDestination: string;
let sourceLocation: string;
let destinationLocation: string;
let archivedLocation: string;
const participant = new Map<string, string>();

const correct = `select public.correct_survey_place($1,$2,$3,$4)`;
const createOfficial = `select public.create_official_survey($1,$2,$3,null,null,null,null,null,gen_random_uuid()) id`;

async function site(name: string) {
  return (await queryAs<{ id: string }>(owner, `select public.create_site_v2($1) id`, [name]))
    .rows[0].id;
}

async function location(siteId: string, name: string) {
  return (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,null,'area',null,$2) id`,
      [siteId, name],
    )
  ).rows[0].id;
}

async function grant(user: TestUser, siteId: string, role: "viewer" | "steward") {
  await queryAs(owner, `select public.grant_site_role($1,$2,$3,null,'S2.3 fixture')`, [
    siteId,
    participant.get(user.id),
    role,
  ]);
}

async function survey(locationId: string | null = null) {
  return (await queryAs<{ id: string }>(owner, createOfficial, [program, source, locationId]))
    .rows[0].id;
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
  [administrator, owner, leader, stewardLeader, leaderWithoutSite, member, outsider] =
    await Promise.all(
      ["admin", "owner", "leader", "steward", "leader-no-site", "member", "outsider"].map((name) =>
        createTestUser(`s23-${name}`),
      ),
    );
  users.push(administrator, owner, leader, stewardLeader, leaderWithoutSite, member, outsider);
  for (const user of users) {
    participant.set(
      user.id,
      (
        await admin.query<{ id: string }>(
          `select id from public.participants where legacy_profile_id=$1`,
          [user.id],
        )
      ).rows[0].id,
    );
  }
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [participant.get(administrator.id)],
  );
  program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.3','fixture') id`,
    )
  ).rows[0].id;
  for (const user of [owner, leader, stewardLeader, leaderWithoutSite]) {
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
      program,
      participant.get(user.id),
    ]);
  }
  source = await site("S2.3 source safe name");
  destination = await site("S2.3 destination safe name");
  stewardDestination = await site("S2.3 steward destination");
  noRoleDestination = await site("S2.3 no role destination");
  archivedDestination = await site("S2.3 archive destination");
  v1Destination = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.sites(name) values('Legacy') returning id`,
    )
  ).rows[0].id;
  sourceLocation = await location(source, "Source safe Location");
  destinationLocation = await location(destination, "Destination safe Location");
  archivedLocation = await location(destination, "Archived Location");
  await admin.query(`update public.locations set archived_at=now() where id=$1`, [
    archivedLocation,
  ]);
  await grant(leader, destination, "viewer");
  await grant(stewardLeader, stewardDestination, "steward");
  await grant(leaderWithoutSite, archivedDestination, "viewer");
  await queryAs(owner, `select public.archive_site_v2($1,'fixture')`, [archivedDestination]);
}, 120_000);

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.3 v2 cross-Site place correction", () => {
  it("keeps same-Site corrections and allows viewer/steward destination roles", async () => {
    const same = await survey(sourceLocation);
    expect(await expectRejected(leader, correct, [same, source, null, "   "])).toBe("23514");
    await queryAs(leader, correct, [same, source, null, "same Site"]);
    const byViewer = await survey();
    await queryAs(leader, correct, [byViewer, destination, destinationLocation, "correct Field"]);
    const bySteward = await survey();
    await queryAs(stewardLeader, correct, [bySteward, stewardDestination, null, "correct Field"]);
    expect(
      (await admin.query(`select site_id,location_id from public.surveys where id=$1`, [byViewer]))
        .rows,
    ).toEqual([{ site_id: destination, location_id: destinationLocation }]);
    expect(
      (await admin.query(`select site_id from public.surveys where id=$1`, [bySteward])).rows,
    ).toEqual([{ site_id: stewardDestination }]);
  });

  it("lets a manager without membership correct while scientific read and history stay private", async () => {
    const id = await survey(sourceLocation);
    await queryAs(owner, `insert into public.observations(survey_id) values($1)`, [id]);
    await queryAs(
      owner,
      `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
      [id, participant.get(member.id)],
    );
    expect(
      (await queryAs(leader, `select id from public.surveys where id=$1`, [id])).rowCount,
    ).toBe(0);
    await queryAs(leader, correct, [id, destination, destinationLocation, "verified correction"]);
    expect(
      (await queryAs(leader, `select id from public.surveys where id=$1`, [id])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(leader, `select id from public.observations where survey_id=$1`, [id]))
        .rowCount,
    ).toBe(0);
    expect(await expectRejected(leader, `select public.get_session_place_summary($1)`, [id])).toBe(
      "42501",
    );
    expect(
      (await queryAs(leader, `select id from public.place_change_events where survey_id=$1`, [id]))
        .rowCount,
    ).toBe(0);
    const events = (
      await admin.query<{
        old_site_id: string;
        new_site_id: string;
        old_location_id: string;
        new_location_id: string;
        changed_by: string;
        changed_at: Date;
        reason: string;
      }>(
        `select old_site_id,new_site_id,old_location_id,new_location_id,changed_by,changed_at,reason
           from public.place_change_events where survey_id=$1`,
        [id],
      )
    ).rows;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      old_site_id: source,
      new_site_id: destination,
      old_location_id: sourceLocation,
      new_location_id: destinationLocation,
      changed_by: leader.id,
      reason: "verified correction",
    });
    expect(events[0].changed_at).toBeInstanceOf(Date);
    await admin.query(
      `insert into private.site_sensitive_details(site_id,protected_label)
       values($1,'S2_3_SECRET_SITE')`,
      [source],
    );
    await admin.query(
      `insert into private.location_sensitive_details(location_id,protected_label)
       values($1,'S2_3_SECRET_LOCATION')`,
      [sourceLocation],
    );
    const place = (
      await queryAs<{
        place: { fields: { id: string; name: string }[]; locations: { id: string }[] };
      }>(owner, `select public.get_session_place_summary($1) place`, [id])
    ).rows[0].place;
    expect(place.fields.map((field) => field.id).sort()).toEqual([source, destination].sort());
    expect(place.locations.map((item) => item.id).sort()).toEqual(
      [sourceLocation, destinationLocation].sort(),
    );
    expect(JSON.stringify(place)).not.toMatch(/protected|coordinates|geometry|secret/i);
    expect(await expectRejected(member, `select public.get_session_place_summary($1)`, [id])).toBe(
      "42501",
    );
    expect(
      (await queryAs(member, `select public.get_session_viewer_safe($1)`, [id])).rowCount,
    ).toBe(1);
    expect(
      await expectRejected(
        leader,
        `update public.place_change_events set reason='forged' where survey_id=$1`,
        [id],
      ),
    ).toBe("42501");
  });

  it("denies missing management or destination role, and revoked/expired roles", async () => {
    const id = await survey();
    await queryAs(
      owner,
      `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
      [id, participant.get(member.id)],
    );
    expect(await expectRejected(member, correct, [id, destination, null, "member only"])).toBe(
      "P0002",
    );
    expect(
      await expectRejected(leaderWithoutSite, correct, [id, noRoleDestination, null, "no role"]),
    ).toBe("42501");
    const revoked = await site("Revoked destination");
    await grant(leader, revoked, "viewer");
    await queryAs(owner, `select public.revoke_site_role($1,$2,'revoke')`, [
      revoked,
      participant.get(leader.id),
    ]);
    expect(await expectRejected(leader, correct, [id, revoked, null, "revoked"])).toBe("42501");
    const expired = await site("Expired destination");
    await grant(leader, expired, "viewer");
    await admin.query(
      `update public.site_roles
      set valid_from=now()-interval '2 seconds', valid_until=now()-interval '1 second'
      where site_id=$1 and participant_id=$2`,
      [expired, participant.get(leader.id)],
    );
    expect(await expectRejected(leader, correct, [id, expired, null, "expired"])).toBe("42501");
  });

  it("rejects v1 and archived destinations and foreign, archived, nonexistent Locations uniformly", async () => {
    const id = await survey();
    expect(await expectRejected(leader, correct, [id, v1Destination, null, "v1"])).toBe("42501");
    expect(
      await expectRejected(leaderWithoutSite, correct, [id, archivedDestination, null, "archive"]),
    ).toBe("23514");
    for (const bad of [sourceLocation, archivedLocation, randomUUID()]) {
      expect(await expectRejected(leader, correct, [id, destination, bad, "invalid"])).toBe(
        "23503",
      );
    }
    expect(
      (await admin.query(`select site_id from public.surveys where id=$1`, [id])).rows,
    ).toEqual([{ site_id: source }]);
  });

  it("rechecks a same-Site Location after its archive transaction wins", async () => {
    const id = await survey();
    const soonArchived = await location(source, "Archive race Location");
    const archiver = await admin.connect();
    const corrector = await admin.connect();
    try {
      await archiver.query("begin");
      await archiver.query(`update public.locations set archived_at=now() where id=$1`, [
        soonArchived,
      ]);
      await beginAs(corrector, leader);
      const pid = (await corrector.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
        .pid;
      const pending = corrector.query(correct, [id, source, soonArchived, "archive race"]).then(
        () => "allowed",
        (e: { code: string }) => e.code,
      );
      await waitForLock(pid);
      await archiver.query("commit");
      expect(await pending).toBe("23503");
      await corrector.query("rollback");
    } finally {
      await archiver.query("rollback").catch(() => undefined);
      await corrector.query("rollback").catch(() => undefined);
      archiver.release();
      corrector.release();
    }
  });

  it("counts inconsistent descendants and leaves Survey/history untouched", async () => {
    const id = await survey();
    await queryAs(owner, `insert into public.observations(survey_id,location_id) values($1,$2)`, [
      id,
      sourceLocation,
    ]);
    const error = await queryAs(leader, correct, [id, destination, null, "cannot move"]).then(
      () => "allowed",
      (e: { code: string; message: string }) => `${e.code}:${e.message}`,
    );
    expect(error).toMatch(/^23514:observations_outside_new_site:1/);
    expect(
      (await admin.query(`select site_id from public.surveys where id=$1`, [id])).rows,
    ).toEqual([{ site_id: source }]);
    expect(
      (await admin.query(`select id from public.place_change_events where survey_id=$1`, [id]))
        .rowCount,
    ).toBe(0);
  });

  it("keeps Observation correction with the open Session contributor who created it", async () => {
    const id = await survey();
    await queryAs(
      owner,
      `select public.grant_session_membership($1,$2,'contributor',null,null,'fixture')`,
      [id, participant.get(member.id)],
    );
    const observation = (
      await queryAs<{ id: string }>(
        member,
        `insert into public.observations(survey_id) values($1) returning id`,
        [id],
      )
    ).rows[0].id;
    expect(
      await expectRejected(owner, `select public.correct_observation_place($1,$2,'not creator')`, [
        observation,
        sourceLocation,
      ]),
    ).toBe("42501");
    await queryAs(member, `select public.correct_observation_place($1,$2,'creator')`, [
      observation,
      sourceLocation,
    ]);
    expect(
      await expectRejected(member, `select public.correct_observation_place($1,$2,'foreign')`, [
        observation,
        destinationLocation,
      ]),
    ).toBe("23503");
    await endOfficialSession(owner, id);
    expect(
      await expectRejected(
        member,
        `select public.correct_observation_place($1,null,'after close')`,
        [observation],
      ),
    ).toBe("42501");
  });

  it("rejects direct UPDATE even when an authenticated caller spoofs both markers", async () => {
    const id = await survey();
    const direct = await admin.connect();
    try {
      await beginAs(direct, owner);
      await direct.query(`select set_config('satoyama.change_reason','forged',true)`);
      await direct.query(`select set_config('satoyama.survey_place_correction','on',true)`);
      const code = await direct
        .query(`update public.surveys set site_id=$2,location_id=null where id=$1`, [
          id,
          destination,
        ])
        .then(
          () => "allowed",
          (e: { code: string }) => e.code,
        );
      expect(code).toBe("42501");
    } finally {
      await direct.query("rollback").catch(() => undefined);
      direct.release();
    }
  });

  it("retains v1 owner corrections on v2 Sites without role or Program inheritance", async () => {
    const legacy = (
      await queryAs<{ id: string }>(
        owner,
        `insert into public.surveys(site_id) values($1) returning id`,
        [source],
      )
    ).rows[0].id;
    await queryAs(owner, correct, [legacy, source, sourceLocation, "legacy owner"]);
    expect(await expectRejected(leader, correct, [legacy, destination, null, "leader"])).toBe(
      "P0002",
    );
    expect(
      (await queryAs(leader, `select id from public.surveys where id=$1`, [legacy])).rowCount,
    ).toBe(0);
  });

  it.each(["site role", "program leader", "Site archive"])(
    "rechecks after a concurrent %s wins",
    async (kind) => {
      const target = await site(`Race ${kind}`);
      await grant(leader, target, "viewer");
      const id = await survey();
      const revoker = await admin.connect();
      const corrector = await admin.connect();
      try {
        await beginAs(revoker, kind === "program leader" ? administrator : owner);
        if (kind === "site role") {
          await revoker.query(`select public.revoke_site_role($1,$2,'race')`, [
            target,
            participant.get(leader.id),
          ]);
        } else if (kind === "program leader") {
          await revoker.query(`select public.revoke_program_leader($1,$2,'race')`, [
            program,
            participant.get(leader.id),
          ]);
        } else {
          await revoker.query(`select public.archive_site_v2($1,'race')`, [target]);
        }
        await beginAs(corrector, leader);
        const pid = (await corrector.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
          .pid;
        const pending = corrector.query(correct, [id, target, null, "race"]).then(
          () => "allowed",
          (e: { code: string }) => e.code,
        );
        await waitForLock(pid);
        await revoker.query("commit");
        expect(await pending).toBe(
          kind === "Site archive" ? "23514" : kind === "program leader" ? "P0002" : "42501",
        );
        await corrector.query("rollback");
      } finally {
        await revoker.query("rollback").catch(() => undefined);
        await corrector.query("rollback").catch(() => undefined);
        revoker.release();
        corrector.release();
      }
      if (kind === "program leader") {
        await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'restore')`, [
          program,
          participant.get(leader.id),
        ]);
      }
      expect(
        (await admin.query(`select site_id from public.surveys where id=$1`, [id])).rows,
      ).toEqual([{ site_id: source }]);
      expect(
        (await admin.query(`select id from public.place_change_events where survey_id=$1`, [id]))
          .rowCount,
      ).toBe(0);
    },
  );

  it("a committed correction wins before role revoke", async () => {
    const target = await site("Correction first");
    await grant(leader, target, "viewer");
    const id = await survey();
    const corrector = await admin.connect();
    const revoker = await admin.connect();
    try {
      await beginAs(corrector, leader);
      await corrector.query(correct, [id, target, null, "first"]);
      await beginAs(revoker, owner);
      const pid = (await revoker.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0].pid;
      const pending = revoker
        .query(`select public.revoke_site_role($1,$2,'after')`, [
          target,
          participant.get(leader.id),
        ])
        .then(
          () => "allowed",
          (e: { code: string }) => e.code,
        );
      await waitForLock(pid);
      await corrector.query("commit");
      expect(await pending).toBe("allowed");
      await revoker.query("commit");
      expect(
        (await admin.query(`select site_id from public.surveys where id=$1`, [id])).rows,
      ).toEqual([{ site_id: target }]);
    } finally {
      await corrector.query("rollback").catch(() => undefined);
      await revoker.query("rollback").catch(() => undefined);
      corrector.release();
      revoker.release();
    }
  });

  it.each(["program leader", "Site archive"])(
    "a committed correction stays consistent before %s",
    async (kind) => {
      const target = await site(`Correction first ${kind}`);
      await grant(leader, target, "viewer");
      const id = await survey();
      const corrector = await admin.connect();
      const changer = await admin.connect();
      try {
        await beginAs(corrector, leader);
        await corrector.query(correct, [id, target, null, "first"]);
        await beginAs(changer, kind === "program leader" ? administrator : owner);
        const pid = (await changer.query<{ pid: number }>(`select pg_backend_pid() pid`)).rows[0]
          .pid;
        const pending =
          kind === "program leader"
            ? changer.query(`select public.revoke_program_leader($1,$2,'after')`, [
                program,
                participant.get(leader.id),
              ])
            : changer.query(`select public.archive_site_v2($1,'after')`, [target]);
        const result = pending.then(
          () => "allowed",
          (e: { code: string }) => e.code,
        );
        await waitForLock(pid);
        await corrector.query("commit");
        expect(await result).toBe(kind === "program leader" ? "allowed" : "23514");
        await changer.query(kind === "program leader" ? "commit" : "rollback");
        expect(
          (await admin.query(`select site_id from public.surveys where id=$1`, [id])).rows,
        ).toEqual([{ site_id: target }]);
      } finally {
        await corrector.query("rollback").catch(() => undefined);
        await changer.query("rollback").catch(() => undefined);
        corrector.release();
        changer.release();
      }
      if (kind === "program leader") {
        await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'restore')`, [
          program,
          participant.get(leader.id),
        ]);
      }
    },
  );

  it("keeps catalog security and the invoker guard in trigger order", async () => {
    const functions = await admin.query<{
      name: string;
      owner: string;
      definer: boolean;
      path: string[] | null;
      anon: boolean;
      authenticated: boolean;
    }>(`select n.nspname||'.'||p.proname name, pg_get_userbyid(p.proowner) owner,
              p.prosecdef definer,p.proconfig path,
              has_function_privilege('anon',p.oid,'execute') anon,
              has_function_privilege('authenticated',p.oid,'execute') authenticated
         from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where (n.nspname='public' and p.proname in ('correct_survey_place','correct_observation_place'))
           or (n.nspname='private' and p.proname='guard_v2_survey_site_change')
        order by name`);
    expect(functions.rows).toEqual([
      {
        name: "private.guard_v2_survey_site_change",
        owner: "postgres",
        definer: false,
        path: ['search_path=""'],
        anon: false,
        authenticated: false,
      },
      {
        name: "public.correct_observation_place",
        owner: "postgres",
        definer: true,
        path: ['search_path=""'],
        anon: false,
        authenticated: true,
      },
      {
        name: "public.correct_survey_place",
        owner: "postgres",
        definer: true,
        path: ['search_path=""'],
        anon: false,
        authenticated: true,
      },
    ]);
    const triggers = await admin.query<{ tgname: string; tgenabled: string; def: string }>(
      `select t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) def from pg_trigger t
        where t.tgrelid='public.surveys'::regclass
          and t.tgname in ('surveys_00_guard_authorization','surveys_00z_guard_v2_site_change',
                           'surveys_01_guard_site_lifecycle','surveys_enforce_consistency','surveys_log_place_change')
        order by t.tgname`,
    );
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      "surveys_00_guard_authorization",
      "surveys_00z_guard_v2_site_change",
      "surveys_01_guard_site_lifecycle",
      "surveys_enforce_consistency",
      "surveys_log_place_change",
    ]);
    expect(
      triggers.rows.every(
        (row) =>
          (row.tgenabled === "O" && row.def.includes("BEFORE")) ||
          (row.tgname === "surveys_log_place_change" && row.tgenabled === "O"),
      ),
    ).toBe(true);
  });
});
