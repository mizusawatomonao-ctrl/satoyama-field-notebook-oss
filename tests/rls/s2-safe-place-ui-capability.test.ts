import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

const users: TestUser[] = [];
let owner: TestUser;
let leader: TestUser;
let contributor: TestUser;
let viewer: TestUser;
let siteOnly: TestUser;
let stewardOnly: TestUser;
let administrator: TestUser;
let revoked: TestUser;
let expired: TestUser;
let outsider: TestUser;
let sourceSite: string;
let destinationSite: string;
let survey: string;
let legacy: string;
let observation: string;
const participants = new Map<string, string>();

async function capability(user: TestUser, id: string) {
  return (
    await queryAs<{ allowed: boolean }>(
      user,
      `select public.can_manage_survey_place_correction($1) allowed`,
      [id],
    )
  ).rows[0].allowed;
}

beforeAll(async () => {
  [
    owner,
    leader,
    contributor,
    viewer,
    siteOnly,
    stewardOnly,
    administrator,
    revoked,
    expired,
    outsider,
  ] = await Promise.all(
    [
      "owner",
      "leader",
      "contributor",
      "viewer",
      "site",
      "steward",
      "admin",
      "revoked",
      "expired",
      "outsider",
    ].map((name) => createTestUser(`s24-${name}`)),
  );
  users.push(
    owner,
    leader,
    contributor,
    viewer,
    siteOnly,
    stewardOnly,
    administrator,
    revoked,
    expired,
    outsider,
  );
  for (const user of users) {
    participants.set(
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
    [participants.get(administrator.id)],
  );
  const program = (
    await queryAs<{ id: string }>(
      administrator,
      `select public.create_program('S2.4','fixture') id`,
    )
  ).rows[0].id;
  for (const user of [owner, leader, revoked]) {
    await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
      program,
      participants.get(user.id),
    ]);
  }
  await queryAs(administrator, `select public.revoke_program_leader($1,$2,'fixture')`, [
    program,
    participants.get(revoked.id),
  ]);
  await admin.query(
    `insert into public.program_roles
       (program_id,participant_id,valid_from,valid_until,grant_reason,granted_by_participant_id)
     values($1,$2,now()-interval '2 days',now()-interval '1 day','expired fixture',$3)`,
    [program, participants.get(expired.id), participants.get(administrator.id)],
  );
  sourceSite = (
    await queryAs<{ id: string }>(owner, `select public.create_site_v2('S2.4 source') id`)
  ).rows[0].id;
  destinationSite = (
    await queryAs<{ id: string }>(owner, `select public.create_site_v2('S2.4 destination') id`)
  ).rows[0].id;
  for (const user of [leader, siteOnly, revoked]) {
    await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
      destinationSite,
      participants.get(user.id),
    ]);
  }
  await queryAs(owner, `select public.grant_site_role($1,$2,'steward',null,'fixture')`, [
    destinationSite,
    participants.get(stewardOnly.id),
  ]);
  survey = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid()) id`,
      [program, sourceSite],
    )
  ).rows[0].id;
  for (const [user, role] of [
    [contributor, "contributor"],
    [viewer, "viewer"],
  ] as const) {
    await queryAs(owner, `select public.grant_session_membership($1,$2,$3,null,null,'fixture')`, [
      survey,
      participants.get(user.id),
      role,
    ]);
  }
  observation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.observations(survey_id) values($1) returning id`,
      [survey],
    )
  ).rows[0].id;
  legacy = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.surveys(site_id) values($1) returning id`,
      [sourceSite],
    )
  ).rows[0].id;
}, 120_000);

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.4 correction management capability", () => {
  it("preserves eligible v1 owner-only semantics through a v2 Site", async () => {
    expect(await capability(owner, legacy)).toBe(true);
    for (const user of [leader, contributor, siteOnly, stewardOnly, administrator, outsider]) {
      expect(await capability(user, legacy)).toBe(false);
    }
  });

  it("accepts current Program leaders with or without Session membership", async () => {
    expect(await capability(owner, survey)).toBe(true);
    expect(await capability(leader, survey)).toBe(true);
    expect(
      (await queryAs(leader, `select id from public.surveys where id=$1`, [survey])).rowCount,
    ).toBe(0);
    for (const user of [
      contributor,
      viewer,
      siteOnly,
      stewardOnly,
      administrator,
      revoked,
      expired,
      outsider,
    ]) {
      expect(await capability(user, survey)).toBe(false);
    }
    expect(await capability(leader, randomUUID())).toBe(false);
    expect(await capability(outsider, randomUUID())).toBe(false);
  });

  it("does not turn management into scientific, history or source Site read", async () => {
    expect(await capability(leader, survey)).toBe(true);
    await queryAs(leader, `select public.correct_survey_place($1,$2,null,'S2.4 capability')`, [
      survey,
      destinationSite,
    ]);
    expect(
      (await admin.query(`select id from public.place_change_events where survey_id=$1`, [survey]))
        .rowCount,
    ).toBe(1);
    for (const table of ["surveys", "observations", "place_change_events"] as const) {
      const column =
        table === "observations"
          ? "survey_id"
          : table === "place_change_events"
            ? "survey_id"
            : "id";
      expect(
        (await queryAs(leader, `select id from public.${table} where ${column}=$1`, [survey]))
          .rowCount,
      ).toBe(0);
    }
    expect(
      (await queryAs(leader, `select id from public.observations where id=$1`, [observation]))
        .rowCount,
    ).toBe(0);
    expect(
      await expectRejected(leader, `select public.get_session_place_summary($1)`, [survey]),
    ).toBe("42501");
    expect(
      await expectRejected(leader, `select public.get_session_entry_place_catalog($1)`, [survey]),
    ).toBe("42501");
    expect(
      await expectRejected(leader, `select public.get_site_safe_catalog($1)`, [sourceSite]),
    ).toBe("42501");
    expect(
      (
        await queryAs<{ catalog: unknown }>(
          leader,
          `select public.get_site_safe_catalog($1) catalog`,
          [destinationSite],
        )
      ).rowCount,
    ).toBe(1);
  });

  it("exposes only an authenticated boolean with definer and empty search path", async () => {
    const result = await admin.query<{
      owner: string;
      correction_owner: string;
      security_definer: boolean;
      settings: string[];
      anon_execute: boolean;
      authenticated_execute: boolean;
      public_execute: boolean;
    }>(
      `select pg_catalog.pg_get_userbyid(p.proowner) owner,
              pg_catalog.pg_get_userbyid(c.proowner) correction_owner,
              p.prosecdef security_definer, p.proconfig settings,
              has_function_privilege('anon',p.oid,'EXECUTE') anon_execute,
              has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated_execute,
              exists (select 1 from pg_catalog.aclexplode(p.proacl) a
                       where a.grantee=0 and a.privilege_type='EXECUTE') public_execute
         from pg_catalog.pg_proc p
         join pg_catalog.pg_namespace n on n.oid=p.pronamespace
         cross join pg_catalog.pg_proc c
        where n.nspname='public' and p.proname='can_manage_survey_place_correction'
          and c.oid='public.correct_survey_place(uuid,uuid,uuid,text)'::pg_catalog.regprocedure`,
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      security_definer: true,
      anon_execute: false,
      authenticated_execute: true,
      public_execute: false,
    });
    expect(result.rows[0].owner).toBe(result.rows[0].correction_owner);
    expect(result.rows[0].settings).toContain('search_path=""');
    expect(
      await expectRejected(null, `select public.can_manage_survey_place_correction($1)`, [survey]),
    ).toBe("42501");
  });
});
