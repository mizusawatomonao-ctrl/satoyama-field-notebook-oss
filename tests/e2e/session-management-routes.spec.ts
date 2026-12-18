import { randomUUID } from "node:crypto";
import { expect, test as baseTest, type Page } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";

const users: TestUser[] = [];
const test = baseTest.extend<object, { managementDatabase: void }>({
  managementDatabase: [
    async ({}, runTests) => {
      expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
      expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
      try {
        await runTests();
      } finally {
        await closeDb();
      }
    },
    { scope: "worker", auto: true },
  ],
});
test.afterAll(async () => {
  await deleteTestUsers(users);
});

async function replicaFixture(sql: string, values: unknown[]) {
  // Local-only historical/media fixture seeding; normal guards apply to reads.
  const connection = await admin.connect();
  try {
    await connection.query("begin");
    await connection.query("set local session_replication_role = 'replica'");
    await connection.query(sql, values);
    await connection.query("commit");
  } catch (error) {
    await connection.query("rollback");
    throw error;
  } finally {
    connection.release();
  }
}

async function setup() {
  const actors = await Promise.all(
    ["owner", "manager", "outsider", "member", "site-only", "expired", "revoked"].map((name) =>
      createUser(`g1-${name}`),
    ),
  );
  users.push(...actors);
  const [owner, manager, outsider, member, siteOnly, expired, revoked] = actors;
  const codes = new Map<string, string>();
  for (const actor of actors)
    codes.set(
      actor.id,
      (
        await admin.query<{ id: string }>(
          "select participant_id id from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null",
          [actor.id],
        )
      ).rows[0].id,
    );
  const pid = (actor: TestUser) => codes.get(actor.id)!;
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'G1-PRIVATE-ADMIN')",
    [pid(owner)],
  );
  const rpc = async (name: string, args: unknown[], actor = owner): Promise<string> =>
    (
      await queryAs<{ id: string }>(
        actor,
        `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) id`,
        args,
      )
    ).rows[0].id;
  const program = await rpc("create_program", ["G1 安全 Program", "G1-PRIVATE-REASON"]);
  const retainedProgram = await rpc("create_program", ["G1 保管 Program", "G1-PRIVATE-REASON"]);
  const foreignProgram = await rpc("create_program", [
    "G1-PRIVATE-OTHER-PROGRAM",
    "G1-PRIVATE-REASON",
  ]);
  for (const target of [program, retainedProgram, foreignProgram])
    await rpc("grant_program_leader", [target, pid(owner), null, "G1-PRIVATE-REASON"]);
  for (const target of [program, retainedProgram])
    await rpc("grant_program_leader", [target, pid(manager), null, "G1-PRIVATE-REASON"]);
  for (const actor of [expired, revoked])
    await rpc("grant_program_leader", [program, pid(actor), null, "G1-PRIVATE-REASON"]);
  await replicaFixture(
    "update public.program_roles set valid_from='2000-01-01',valid_until='2000-01-02' where program_id=$1 and participant_id=$2",
    [program, pid(expired)],
  );
  await rpc("revoke_program_leader", [program, pid(revoked), "G1-PRIVATE-REASON"]);
  const site = await rpc("create_site_v2", ["G1 安全フィールド", "G1-PRIVATE-DESCRIPTION"]);
  const location = await rpc("create_location_v2", [site, null, "area", "G1-A", "G1 安全地点"]);
  const sibling = await rpc("create_location_v2", [
    site,
    null,
    "area",
    "PRIVATE",
    "G1-PRIVATE-SIBLING",
  ]);
  await admin.query(
    "insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude,legacy_name) values($1,'G1-PRIVATE-PROTECTED',35.987654,139.987654,'G1-PRIVATE-RAW')",
    [site],
  );
  await admin.query(
    "insert into private.location_sensitive_details(location_id,protected_label,geometry_note) values($1,'G1-PRIVATE-LOCATION','G1-PRIVATE-GEOMETRY')",
    [location],
  );
  await rpc("grant_site_role", [site, pid(siteOnly), "viewer", null, "G1-PRIVATE-REASON"]);
  const createSession = async (target: string) =>
    rpc("create_official_survey", [
      target,
      site,
      location,
      "2026-01-01T00:00:00Z",
      "Asia/Tokyo",
      null,
      null,
      "G1-PRIVATE-SESSION-NOTES",
      randomUUID(),
    ]);
  // Same Program/place/instant: only the full UUID distinguishes these rows.
  const first = await createSession(program);
  const second = await createSession(program);
  const retained = await createSession(retainedProgram);
  const foreign = await createSession(foreignProgram);
  await rpc("grant_session_membership", [
    first,
    pid(member),
    "viewer",
    null,
    null,
    "G1-PRIVATE-MEMBERSHIP-REASON",
  ]);
  const observation = (
    await queryAs<{ id: string }>(
      owner,
      "insert into public.observations(survey_id,location_id,current_scientific_name,notes,observed_at_source) values($1,$2,'G1-PRIVATE-SPECIES','G1-PRIVATE-OBSERVATION','manual') returning id",
      [first, location],
    )
  ).rows[0].id;
  const media = randomUUID();
  const sync = randomUUID();
  await replicaFixture(
    "insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,original_filename,upload_status) values($1,$2,$3,$4,'image',$5,'image/jpeg',10,'G1-PRIVATE-MEDIA','pending')",
    [media, owner.id, observation, sync, `${owner.id}/${sync}/original.jpg`],
  );
  await rpc("end_official_survey", [
    second,
    "known",
    "2026-01-01T01:00:00Z",
    null,
    "G1-PRIVATE-END-REASON",
    randomUUID(),
  ]);
  await rpc("archive_program", [retainedProgram, "G1-PRIVATE-REASON"]);
  // The tested manager has neither independent read authority.
  expect(
    (
      await admin.query("select 1 from public.session_memberships where participant_id=$1", [
        pid(manager),
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (await admin.query("select 1 from public.site_roles where participant_id=$1", [pid(manager)]))
      .rowCount,
  ).toBe(0);
  return {
    owner,
    manager,
    outsider,
    member,
    siteOnly,
    expired,
    revoked,
    program,
    retainedProgram,
    first,
    second,
    retained,
    foreign,
    observation,
    pid,
    privateIds: [
      site,
      location,
      sibling,
      foreignProgram,
      foreign,
      observation,
      media,
      sync,
      owner.id,
      pid(owner),
      pid(member),
    ],
  };
}

function captureDisclosure(page: Page) {
  const pending: Promise<{ url: string; method: string; body: string } | null>[] = [];
  const snapshots: string[] = [];
  const errors: string[] = [];
  const types = new Set<string>();
  // Verified with the locked Supabase client: this existing PR4 bootstrap uses
  // POST to this exact URL and legitimately returns the caller's namespace IDs.
  const bootstrapRpcUrl = new URL("/rest/v1/rpc/ensure_device_installation_context", SUPABASE_URL)
    .href;
  const managementRequests: string[] = [];
  const managementRpcPaths = new Set(
    [
      "list_active_leader_programs_safe",
      "list_leader_programs_for_session_management_safe",
      "list_official_sessions_for_management_safe",
      "get_official_session_management_context",
      "get_official_session_roster_safe",
      "verify_participant_code_for_session",
      "get_official_session_membership_reconciliation_receipt_safe",
    ].map((name) => `/rest/v1/rpc/${name}`),
  );
  page.on("request", (request) => {
    if (managementRpcPaths.has(new URL(request.url()).pathname))
      managementRequests.push(request.url());
  });
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("requestfinished", (request) => {
    pending.push(
      request.response().then(async (response) => {
        if (!response || new URL(response.url()).pathname.includes("/auth/")) return null;
        const type = response.headers()["content-type"] ?? "";
        if (!/text\/html|text\/x-component|application\/json/.test(type)) return null;
        types.add(type.split(";")[0]);
        return {
          url: response.url(),
          method: request.method(),
          body: await response.text().catch(() => ""),
        };
      }),
    );
  });
  return {
    snapshot: async () => {
      snapshots.push(await page.content(), await page.locator("body").innerText());
    },
    assert: async (forbidden: string[], requireRsc = false) => {
      const responses = await Promise.all(pending);
      const networkBodies = responses.flatMap((response) =>
        response && !(response.url === bootstrapRpcUrl && response.method === "POST")
          ? [{ source: response.url, body: response.body }]
          : [],
      );
      expect(managementRequests, "F management RPCs must remain server-only").toEqual([]);
      for (const { source, body } of [
        ...snapshots.map((body) => ({ source: "rendered HTML/text", body })),
        ...networkBodies,
        ...errors.map((body) => ({ source: "browser console/page error", body })),
      ]) {
        for (const sentinel of ["G1-PRIVATE", "35.987654", "139.987654", ...forbidden])
          expect(body, source).not.toContain(sentinel);
        for (const key of [
          "site_id",
          "field_id",
          "location_id",
          "parent_location_id",
          "auth_uid",
          "binding_id",
          "actor_id",
          "reason",
          "notes",
          "media_state",
          "upload_status",
          "geometry_note",
        ]) {
          expect(body, source).not.toContain(`"${key}"`);
          expect(body, source).not.toContain(`\\"${key}\\"`);
        }
      }
      expect(errors.join("\n")).not.toMatch(
        /42501|official_session_management_unavailable|PostgREST|permission denied/,
      );
      expect(types.has("text/html")).toBe(true);
      if (requireRsc) expect(types.has("text/x-component")).toBe(true);
    },
  };
}

async function expectReadOnly(page: Page, participantControls = false) {
  const controls = page.locator("main form, main input, main select, main button");
  if (participantControls) {
    // H2/H3 controls stay confined to the safe participant section on open/ended detail.
    expect(
      await controls.evaluateAll((nodes) =>
        nodes.every((n) => n.closest('[data-testid="participant-management"]') !== null),
      ),
    ).toBe(true);
  } else await expect(controls).toHaveCount(0);
  await expect(
    page.locator('main a[href^="/surveys/"], main a[href^="/observations/"]'),
  ).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(/写真なし|evidenceなし|未確認|invalid/);
}

test("leader without membership or Site role follows Home → retained Program → exact context, with no scientific access or disclosure", async ({
  page,
}) => {
  const f = await setup();
  // Capture before login/navigation can prefetch RSC, so the required Flight
  // channel is inspected even when later management navigation uses that cache.
  const capture = captureDisclosure(page);
  await login(page, f.manager.email);
  await page.goto("/");
  await capture.snapshot();
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await expect(page).toHaveURL(/\/management\/sessions$/);
  await expect(page.locator("main")).toContainText("有効な Program");
  await expect(page.locator("main")).toContainText("アーカイブ済み Program");
  await expect(page.locator("main")).toContainText("G1 安全地点");
  await expectReadOnly(page);
  await capture.snapshot();
  for (const id of [f.first, f.second, f.retained]) {
    await page.locator(`a[href="/management/sessions/${id}"]`).click();
    await expect(
      page.getByRole("heading", { name: "公式セッション管理情報", exact: true }),
    ).toBeVisible();
    await expect(page.locator("main")).toContainText(id);
    for (const other of [f.first, f.second, f.retained].filter((value) => value !== id))
      await expect(page.locator("main")).not.toContainText(other);
    await expect(page.locator("main")).toContainText("2026-01-01 09:00 (Asia/Tokyo)");
    if (id === f.second)
      await expect(page.locator("main")).toContainText("2026-01-01 10:00 (Asia/Tokyo)");
    await expectReadOnly(page, true);
    await capture.snapshot();
    await page.locator('main a[href="/management/sessions"]').click();
    await expect(page).toHaveURL(/\/management\/sessions$/);
  }
  // H2's exact roster now deliberately discloses these participant codes.
  // Auth UIDs, stored reason and all unrelated identity/place/data checks remain.
  await capture.assert(
    f.privateIds.filter((id) => ![f.pid(f.owner), f.pid(f.member)].includes(id)),
    true,
  );
  for (const route of [`/surveys/${f.first}`, `/observations/${f.observation}/edit`]) {
    await page.goto(route);
    await expect(page.locator("body")).not.toContainText("G1 安全フィールド");
    await expect(page.locator("body")).not.toContainText("G1-PRIVATE-OBSERVATION");
    await expect(page.getByRole("heading", { name: "404", exact: true })).toBeVisible();
  }
  await page.goto(`/management/sessions/${f.foreign}`);
  await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
});

test("unrelated, membership-only, Site-only, expired/revoked and global-admin-only Accounts cannot enumerate management contexts", async ({
  page,
}) => {
  const f = await setup();
  const administrator = await createUser("g1-admin-only");
  users.push(administrator);
  const adminCode = (
    await admin.query<{ id: string }>(
      "select participant_id id from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null",
      [administrator.id],
    )
  ).rows[0].id;
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'fixture')",
    [adminCode],
  );
  for (const actor of [f.outsider, f.member, f.siteOnly, f.expired, f.revoked, administrator]) {
    await page.context().clearCookies();
    await login(page, actor.email);
    await expect(page.getByRole("link", { name: "公式セッションを管理", exact: true })).toHaveCount(
      0,
    );
    // Migration 79 grants the global administrator a separate, names-only
    // Program editor. That role still has no Session management authority.
    const adminOnly = actor === administrator;
    const listCapture = adminOnly ? null : captureDisclosure(page);
    await page.goto("/management/sessions");
    if (adminOnly) {
      await expect(page.getByRole("heading", { name: "Program名を編集" })).toBeVisible();
      await expect(page.getByText("G1 安全 Program", { exact: true }).first()).toBeVisible();
      const markup = await page.locator("main").innerHTML();
      for (const id of [f.first, f.second, f.retained, f.foreign, f.retainedProgram, f.observation])
        expect(markup).not.toContain(id);
    } else {
      await expect(page.locator("main")).not.toContainText("G1 安全 Program");
    }
    await expect(page.getByRole("link", { name: "管理情報を開く" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "新しい公式セッションを開始" })).toHaveCount(0);
    const capture = listCapture ?? captureDisclosure(page);
    let generic = "";
    for (const id of [f.first, f.foreign, randomUUID(), "bad-uuid"]) {
      await page.goto(`/management/sessions/${id}`);
      await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
      const text = await page.locator("main").innerText();
      if (!generic) generic = text;
      expect(text).toBe(generic);
      await capture.snapshot();
    }
    // Next's route metadata may echo caller-supplied URL IDs; generic rendered
    // content above must stay identical and all undisclosed values stay absent.
    await capture.assert([
      f.program,
      f.retainedProgram,
      ...f.privateIds.filter((id) => id !== f.foreign),
    ]);
  }
});

test("a rendered management page supplies no authority after leadership revocation", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.manager.email);
  await page.goto(`/management/sessions/${f.first}`);
  await expect(page.locator("main")).toContainText("G1 安全フィールド");
  for (const program of [f.program, f.retainedProgram])
    await queryAs(f.owner, "select public.revoke_program_leader($1,$2,'fixture revoke')", [
      program,
      f.pid(f.manager),
    ]);
  const capture = captureDisclosure(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
  await capture.snapshot();
  await page.locator('main a[href="/management/sessions"]').click();
  await expect(page).toHaveURL(/\/management\/sessions$/);
  await expect(page.locator("main")).not.toContainText("G1 安全 Program");
  await capture.snapshot();
  await page.goto("/");
  await expect(page.getByRole("link", { name: "公式セッションを管理", exact: true })).toHaveCount(
    0,
  );
  await capture.snapshot();
  await capture.assert([
    f.program,
    f.retainedProgram,
    "G1 安全フィールド",
    "G1 安全地点",
    "G1 安全 Program",
    ...f.privateIds,
  ]);
});
