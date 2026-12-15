import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  observationViewerSchema,
  sessionViewerSchema,
} from "../../src/lib/field/session-viewer-contract";
import {
  admin,
  closeDb,
  createTestUser,
  deleteTestUsers,
  endOfficialSession,
  queryAs,
  type TestUser,
} from "./db";

const users: TestUser[] = [];
const participants = new Map<string, string>();
let administrator: TestUser, owner: TestUser, viewer: TestUser, contributor: TestUser;
let siteOnly: TestUser, outsider: TestUser, expired: TestUser, revoked: TestUser;
let program: string, site: string, oldLocation: string, location: string;
type Target = {
  session: string;
  observation: string;
  surveyHistory: string;
  placeHistory: string;
  timeHistory: string;
};
const targets = new Map<string, Target>();

async function seed(legacy = false): Promise<Target> {
  const session = legacy
    ? (
        await queryAs(
          owner,
          `insert into public.surveys(site_id,location_id) values($1,$2) returning id`,
          [site, oldLocation],
        )
      ).rows[0].id
    : (
        await queryAs(
          owner,
          `select public.create_official_survey($1,$2,$3,null,null,null,null,'PRIVATE_C_NOTES',gen_random_uuid()) id`,
          [program, site, oldLocation],
        )
      ).rows[0].id;
  if (!legacy) {
    for (const [user, role] of [
      [viewer, "viewer"],
      [contributor, "contributor"],
      [expired, "viewer"],
      [revoked, "viewer"],
    ] as const) {
      await queryAs(owner, `select public.grant_session_membership($1,$2,$3,null,null,'fixture')`, [
        session,
        participants.get(user.id),
        role,
      ]);
    }
    await queryAs(owner, `select public.revoke_session_membership($1,$2,'fixture')`, [
      session,
      participants.get(revoked.id),
    ]);
    await admin.query(
      `update public.session_memberships set valid_from=now()-interval '2 days',valid_until=now()-interval '1 day' where survey_id=$1 and participant_id=$2`,
      [session, participants.get(expired.id)],
    );
  }
  const author = legacy ? owner : contributor;
  const observation = (
    await queryAs(
      author,
      `insert into public.observations(survey_id,location_id,notes) values($1,$2,'PRIVATE_C_OBSERVATION') returning id`,
      [session, oldLocation],
    )
  ).rows[0].id;
  await queryAs(author, `select public.correct_observation_place($1,$2,'PRIVATE_C_REASON')`, [
    observation,
    location,
  ]);
  await queryAs(
    author,
    `select public.correct_observation_time($1,now(),'manual','PRIVATE_C_TIME_REASON')`,
    [observation],
  );
  await queryAs(owner, `select public.correct_survey_place($1,$2,$3,'PRIVATE_C_SURVEY_REASON')`, [
    session,
    site,
    location,
  ]);
  const surveyHistory = (
    await admin.query(`select id from public.place_change_events where survey_id=$1`, [session])
  ).rows[0].id;
  const placeHistory = (
    await admin.query(`select id from public.place_change_events where observation_id=$1`, [
      observation,
    ])
  ).rows[0].id;
  const timeHistory = (
    await admin.query(
      `select id from public.observation_time_change_events where observation_id=$1`,
      [observation],
    )
  ).rows[0].id;
  return { session, observation, surveyHistory, placeHistory, timeHistory };
}
async function raw(user: TestUser, target: Target, expected: number) {
  for (const [table, id] of [
    ["surveys", target.session],
    ["observations", target.observation],
    ["place_change_events", target.surveyHistory],
    ["place_change_events", target.placeHistory],
    ["observation_time_change_events", target.timeHistory],
  ] as const) {
    expect(
      (await queryAs(user, `select * from public.${table} where id=$1`, [id])).rows,
    ).toHaveLength(expected);
    expect(
      (await queryAs(user, `select * from public.${table} where id=$1`, [randomUUID()])).rows,
    ).toEqual([]);
  }
}
async function oldDenied(user: TestUser, target: Target) {
  for (const id of [target.session, randomUUID()]) {
    await expect(
      queryAs(user, `select public.get_session_place_summary($1)`, [id]),
    ).rejects.toMatchObject({ code: "42501", message: "session_place_unavailable" });
  }
  for (const ids of [
    [[site], [oldLocation, location]],
    [[randomUUID()], [randomUUID()]],
  ]) {
    expect(
      (await queryAs(user, `select public.resolve_safe_place_history_labels($1,$2) payload`, ids))
        .rows[0].payload,
    ).toEqual({ sites: [], locations: [] });
  }
}
async function safe(user: TestUser, target: Target, allowed: boolean, state = "open") {
  if (allowed) {
    const session = sessionViewerSchema.parse(
      (await queryAs(user, `select public.get_session_viewer_safe($1) payload`, [target.session]))
        .rows[0].payload,
    );
    const observation = observationViewerSchema.parse(
      (
        await queryAs(user, `select public.get_observation_viewer_safe($1) payload`, [
          target.observation,
        ])
      ).rows[0].payload,
    );
    expect(session.session.state).toBe(state);
    expect(session.session.field_end).toEqual(
      state === "open" ? null : { mode: "unknown", at: null },
    );
    expect(session.place_history).toHaveLength(2);
    expect(session.time_history).toHaveLength(1);
    expect(observation.place_history).toHaveLength(1);
    expect(observation.time_history).toHaveLength(1);
  } else {
    for (const id of [target.session, randomUUID()])
      await expect(
        queryAs(user, `select public.get_session_viewer_safe($1)`, [id]),
      ).rejects.toMatchObject({ code: "42501", message: "session_unavailable" });
    for (const id of [target.observation, randomUUID()])
      await expect(
        queryAs(user, `select public.get_observation_viewer_safe($1)`, [id]),
      ).rejects.toMatchObject({ code: "42501", message: "observation_unavailable" });
  }
}
beforeAll(async () => {
  [administrator, owner, viewer, contributor, siteOnly, outsider, expired, revoked] =
    await Promise.all(
      [
        "admin",
        "owner",
        "viewer",
        "contributor",
        "site-only",
        "outsider",
        "expired",
        "revoked",
      ].map((label) => createTestUser(`s25c-${label}`)),
    );
  users.push(administrator, owner, viewer, contributor, siteOnly, outsider, expired, revoked);
  for (const user of users)
    participants.set(
      user.id,
      (
        await admin.query(`select id from public.participants where legacy_profile_id=$1`, [
          user.id,
        ])
      ).rows[0].id,
    );
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [participants.get(administrator.id)],
  );
  program = (
    await queryAs(administrator, `select public.create_program('C boundary','fixture') id`)
  ).rows[0].id;
  await queryAs(administrator, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    program,
    participants.get(owner.id),
  ]);
  site = (await queryAs(owner, `select public.create_site_v2('C Reviewed Field') id`)).rows[0].id;
  oldLocation = (
    await queryAs(owner, `select public.create_location_v2($1,null,'area','OLD','Old C area') id`, [
      site,
    ])
  ).rows[0].id;
  location = (
    await queryAs(owner, `select public.create_location_v2($1,null,'area','NEW','New C area') id`, [
      site,
    ])
  ).rows[0].id;
  await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
    site,
    participants.get(siteOnly.id),
  ]);
  for (const state of ["open", "ended", "archived", "other", "legacy"]) {
    const target = await seed(state === "legacy");
    targets.set(state, target);
    if (state === "other")
      await queryAs(owner, `select public.revoke_session_membership($1,$2,'isolation')`, [
        target.session,
        participants.get(viewer.id),
      ]);
    if (state === "ended" || state === "archived") await endOfficialSession(owner, target.session);
    if (state === "archived")
      await queryAs(owner, `update public.surveys set archived_at=clock_timestamp() where id=$1`, [
        target.session,
      ]);
  }
});
afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.5b-C direct DB disclosure boundary", () => {
  for (const state of ["open", "ended", "archived"]) {
    it(`${state}: viewer raw/old RPC denial and unchanged safe read; contributor direct read`, async () => {
      const target = targets.get(state)!;
      await raw(viewer, target, 0);
      await oldDenied(viewer, target);
      await safe(viewer, target, true, state);
      await raw(contributor, target, 1);
      await safe(contributor, target, true, state);
      expect(
        (
          await queryAs(contributor, `select public.get_session_place_summary($1) payload`, [
            target.session,
          ])
        ).rows[0].payload.field_id,
      ).toBe(site);
      const labels = (
        await queryAs(
          contributor,
          `select public.resolve_safe_place_history_labels($1,$2) payload`,
          [[site], [oldLocation, location]],
        )
      ).rows[0].payload;
      expect(labels.sites).toEqual([{ id: site, name: "C Reviewed Field" }]);
      expect(labels.locations.map((l: { id: string }) => l.id).sort()).toEqual(
        [oldLocation, location].sort(),
      );
      if (state === "open") {
        expect(
          (
            await queryAs(contributor, `select public.get_session_entry_place_catalog($1)`, [
              target.session,
            ])
          ).rowCount,
        ).toBe(1);
        await queryAs(
          contributor,
          `update public.observations set abundance_text='few' where id=$1`,
          [target.observation],
        );
      } else {
        await expect(
          queryAs(contributor, `select public.get_session_entry_place_catalog($1)`, [
            target.session,
          ]),
        ).rejects.toMatchObject({ code: "42501" });
        // The existing invoker time RPC reads the row but UPDATE RLS filters
        // closed Sessions to zero rows. Preserve that no-op response contract.
        const before = (
          await admin.query(
            `select observed_at,observed_at_source from public.observations where id=$1`,
            [target.observation],
          )
        ).rows;
        const historyBefore = (
          await admin.query(
            `select * from public.observation_time_change_events where observation_id=$1`,
            [target.observation],
          )
        ).rows;
        await queryAs(
          contributor,
          `select public.correct_observation_time($1,now(),'manual','closed')`,
          [target.observation],
        );
        expect(
          (
            await admin.query(
              `select observed_at,observed_at_source from public.observations where id=$1`,
              [target.observation],
            )
          ).rows,
        ).toEqual(before);
        expect(
          (
            await admin.query(
              `select * from public.observation_time_change_events where observation_id=$1`,
              [target.observation],
            )
          ).rows,
        ).toEqual(historyBefore);
        await expect(
          queryAs(contributor, `insert into public.observations(survey_id) values($1)`, [
            target.session,
          ]),
        ).rejects.toMatchObject({ code: "42501" });
      }
    });
  }
  it("preserves v1 owner rows, both histories and reviewed history labels without membership", async () => {
    const target = targets.get("legacy")!;
    await raw(owner, target, 1);
    expect(
      (
        await queryAs(owner, `select public.get_session_place_summary($1) payload`, [
          target.session,
        ])
      ).rows[0].payload.field_id,
    ).toBe(site);
    expect(
      (
        await queryAs(owner, `select public.resolve_safe_place_history_labels($1,$2) payload`, [
          [site],
          [location],
        ])
      ).rows[0].payload.locations,
    ).toEqual([{ id: location, name: "New C area", code: "NEW" }]);
    expect(
      (
        await admin.query(`select * from public.session_memberships where survey_id=$1`, [
          target.session,
        ])
      ).rows,
    ).toEqual([]);
  });
  for (const label of ["site-only", "unauthorized", "expired", "revoked", "cross-Session"]) {
    it(`${label}: raw/old/safe surfaces fail closed`, async () => {
      const user = {
        "site-only": siteOnly,
        unauthorized: outsider,
        expired,
        revoked,
        "cross-Session": viewer,
      }[label]!;
      const target = targets.get(label === "cross-Session" ? "other" : "open")!;
      await raw(user, target, 0);
      await oldDenied(user, target);
      await safe(user, target, false);
      if (label === "site-only")
        expect(
          (await queryAs(user, `select public.get_site_safe_catalog($1)`, [site])).rowCount,
        ).toBe(1);
    });
  }
  it("keeps self-only membership projection/history available", async () => {
    for (const table of ["session_memberships", "session_membership_events"]) {
      const rows = (await queryAs(viewer, `select participant_id from public.${table}`)).rows;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.participant_id === participants.get(viewer.id))).toBe(true);
    }
  });
  it("fails closed at the exact exclusive membership validity boundary", async () => {
    const target = targets.get("open")!;
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query(
        `update public.session_memberships set valid_until=transaction_timestamp() where survey_id=$1 and participant_id=$2`,
        [target.session, participants.get(viewer.id)],
      );
      await client.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: viewer.id, role: "authenticated", is_anonymous: false }),
      ]);
      await client.query("set local role authenticated");
      for (const [table, id] of [
        ["surveys", target.session],
        ["observations", target.observation],
        ["place_change_events", target.placeHistory],
        ["observation_time_change_events", target.timeHistory],
      ]) {
        expect(
          (await client.query(`select * from public.${table} where id=$1`, [id])).rows,
        ).toEqual([]);
      }
      expect(
        (
          await client.query(`select public.resolve_safe_place_history_labels($1,$2) payload`, [
            [site],
            [location],
          ])
        ).rows[0].payload,
      ).toEqual({ sites: [], locations: [] });
      await expect(
        client.query(`select public.get_session_viewer_safe($1)`, [target.session]),
      ).rejects.toMatchObject({ code: "42501", message: "session_unavailable" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
  it("has hardened policy helpers, unchanged owners and safe definitions, retained grants and no FORCE RLS", async () => {
    const rows = (
      await admin.query(`select n.nspname schema,p.proname name,pg_get_userbyid(p.proowner) owner,p.prosecdef definer,p.provolatile volatility,p.proconfig settings,p.prosrc source,
      has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,has_function_privilege('anon',p.oid,'EXECUTE') anon,
      exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') public_execute
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where
      (n.nspname='private' and p.proname in ('can_read_survey_direct','can_read_place_change_event_direct','can_read_time_change_event_direct','can_read_survey','can_read_place_change_event','can_read_time_change_event','viewer_place_json','viewer_session_json','viewer_observation_json','can_read_session_viewer_safe','viewer_history_json','session_place_payload'))
      or (n.nspname='public' and p.proname in ('get_session_place_summary','resolve_safe_place_history_labels','get_session_viewer_safe','get_observation_viewer_safe','get_session_entry_place_catalog'))`)
    ).rows;
    expect(rows).toHaveLength(17);
    const ownerName = rows.find((row) => row.name === "can_read_survey")!.owner;
    const baselineFiles = [
      "0012_program_session_versioned_rls.sql",
      "0020_session_place_safe_surfaces.sql",
      "0025_session_viewer_safe_foundation.sql",
    ]
      .map((file) => readFileSync(`supabase/migrations/${file}`, "utf8"))
      .join("\n");
    for (const fn of rows) {
      expect(fn.owner).toBe(ownerName);
      expect(fn.definer).toBe(true);
      expect(fn.volatility).toBe("s");
      expect(fn.settings).toContain('search_path=""');
      expect(fn.authenticated).toBe(
        fn.schema === "public" ||
          fn.name.endsWith("_direct") ||
          ["can_read_survey", "can_read_place_change_event", "can_read_time_change_event"].includes(
            fn.name,
          ),
      );
      expect(fn.anon).toBe(false);
      expect(fn.public_execute).toBe(false);
      if (
        !fn.name.endsWith("_direct") &&
        ![
          "get_session_place_summary",
          "resolve_safe_place_history_labels",
          "viewer_session_json",
        ].includes(fn.name)
      ) {
        const body = baselineFiles.match(
          new RegExp(
            `create(?: or replace)? function ${fn.schema}\\.${fn.name}\\([\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`,
            "i",
          ),
        )?.[1];
        expect(body, fn.name).toBeDefined();
        // Git Windows checkouts may use CRLF while the isolated Linux DB uses LF.
        // Compare the full definition with line endings normalized, retaining all SQL checks.
        expect(fn.source.replace(/\r\n/g, "\n").trim(), fn.name).toBe(
          body!.replace(/\r\n/g, "\n").trim(),
        );
      }
    }
    expect(
      (
        await admin.query(
          `select has_schema_privilege('authenticated','private','USAGE') authenticated,has_schema_privilege('anon','private','USAGE') anon`,
        )
      ).rows[0],
    ).toEqual({ authenticated: false, anon: false });
    for (const table of [
      "surveys",
      "observations",
      "place_change_events",
      "observation_time_change_events",
    ]) {
      expect(
        (
          await admin.query(
            `select relrowsecurity rls,relforcerowsecurity force,pg_get_userbyid(relowner) owner,has_table_privilege('authenticated',oid,'SELECT') selectable from pg_class where oid=$1::regclass`,
            [`public.${table}`],
          )
        ).rows[0],
      ).toEqual({ rls: true, force: false, owner: ownerName, selectable: true });
      const policies = (
        await admin.query(
          `select polname,pg_get_expr(polqual,polrelid) expression from pg_policy
           where polrelid=$1::regclass and polcmd in ('r','*')
             and polroles && array[0::oid,'anon'::regrole::oid,'authenticated'::regrole::oid]`,
          [`public.${table}`],
        )
      ).rows;
      expect(policies).toHaveLength(1);
      expect(policies[0].expression).toContain("_direct(");
    }
  });
});
