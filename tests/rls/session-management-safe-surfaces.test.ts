import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  leaderProgramSchema,
  managementProgramSchema,
  managedSessionSummarySchema,
  membershipReconciliationReceiptSchema,
  sessionManagementContextSchema,
  sessionRosterSchema,
} from "../../src/lib/field/session-management-contract";
import {
  admin,
  asUser,
  closeDb,
  createTestUser,
  deleteTestUsers,
  expectRejected,
  queryAs,
  type TestUser,
} from "./db";

const users: TestUser[] = [];
const participants = new Map<string, string>();
let administrator: TestUser;
let owner: TestUser;
let manager: TestUser;
let otherLeader: TestUser;
let siteOnly: TestUser;
let memberOnly: TestUser;
let expiredLeader: TestUser;
let revokedLeader: TestUser;
let scheduledLeader: TestUser;
let revokedMember: TestUser;
let expiredMember: TestUser;
let scheduledMember: TestUser;
let program: string;
let archivedProgram: string;
let unrelatedProgram: string;
let emptyArchivedProgram: string;
let site: string;
let location: string;
let parent: string;
let sibling: string;
let session: string;
let retainedOpen: string;
let foreignSession: string;
let legacySession: string;
let known: string;
let unknown: string;
let preE: string;
let archived: string;

function pid(user: TestUser) {
  return participants.get(user.id)!;
}
async function rpc(user: TestUser | null, name: string, args: unknown[] = []) {
  const placeholders = args.map((_, index) => `$${index + 1}`).join(",");
  return (
    await queryAs<{ value: unknown }>(user, `select public.${name}(${placeholders}) value`, args)
  ).rows[0].value;
}
async function createSession(target = program) {
  return (await rpc(owner, "create_official_survey", [
    target,
    site,
    location,
    "2026-01-01T00:00:00Z",
    "Asia/Tokyo",
    "PRIVATE_WEATHER",
    22,
    "PRIVATE_NOTES",
    randomUUID(),
  ])) as string;
}
async function grant(
  user: TestUser,
  target = session,
  role = "viewer",
  from: string | null = null,
  until: string | null = null,
  actor = manager,
  reason = "PRIVATE_MEMBERSHIP_REASON",
) {
  return rpc(actor, "grant_session_membership", [target, pid(user), role, from, until, reason]);
}
async function receipt(
  code: string,
  target = session,
  actor = manager,
  reason = "PRIVATE_MEMBERSHIP_REASON",
) {
  return membershipReconciliationReceiptSchema.parse(
    await rpc(actor, "get_official_session_membership_reconciliation_receipt_safe", [
      target,
      code,
      reason,
    ]),
  );
}
async function replicaFixture(sql: string, values: unknown[]) {
  // Superuser-only seeding of otherwise immutable historical fixtures. All
  // application assertions run with normal guards and authenticated/anon roles.
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = 'replica'");
    await client.query(sql, values);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  const labels = [
    "admin",
    "owner",
    "manager",
    "other-leader",
    "site-only",
    "member-only",
    "expired-leader",
    "revoked-leader",
    "scheduled-leader",
    "revoked-member",
    "expired-member",
    "scheduled-member",
  ];
  users.push(...(await Promise.all(labels.map((label) => createTestUser(`s25f-${label}`)))));
  [
    administrator,
    owner,
    manager,
    otherLeader,
    siteOnly,
    memberOnly,
    expiredLeader,
    revokedLeader,
    scheduledLeader,
    revokedMember,
    expiredMember,
    scheduledMember,
  ] = users;
  for (const user of users) {
    participants.set(
      user.id,
      (
        await admin.query<{ id: string }>(
          `select participant_id id from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null`,
          [user.id],
        )
      ).rows[0].id,
    );
  }
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')`,
    [pid(administrator)],
  );
  [program, archivedProgram, unrelatedProgram, emptyArchivedProgram] = await Promise.all(
    ["Managed", "Archived managed", "Unrelated archived", "Empty archived"].map(
      async (name) => (await rpc(administrator, "create_program", [name, "fixture"])) as string,
    ),
  );
  for (const target of [program, archivedProgram, unrelatedProgram]) {
    await rpc(administrator, "grant_program_leader", [target, pid(owner), null, "fixture"]);
  }
  for (const target of [program, archivedProgram, emptyArchivedProgram]) {
    await rpc(administrator, "grant_program_leader", [target, pid(manager), null, "fixture"]);
  }
  await rpc(administrator, "grant_program_leader", [
    unrelatedProgram,
    pid(otherLeader),
    null,
    "fixture",
  ]);
  for (const user of [expiredLeader, revokedLeader, scheduledLeader]) {
    await rpc(administrator, "grant_program_leader", [program, pid(user), null, "fixture"]);
  }
  await replicaFixture(
    `update public.program_roles set valid_from='2000-01-01', valid_until='2000-01-02' where program_id=$1 and participant_id=$2`,
    [program, pid(expiredLeader)],
  );
  await replicaFixture(
    `update public.program_roles set valid_from='2099-01-01' where program_id=$1 and participant_id=$2`,
    [program, pid(scheduledLeader)],
  );
  await rpc(administrator, "revoke_program_leader", [program, pid(revokedLeader), "fixture"]);
  site = (await rpc(owner, "create_site_v2", ["Reviewed Field", "PRIVATE_DESCRIPTION"])) as string;
  parent = (await rpc(owner, "create_location_v2", [
    site,
    null,
    "area",
    "P",
    "UNSELECTED_PARENT",
  ])) as string;
  location = (await rpc(owner, "create_location_v2", [
    site,
    parent,
    "subarea",
    "A",
    "Reviewed Area",
  ])) as string;
  sibling = (await rpc(owner, "create_location_v2", [
    site,
    parent,
    "subarea",
    "S",
    "UNSELECTED_SIBLING",
  ])) as string;
  await admin.query(
    `insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude,legacy_name) values($1,'PRIVATE_FIELD',35.123456,139.123456,'PRIVATE_LEGACY_FIELD')`,
    [site],
  );
  await admin.query(
    `insert into private.location_sensitive_details(location_id,protected_label,geometry_note,legacy_name,legacy_code) values($1,'PRIVATE_LOCATION','PRIVATE_GEOMETRY','PRIVATE_LEGACY_LOCATION','PRIVATE_LEGACY_CODE')`,
    [location],
  );
  await rpc(owner, "grant_site_role", [site, pid(siteOnly), "viewer", null, "fixture"]);
  session = await createSession();
  const observation = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.observations(survey_id,location_id,current_scientific_name,notes,observed_at_source) values($1,$2,'PRIVATE_SPECIES','PRIVATE_OBSERVATION','manual') returning id`,
      [session, location],
    )
  ).rows[0].id;
  const sync = randomUUID();
  await replicaFixture(
    `insert into public.media_assets(owner_id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,original_filename,upload_status) values($1,$2,$3,'image',$4,'image/jpeg',10,'PRIVATE_PHOTO','pending')`,
    [owner.id, observation, sync, `${owner.id}/${sync}/original.jpg`],
  );
  retainedOpen = await createSession(archivedProgram);
  foreignSession = await createSession(unrelatedProgram);
  known = await createSession();
  unknown = await createSession();
  preE = await createSession();
  archived = await createSession();
  await grant(memberOnly);
  await grant(revokedMember, session, "viewer", "2099-01-01T00:00:00Z");
  await rpc(manager, "revoke_session_membership", [
    session,
    pid(revokedMember),
    "PRIVATE_REVOKE_REASON",
  ]);
  await grant(expiredMember, session, "viewer", "2000-01-01T00:00:00Z", "2000-01-02T00:00:00Z");
  await grant(scheduledMember, session, "viewer", "2099-01-01T00:00:00Z");
  await rpc(manager, "end_official_survey", [
    known,
    "known",
    "2026-01-01T01:00:00Z",
    null,
    "PRIVATE_END_REASON",
    randomUUID(),
  ]);
  for (const target of [unknown, archived]) {
    await rpc(manager, "end_official_survey", [
      target,
      "unknown",
      null,
      "PRIVATE_UNKNOWN_REASON",
      "PRIVATE_END_REASON",
      randomUUID(),
    ]);
  }
  await replicaFixture(`update public.surveys set ended_at='2026-01-02T00:00:00Z' where id=$1`, [
    preE,
  ]);
  await replicaFixture(`update public.surveys set archived_at=clock_timestamp() where id=$1`, [
    archived,
  ]);
  legacySession = (
    await queryAs<{ id: string }>(
      owner,
      `insert into public.surveys(site_id,notes) values($1,'PRIVATE_LEGACY') returning id`,
      [site],
    )
  ).rows[0].id;
  for (const target of [archivedProgram, unrelatedProgram, emptyArchivedProgram]) {
    await rpc(administrator, "archive_program", [target, "PRIVATE_ARCHIVE_REASON"]);
  }
});

afterAll(async () => {
  await deleteTestUsers(users);
  await closeDb();
});

describe("S2.5b-F management authorization and disclosure", () => {
  it("discovers active creation candidates and only led Programs with retained v2 Sessions for management", async () => {
    const candidates = (await rpc(manager, "list_active_leader_programs_safe")) as unknown[];
    expect(candidates.map((item) => leaderProgramSchema.parse(item).program_id)).toEqual([program]);
    const managed = (await rpc(
      manager,
      "list_leader_programs_for_session_management_safe",
    )) as unknown[];
    const parsed = managed.map((item) => managementProgramSchema.parse(item));
    expect(new Set(parsed.map((p) => p.program_id))).toEqual(new Set([program, archivedProgram]));
    expect(parsed.find((p) => p.program_id === archivedProgram)?.state).toBe("archived");
    expect(
      parsed.some(
        (p) => p.program_id === unrelatedProgram || p.program_id === emptyArchivedProgram,
      ),
    ).toBe(false);
    const retained = (await rpc(manager, "list_official_sessions_for_management_safe", [
      archivedProgram,
    ])) as unknown[];
    expect(retained.map((s) => managedSessionSummarySchema.parse(s).survey_id)).toEqual([
      retainedOpen,
    ]);
    expect(
      sessionManagementContextSchema.parse(
        await rpc(manager, "get_official_session_management_context", [retainedOpen]),
      ).state,
    ).toBe("open");
    expect(
      sessionRosterSchema.parse(
        await rpc(manager, "get_official_session_roster_safe", [retainedOpen]),
      ).entries,
    ).toHaveLength(1);
  });
  it("allows a current leader without Site role or Session membership, but grants no scientific/catalog authority", async () => {
    expect(
      (await admin.query(`select 1 from public.site_roles where participant_id=$1`, [pid(manager)]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await admin.query(`select 1 from public.session_memberships where participant_id=$1`, [
          pid(manager),
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      sessionManagementContextSchema.parse(
        await rpc(manager, "get_official_session_management_context", [session]),
      ).survey_id,
    ).toBe(session);
    expect(
      (await queryAs(manager, `select * from public.surveys where id=$1`, [session])).rowCount,
    ).toBe(0);
    expect(
      (await queryAs(manager, `select * from public.locations where site_id=$1`, [site])).rowCount,
    ).toBe(0);
    expect(
      await expectRejected(manager, `select public.get_session_viewer_safe($1)`, [session]),
    ).toBe("42501");
  });
  it("denies admin, Site role, Session member, other Program leader, expired/revoked/scheduled leaders uniformly", async () => {
    for (const user of [
      administrator,
      siteOnly,
      memberOnly,
      otherLeader,
      expiredLeader,
      revokedLeader,
      scheduledLeader,
    ]) {
      expect(await rpc(user, "list_active_leader_programs_safe")).not.toContainEqual({
        program_id: program,
        name: "Managed",
      });
      for (const target of [session, randomUUID(), legacySession]) {
        for (const [name, args] of [
          ["get_official_session_management_context", [target]],
          ["get_official_session_roster_safe", [target]],
          ["verify_participant_code_for_session", [target, pid(memberOnly)]],
          ["verify_participant_code_for_session", [target, randomUUID()]],
          ["verify_participant_code_for_session", [target, "malformed"]],
          [
            "get_official_session_membership_reconciliation_receipt_safe",
            [target, pid(memberOnly), "reason"],
          ],
        ] as const) {
          await expect(rpc(user, name, [...args])).rejects.toMatchObject({
            code: "42501",
            message: "official_session_management_unavailable",
          });
        }
      }
      await expect(
        rpc(user, "list_official_sessions_for_management_safe", [program]),
      ).rejects.toMatchObject({
        code: "42501",
        message: "official_session_management_unavailable",
      });
    }
    await expect(
      rpc(manager, "get_official_session_management_context", [foreignSession]),
    ).rejects.toMatchObject({ message: "official_session_management_unavailable" });
    await expect(
      rpc(manager, "get_official_session_management_context", [legacySession]),
    ).rejects.toMatchObject({ message: "official_session_management_unavailable" });
    await expect(
      rpc(manager, "list_official_sessions_for_management_safe", [randomUUID()]),
    ).rejects.toMatchObject({ message: "official_session_management_unavailable" });
  });
  it("projects open, known, unknown, pre-E and archived Sessions with canonical UUID codes", async () => {
    const sessions = (
      (await rpc(manager, "list_official_sessions_for_management_safe", [program])) as unknown[]
    ).map((s) => managedSessionSummarySchema.parse(s));
    expect(sessions).toHaveLength(5);
    for (const summary of sessions) {
      expect(summary.session_code).toBe(summary.survey_id);
      expect(summary.place).toEqual({
        field_name: "Reviewed Field",
        location: { name: "Reviewed Area", code: "A", location_type: "subarea", archived: false },
      });
    }
    expect(sessions.find((s) => s.survey_id === session)).toMatchObject({
      state: "open",
      field_end: null,
    });
    expect(sessions.find((s) => s.survey_id === known)).toMatchObject({
      state: "ended",
      field_end: { mode: "known" },
    });
    for (const id of [unknown, preE])
      expect(sessions.find((s) => s.survey_id === id)).toMatchObject({
        state: "ended",
        field_end: { mode: "unknown", at: null },
      });
    expect(sessions.find((s) => s.survey_id === archived)).toMatchObject({
      state: "archived",
      field_end: { mode: "unknown", at: null },
    });
    const preEContext = sessionManagementContextSchema.parse(
      await rpc(manager, "get_official_session_management_context", [preE]),
    );
    expect(preEContext.field_end_version).toBe(0);
    expect(
      sessionManagementContextSchema.parse(
        await rpc(manager, "get_official_session_management_context", [known]),
      ).field_end_version,
    ).toBe(1);
  });
  it("never serializes raw place/identity/history/scientific/media values", async () => {
    const payloads = [
      await rpc(manager, "list_official_sessions_for_management_safe", [program]),
      await rpc(manager, "get_official_session_management_context", [known]),
      await rpc(manager, "get_official_session_roster_safe", [session]),
      await receipt(pid(memberOnly)),
    ];
    const text = JSON.stringify(payloads);
    for (const excluded of [
      site,
      location,
      parent,
      sibling,
      manager.id,
      pid(manager),
      owner.id,
      administrator.id,
      "PRIVATE_",
      "UNSELECTED_",
      "binding_id",
      "site_id",
      "location_id",
      "parent_location_id",
      "geometry",
      "coordinates",
      "description",
      "notes",
      "weather",
      "temperature",
      "audit",
      "observation",
      "media",
      "actor_participant_id",
      "grant_reason",
      "revoke_reason",
    ]) {
      expect(text).not.toContain(excluded);
    }
  });
  it("preserves self-only membership/history and v1 owner paths", async () => {
    expect(
      (
        await queryAs(manager, `select * from public.session_memberships where survey_id=$1`, [
          session,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await queryAs(
          manager,
          `select * from public.session_membership_events where survey_id=$1`,
          [session],
        )
      ).rowCount,
    ).toBe(0);
    const own = await queryAs<{ participant_id: string }>(
      memberOnly,
      `select participant_id from public.session_membership_events where survey_id=$1`,
      [session],
    );
    expect(own.rows.every((r) => r.participant_id === pid(memberOnly))).toBe(true);
    expect(own.rowCount).toBe(1);
    expect(
      (await queryAs(owner, `select * from public.surveys where id=$1`, [legacySession])).rowCount,
    ).toBe(1);
  });
});

describe("roster intervals and participant verification", () => {
  it("reports revoked before scheduled, then expired and active at a single DB instant", async () => {
    const roster = sessionRosterSchema.parse(
      await rpc(manager, "get_official_session_roster_safe", [session]),
    );
    expect(roster.time_zone).toBe("Asia/Tokyo");
    const statuses = new Map(roster.entries.map((e) => [e.participant_code, e.effective_status]));
    expect(statuses.get(pid(memberOnly))).toBe("active");
    expect(statuses.get(pid(revokedMember))).toBe("revoked");
    expect(statuses.get(pid(expiredMember))).toBe("expired");
    expect(statuses.get(pid(scheduledMember))).toBe("scheduled");
    for (const entry of roster.entries) {
      const evaluated = Date.parse(roster.evaluated_at);
      const expected =
        entry.stored_status === "revoked"
          ? "revoked"
          : evaluated < Date.parse(entry.valid_from)
            ? "scheduled"
            : entry.valid_until !== null && evaluated >= Date.parse(entry.valid_until)
              ? "expired"
              : "active";
      expect(entry.effective_status).toBe(expected);
    }
  });
  it("uses half-open boundaries for roster and leadership at statement_timestamp, not transaction start", async () => {
    const edge = (
      await admin.query<{ active: unknown; expired: unknown }>(
        `
      select private.session_management_roster_entry_json(m,m.valid_from) active,
        private.session_management_roster_entry_json(m,m.valid_until) expired
      from public.session_memberships m where survey_id=$1 and participant_id=$2`,
        [session, pid(expiredMember)],
      )
    ).rows[0];
    expect(edge.active).toMatchObject({ effective_status: "active" });
    expect(edge.expired).toMatchObject({ effective_status: "expired" });
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role='replica'");
      await client.query(
        `update public.program_roles set valid_until=valid_from+interval '1 day' where program_id=$1 and participant_id=$2`,
        [program, pid(manager)],
      );
      await client.query("set local session_replication_role='origin'");
      const leadership = (
        await client.query<{ at_start: boolean; at_end: boolean }>(
          `select private.is_effective_program_leader_at(program_id,participant_id,valid_from) at_start,private.is_effective_program_leader_at(program_id,participant_id,valid_until) at_end from public.program_roles where program_id=$1 and participant_id=$2`,
          [program, pid(manager)],
        )
      ).rows[0];
      expect(leadership).toEqual({ at_start: true, at_end: false });
    } finally {
      await client.query("rollback");
      client.release();
    }
    await asUser(manager, async (q, client) => {
      await client.query("reset role");
      await client.query(
        `update public.session_memberships set valid_from=clock_timestamp() where survey_id=$1 and participant_id=$2`,
        [session, pid(memberOnly)],
      );
      await client.query("set local role authenticated");
      const result = sessionRosterSchema.parse(
        (
          await q<{ value: unknown }>(`select public.get_official_session_roster_safe($1) value`, [
            session,
          ])
        ).rows[0].value,
      );
      expect(
        result.entries.find((e) => e.participant_code === pid(memberOnly))?.effective_status,
      ).toBe("active");
    });
  });
  it("returns boolean-only eligibility and the same false for missing, malformed and ineligible codes", async () => {
    expect(
      await rpc(manager, "verify_participant_code_for_session", [session, pid(memberOnly)]),
    ).toBe(true);
    for (const code of [randomUUID(), "bad", null])
      expect(await rpc(manager, "verify_participant_code_for_session", [session, code])).toBe(
        false,
      );
    for (const sql of [
      `update public.participants set status='disabled' where id=$1`,
      `update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='fixture' where participant_id=$1`,
      `update public.participant_auth_bindings set auth_kind='anonymous' where participant_id=$1`,
      `update auth.users set email_confirmed_at=null,phone_confirmed_at=null where id=$2`,
      `update auth.users set deleted_at=clock_timestamp() where id=$2`,
      `update auth.users set is_anonymous=true where id=$2`,
    ]) {
      const client = await admin.connect();
      try {
        await client.query("begin");
        await client.query("set local session_replication_role='replica'");
        await client.query(sql.replaceAll("$2", "$1"), [
          sql.includes("auth.users") ? memberOnly.id : pid(memberOnly),
        ]);
        await client.query("set local session_replication_role='origin'");
        await client.query(`select set_config('request.jwt.claims',$1,true)`, [
          JSON.stringify({ sub: manager.id, role: "authenticated", is_anonymous: false }),
        ]);
        await client.query("set local role authenticated");
        expect(
          (
            await client.query<{ value: boolean }>(
              `select public.verify_participant_code_for_session($1,$2) value`,
              [session, pid(memberOnly)],
            )
          ).rows[0].value,
        ).toBe(false);
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
  });
});

describe("bounded membership reconciliation evidence", () => {
  it("returns matching generation and normalized reason without attributing an HTTP request", async () => {
    const target = await createSession();
    await grant(memberOnly, target, "viewer", "2020-01-01T00:00:00Z");
    const first = await receipt(pid(memberOnly), target, manager, " PRIVATE_MEMBERSHIP_REASON ");
    expect(first.projection).toMatchObject({
      generation: 1,
      role: "viewer",
      stored_status: "active",
    });
    expect(first.latest_event).toMatchObject({
      generation: 1,
      actor_is_current: true,
      reason_matches: true,
    });
    await grant(
      memberOnly,
      target,
      "viewer",
      "2020-01-01T00:00:00Z",
      null,
      owner,
      "different reason",
    );
    const unchanged = await receipt(pid(memberOnly), target);
    expect(unchanged.projection).toEqual(first.projection);
    expect(unchanged.latest_event).toEqual(first.latest_event);
    expect(
      (await receipt(pid(memberOnly), target, manager, "different reason")).latest_event
        ?.reason_matches,
    ).toBe(false);
    expect(Object.keys(first).sort()).toEqual(["evaluated_at", "latest_event", "projection"]);
  });
  it("exposes generation jumps, role/status/interval changes, other actor and reason mismatches as evidence", async () => {
    const target = await createSession();
    await grant(memberOnly, target, "viewer", "2020-01-01T00:00:00Z");
    const first = await receipt(pid(memberOnly), target);
    await grant(
      memberOnly,
      target,
      "contributor",
      "2021-01-01T00:00:00Z",
      null,
      owner,
      "OTHER_REASON",
    );
    await rpc(owner, "revoke_session_membership", [target, pid(memberOnly), "OTHER_REASON"]);
    const changed = await receipt(pid(memberOnly), target);
    expect(changed.projection?.generation).toBe(first.projection!.generation + 2);
    expect(changed.projection).toMatchObject({
      role: "contributor",
      stored_status: "revoked",
      valid_from: "2021-01-01T00:00:00+00:00",
    });
    expect(changed.latest_event).toMatchObject({
      generation: 3,
      action: "revoked",
      role_after: null,
      status_after: "revoked",
      actor_is_current: false,
      reason_matches: false,
    });
  });
  it("returns null/null for eligible nonmembers, nonexistent or malformed codes without a participant lookup", async () => {
    for (const code of [pid(siteOnly), randomUUID(), "bad"]) {
      expect(await receipt(code)).toMatchObject({ projection: null, latest_event: null });
    }
  });
  it("returns the highest generation for the exact Session/participant, independent of occurrence-time ordering", async () => {
    const target = await createSession();
    await grant(memberOnly, target, "viewer", "2020-01-01T00:00:00Z");
    await grant(memberOnly, target, "contributor", "2020-01-01T00:00:00Z");
    await replicaFixture(
      `update public.session_membership_events set occurred_at='2000-01-01' where survey_id=$1 and participant_id=$2 and generation=2`,
      [target, pid(memberOnly)],
    );
    expect((await receipt(pid(memberOnly), target)).latest_event).toMatchObject({
      generation: 2,
      role_after: "contributor",
    });
  });
  it("does not invent agreement between a mismatched projection and the latest event", async () => {
    const target = await createSession();
    await grant(memberOnly, target, "viewer", "2020-01-01T00:00:00Z");
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query(
        `update public.session_memberships set role='contributor',valid_from='2021-01-01' where survey_id=$1 and participant_id=$2`,
        [target, pid(memberOnly)],
      );
      await client.query(`select set_config('request.jwt.claims',$1,true)`, [
        JSON.stringify({ sub: manager.id, role: "authenticated", is_anonymous: false }),
      ]);
      await client.query("set local role authenticated");
      const result = membershipReconciliationReceiptSchema.parse(
        (
          await client.query<{ value: unknown }>(
            `select public.get_official_session_membership_reconciliation_receipt_safe($1,$2,'PRIVATE_MEMBERSHIP_REASON') value`,
            [target, pid(memberOnly)],
          )
        ).rows[0].value,
      );
      expect(result.projection?.role).toBe("contributor");
      expect(result.latest_event?.role_after).toBe("viewer");
      expect(result.projection?.valid_from).not.toBe(result.latest_event?.valid_from);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
  it("removes all management responses on revocation or expiry, including safe place and receipt", async () => {
    const targetProgram = (await rpc(administrator, "create_program", [
      "Loss",
      "fixture",
    ])) as string;
    for (const user of [owner, manager])
      await rpc(administrator, "grant_program_leader", [targetProgram, pid(user), null, "fixture"]);
    const target = await createSession(targetProgram);
    expect(
      sessionManagementContextSchema.parse(
        await rpc(manager, "get_official_session_management_context", [target]),
      ).place.field_name,
    ).toBe("Reviewed Field");
    await replicaFixture(
      `update public.program_roles set valid_until=clock_timestamp() where program_id=$1 and participant_id=$2`,
      [targetProgram, pid(manager)],
    );
    for (const [name, args] of [
      ["get_official_session_management_context", [target]],
      ["get_official_session_roster_safe", [target]],
      [
        "get_official_session_membership_reconciliation_receipt_safe",
        [target, pid(memberOnly), "reason"],
      ],
    ] as const)
      await expect(rpc(manager, name, [...args])).rejects.toMatchObject({
        message: "official_session_management_unavailable",
      });
    await rpc(administrator, "revoke_program_leader", [targetProgram, pid(manager), "fixture"]);
    await expect(
      rpc(manager, "get_official_session_management_context", [target]),
    ).rejects.toMatchObject({ message: "official_session_management_unavailable" });
  });
});

describe("management function catalog security", () => {
  it("owns functions consistently, fixes search_path, and grants only intended authenticated execution", async () => {
    const publicNames = [
      "list_active_leader_programs_safe",
      "list_leader_programs_for_session_management_safe",
      "list_official_sessions_for_management_safe",
      "get_official_session_management_context",
      "get_official_session_roster_safe",
      "verify_participant_code_for_session",
      "get_official_session_membership_reconciliation_receipt_safe",
    ];
    const privateNames = [
      "session_management_actor",
      "require_session_management_program",
      "require_session_management_survey",
      "session_management_place_json",
      "session_management_summary_json",
      "session_management_roster_entry_json",
      "session_management_participant_code",
    ];
    const rows = (
      await admin.query<{
        schema: string;
        name: string;
        owner: string;
        definer: boolean;
        settings: string[];
        anon: boolean;
        authenticated: boolean;
        public_execute: boolean;
        body: string;
        volatility: string;
      }>(
        `
      select n.nspname schema,p.proname name,pg_get_userbyid(p.proowner) owner,
        p.prosecdef definer,p.proconfig settings,p.prosrc body,p.provolatile volatility,
        has_function_privilege('anon',p.oid,'EXECUTE') anon,
        has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
        exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') public_execute
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='public' and p.proname=any($1::text[])) or (n.nspname='private' and p.proname=any($2::text[]))`,
        [publicNames, privateNames],
      )
    ).rows;
    expect(rows).toHaveLength(14);
    const ownerName = (
      await admin.query<{ owner: string }>(
        `select pg_get_userbyid(proowner) owner from pg_proc where oid='public.get_session_viewer_safe(uuid)'::regprocedure`,
      )
    ).rows[0].owner;
    for (const fn of rows) {
      expect(fn.owner).toBe(ownerName);
      expect(fn.settings).toContain('search_path=""');
      expect(fn.definer).toBe(
        !["session_management_roster_entry_json", "session_management_participant_code"].includes(
          fn.name,
        ),
      );
      expect(fn.anon).toBe(false);
      expect(fn.public_execute).toBe(false);
      expect(fn.authenticated).toBe(fn.schema === "public");
      expect(fn.volatility).not.toBe("v");
      expect(fn.body).not.toMatch(/for\s+(update|share)/i);
    }
    for (const [name, args] of [
      [publicNames[0], []],
      [publicNames[1], []],
      [publicNames[2], [program]],
      [publicNames[3], [session]],
      [publicNames[4], [session]],
      [publicNames[5], [session, pid(memberOnly)]],
      [publicNames[6], [session, pid(memberOnly), "reason"]],
    ] as const)
      await expect(rpc(null, name, [...args])).rejects.toMatchObject({ code: "42501" });
    expect(await expectRejected(manager, `select private.session_management_actor()`)).toBe(
      "42501",
    );
    expect(
      await expectRejected(
        manager,
        `select public.get_official_session_management_context($1)`,
        [session],
        { is_anonymous: true },
      ),
    ).toBe("42501");
    for (const table of [
      "programs",
      "program_roles",
      "participants",
      "participant_auth_bindings",
    ]) {
      expect(
        (
          await admin.query<{ allowed: boolean }>(
            `select has_table_privilege('authenticated',$1,'SELECT') allowed`,
            [`public.${table}`],
          )
        ).rows[0].allowed,
      ).toBe(false);
    }
  });
});
