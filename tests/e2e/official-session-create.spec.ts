import { randomUUID } from "node:crypto";
import { expect, test as baseTest, type Page, type Locator, type Response } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";

const storageKey = "official-session-create:v1";
const users: TestUser[] = [];
let fixtureActors: TestUser[] | undefined;
const test = baseTest.extend<object, { creationDatabase: void }>({
  creationDatabase: [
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

async function setup() {
  const firstSetup = !fixtureActors;
  const actors =
    fixtureActors ??
    (await Promise.all(
      [
        "owner",
        "operator",
        "leader-only",
        "site-only",
        "member",
        "expired",
        "revoked",
        "admin-only",
      ].map((name) => createUser(`g2-${name}`)),
    ));
  if (firstSetup) users.push(...actors);
  const [owner, operator, leaderOnly, siteOnly, member, expired, revoked, adminOnly] = actors;
  const ids = new Map<string, string>();
  for (const actor of actors)
    ids.set(
      actor.id,
      (
        await admin.query<{ id: string }>(
          "select participant_id id from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null",
          [actor.id],
        )
      ).rows[0].id,
    );
  const pid = (actor: TestUser) => ids.get(actor.id)!;
  for (const actor of firstSetup ? [owner, adminOnly] : [])
    await admin.query(
      "insert into public.global_administrators(participant_id,grant_reason) values($1,'G2-PRIVATE-REASON')",
      [pid(actor)],
    );
  fixtureActors = actors;
  const rpc = async (name: string, args: unknown[], actor = owner): Promise<string> =>
    (
      await queryAs<{ id: string }>(
        actor,
        `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) id`,
        args,
      )
    ).rows[0].id;
  const program = await rpc("create_program", ["G2 有効 Program", "G2-PRIVATE-REASON"]);
  const archived = await rpc("create_program", ["G2 保管 Program", "G2-PRIVATE-REASON"]);
  for (const actor of [owner, operator, leaderOnly, expired, revoked])
    await rpc("grant_program_leader", [program, pid(actor), null, "G2-PRIVATE-REASON"]);
  for (const actor of [owner, operator])
    await rpc("grant_program_leader", [archived, pid(actor), null, "G2-PRIVATE-REASON"]);
  const connection = await admin.connect();
  try {
    await connection.query("begin");
    await connection.query("set local session_replication_role='replica'");
    await connection.query(
      "update public.program_roles set valid_from='2000-01-01',valid_until='2000-01-02' where program_id=$1 and participant_id=$2",
      [program, pid(expired)],
    );
    await connection.query("commit");
  } catch (error) {
    await connection.query("rollback");
    throw error;
  } finally {
    connection.release();
  }
  await rpc("revoke_program_leader", [program, pid(revoked), "G2-PRIVATE-REASON"]);
  const site = await rpc("create_site_v2", ["G2 安全サイト", "G2-PRIVATE-DESCRIPTION"]);
  const otherSite = await rpc("create_site_v2", ["G2 別サイト", "G2-PRIVATE-OTHER-DESCRIPTION"]);
  const location = await rpc("create_location_v2", [site, null, "area", "A", "G2 安全地点"]);
  const otherLocation = await rpc("create_location_v2", [
    otherSite,
    null,
    "area",
    "PRIVATE",
    "G2-PRIVATE-UNSELECTED-LOCATION",
  ]);
  const inactiveLocation = await rpc("create_location_v2", [
    site,
    null,
    "area",
    "OLD",
    "G2-PRIVATE-ARCHIVED-LOCATION",
  ]);
  await admin.query("update public.locations set archived_at=now() where id=$1", [
    inactiveLocation,
  ]);
  for (const actor of [operator, siteOnly, expired, revoked])
    await rpc("grant_site_role", [site, pid(actor), "viewer", null, "G2-PRIVATE-REASON"]);
  await rpc("grant_site_role", [otherSite, pid(operator), "viewer", null, "G2-PRIVATE-REASON"]);
  await admin.query(
    "insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude,legacy_name) values($1,'G2-PRIVATE-PROTECTED',35.987654,139.987654,'G2-PRIVATE-RAW')",
    [site],
  );
  await admin.query(
    "insert into private.location_sensitive_details(location_id,protected_label,geometry_note) values($1,'G2-PRIVATE-PLACE','G2-PRIVATE-GEOMETRY')",
    [location],
  );
  const retained = await rpc("create_official_survey", [
    archived,
    site,
    location,
    "2026-01-01T00:00:00Z",
    "Asia/Tokyo",
    null,
    null,
    "G2-PRIVATE-SESSION-NOTES",
    randomUUID(),
  ]);
  await rpc("grant_session_membership", [
    retained,
    pid(member),
    "viewer",
    null,
    null,
    "G2-PRIVATE-REASON",
  ]);
  const observation = (
    await queryAs<{ id: string }>(
      owner,
      "insert into public.observations(survey_id,location_id,current_scientific_name,notes,observed_at_source) values($1,$2,'G2-PRIVATE-SPECIES','G2-PRIVATE-OBSERVATION','manual') returning id",
      [retained, location],
    )
  ).rows[0].id;
  await rpc("archive_program", [archived, "G2-PRIVATE-REASON"]);
  const bindingIds = (
    await admin.query<{ id: string }>(
      "select id from public.participant_auth_bindings where auth_subject=any($1::uuid[])",
      [actors.map((a) => a.id)],
    )
  ).rows.map((r) => r.id);
  return {
    owner,
    operator,
    leaderOnly,
    siteOnly,
    member,
    expired,
    revoked,
    adminOnly,
    program,
    archived,
    site,
    otherSite,
    location,
    otherLocation,
    inactiveLocation,
    retained,
    observation,
    pid,
    rpc,
    privateIds: [...actors.map((a) => a.id), ...ids.values(), ...bindingIds, observation],
  };
}

async function openForm(page: Page, f: Awaited<ReturnType<typeof setup>>) {
  await page.goto("/");
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await page.getByRole("link", { name: "新しい公式セッションを開始", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "公式セッションを開始", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Program を選択").selectOption(f.program);
  await expect(page.getByLabel("Program を選択")).not.toContainText("G2 保管 Program");
  await page.getByLabel("サイトを選択").selectOption(f.site);
  await page.getByRole("button", { name: "このサイトの地点を確認" }).click();
  await expect(page.locator('input[name="client_sync_id"]')).toHaveValue(/[0-9a-f-]{36}/);
}
// The same second-precision input pattern used by photo-import.spec.ts:
// Playwright fill() only accepts minute precision for datetime-local inputs.
async function fillDateTimeLocalWithSeconds(locator: Locator, value: string) {
  await locator.evaluate((input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}
async function operationId(page: Page) {
  return page.locator('input[name="client_sync_id"]').inputValue();
}
function observeCreateStorageKey(page: Page) {
  // Observe before login, but await only after entering the management route:
  // the existing provider retries a login-page null namespace on route changes.
  return new Promise<string>((resolve) => {
    const cleanup = () => {
      page.off("response", onResponse);
      page.off("close", cleanup);
    };
    async function onResponse(response: Response) {
      if (
        new URL(response.url()).pathname !== "/rest/v1/rpc/ensure_device_installation_context" ||
        response.request().method() !== "POST"
      )
        return;
      try {
        const [context] = await response.json();
        if (context?.context_state !== "active" || typeof context.auth_context_id !== "string")
          return;
        cleanup();
        resolve(`${storageKey}:${context.auth_context_id}`);
      } catch {
        // A navigation can discard an old document's response body. Observe
        // the next valid bootstrap rather than trusting or parsing that body.
      }
    }
    page.on("response", onResponse);
    page.once("close", cleanup);
  });
}
function savedOperation(program: string, site: string, surveyId?: string) {
  const id = randomUUID();
  return {
    id,
    ...(surveyId ? { surveyId } : {}),
    values: {
      program_id: program,
      site_id: site,
      location_id: "",
      start_mode: "server_time",
      started_at: "",
      time_zone: "Asia/Tokyo",
      weather: "",
      air_temperature_c: "",
      notes: "",
      client_sync_id: id,
    },
  };
}
async function unconfirmedContext(page: Page, id: string) {
  const namespaceReady = observeCreateStorageKey(page);
  const response = await page.goto(`/management/sessions/${id}?created=1`);
  // A false acknowledgement must also be absent from initial server HTML.
  expect(await response!.text()).not.toContain("公式セッションを作成し、開始しました。");
  await namespaceReady;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.getByRole("heading", { name: "公式セッション管理情報" })).toBeVisible();
  await expect(page.locator("main")).toContainText(id);
  await expect(page.locator("main")).not.toContainText("公式セッションを作成し、開始しました。");
  await expect(page.getByRole("button", { name: "セッションコードをコピー" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "管理リンクをコピー" })).toHaveCount(0);
}
async function createdId(page: Page) {
  await expect(page).toHaveURL(/\/management\/sessions\/[0-9a-f-]{36}\?created=1$/);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  await expect(page.locator("main")).toContainText(id);
  await expect(page.locator("main")).toContainText("公式セッションを作成し、開始しました。");
  await expect(page.getByRole("button", { name: "セッションコードをコピー" })).toBeVisible();
  await expect(page.getByRole("button", { name: "管理リンクをコピー" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: `/management/sessions/${id}`, exact: true }),
  ).toBeVisible();
  return id;
}
async function assertCardinality(operation: string, id: string) {
  const result = (
    await admin.query(
      `select
    (select count(*) from public.surveys where client_sync_id=$1)::text surveys,
    (select count(*) from public.session_memberships where survey_id=$2)::text memberships,
    (select count(*) from public.session_membership_events where survey_id=$2)::text events,
    (select count(*) from private.official_survey_create_operations where operation_id=$1)::text receipts,
    (select count(*) from public.audit_events where correlation_id=$1 and action='official_survey_created')::text audits`,
      [operation, id],
    )
  ).rows[0];
  expect(result).toEqual({
    surveys: "1",
    memberships: "1",
    events: "1",
    receipts: "1",
    audits: "1",
  });
}
function captureDisclosure(page: Page) {
  const bodies: Promise<string>[] = [];
  const errors: string[] = [];
  const browserRpcs: string[] = [];
  const bootstrap = new URL("/rest/v1/rpc/ensure_device_installation_context", SUPABASE_URL).href;
  page.on("request", (r) => {
    if (
      /\/rest\/v1\/rpc\/(?:list_active_leader_programs_safe|list_leader_programs_for_session_management_safe|list_official_sessions_for_management_safe|get_official_session_management_context|create_official_survey|list_accessible_sites_safe|get_site_safe_catalog)$/.test(
        new URL(r.url()).pathname,
      )
    )
      browserRpcs.push(r.url());
  });
  page.on("console", (m) => {
    if (["error", "warning"].includes(m.type())) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("requestfinished", (request) => {
    if (new URL(request.url()).pathname.includes("/auth/")) return;
    if (request.url() === bootstrap && request.method() === "POST") return;
    // A superseded navigation can cancel an RSC stream without settling its
    // body reader. Collect completed replies while preserving all sentinels.
    bodies.push(
      (async () => {
        const response = await request.response();
        if (
          !response ||
          !/text\/html|text\/x-component|application\/json/.test(
            response.headers()["content-type"] ?? "",
          )
        )
          return "";
        return response.text().catch(() => "");
      })(),
    );
  });
  return {
    assert: async (forbidden: string[]) => {
      const channels = [
        await page.content(),
        await page.locator("body").innerText(),
        ...(await Promise.all(bodies)),
        ...errors,
      ];
      expect(browserRpcs, "safe discovery and creation RPCs stay server-side").toEqual([]);
      for (const channel of channels)
        for (const sentinel of ["G2-PRIVATE", "35.987654", "139.987654", ...forbidden])
          expect(channel).not.toContain(sentinel);
      expect(errors.join("\n")).not.toMatch(/42501|PostgREST|permission denied|official_session_/);
    },
  };
}

test("first Session: Home → management → active Program → independently authorized Site/Location → canonical context, bounded disclosure", async ({
  page,
}) => {
  const f = await setup();
  expect(
    (await admin.query("select 1 from public.surveys where program_id=$1", [f.program])).rowCount,
  ).toBe(0);
  const keyPromise = observeCreateStorageKey(page);
  await login(page, f.operator.email);
  const capture = captureDisclosure(page);
  const unrelatedKey = `${storageKey}:${randomUUID()}`;
  const unrelated = JSON.stringify(savedOperation(f.program, f.site, f.retained));
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), {
    key: unrelatedKey,
    value: unrelated,
  });
  await openForm(page, f);
  const key = await keyPromise;
  await expect(page.getByLabel("設定地点（任意）")).not.toContainText("G2-PRIVATE");
  await page.getByLabel("設定地点（任意）").selectOption(f.location);
  const operation = await operationId(page);
  await page.getByRole("button", { name: "公式セッションを開始", exact: true }).click();
  const id = await createdId(page);
  await expect.poll(() => page.evaluate((key) => sessionStorage.getItem(key), key)).toBeNull();
  expect(await page.evaluate((key) => sessionStorage.getItem(key), unrelatedKey)).toBe(unrelated);
  await expect(page.locator("main")).toContainText("G2 安全地点");
  const receipt = (
    await admin.query(
      "select requested_start_mode,requested_started_at from private.official_survey_create_operations where operation_id=$1",
      [operation],
    )
  ).rows[0];
  expect(receipt).toEqual({ requested_start_mode: "server_time", requested_started_at: null });
  await assertCardinality(operation, id);
  // H2 now displays the creator's exact membership participant code in the
  // newly-created Session roster. All Auth/binding/unrelated IDs remain excluded.
  await expect(page.locator(`article[data-participant-code='${f.pid(f.operator)}']`)).toBeVisible();
  await capture.assert([
    ...f.privateIds.filter((value) => value !== f.pid(f.operator)),
    f.otherLocation,
    f.inactiveLocation,
  ]);
});

test("forged created=1 keeps ordinary management context and an uncertain operation intact", async ({
  page,
}) => {
  const f = await setup();
  const keyPromise = observeCreateStorageKey(page);
  await login(page, f.operator.email);
  await unconfirmedContext(page, f.retained);
  const key = await keyPromise;
  const pending = JSON.stringify(savedOperation(f.program, f.site));
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), {
    key,
    value: pending,
  });
  await unconfirmedContext(page, f.retained);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), key)).toBe(pending);
});

test("another Session's stored successful operation neither acknowledges nor clears the current Session", async ({
  page,
}) => {
  const f = await setup();
  const keyPromise = observeCreateStorageKey(page);
  await login(page, f.operator.email);
  const other = await f.rpc(
    "create_official_survey",
    [f.program, f.site, null, null, "Asia/Tokyo", null, null, null, randomUUID()],
    f.operator,
  );
  await page.goto(`/management/sessions/${other}`);
  const key = await keyPromise;
  const completed = JSON.stringify(savedOperation(f.program, f.site, f.retained));
  await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), {
    key,
    value: completed,
  });
  await unconfirmedContext(page, other);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), key)).toBe(completed);
});

test("explicit past start is preserved; a future start fails safely, and an explicit new operation enables Site-level null Location", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.operator.email);
  await openForm(page, f);
  await page.getByLabel("開始方法").selectOption("explicit");
  await page.getByLabel("実際の開始日時").fill("2099-01-01T09:00");
  const rejected = await operationId(page);
  await page.getByRole("button", { name: "公式セッションを開始", exact: true }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("未来の開始日時");
  expect(
    (await admin.query("select 1 from public.surveys where client_sync_id=$1", [rejected]))
      .rowCount,
  ).toBe(0);
  await expect(page.getByLabel("実際の開始日時")).toBeDisabled();
  await page.getByRole("button", { name: "新しい操作として入力を変更" }).click();
  expect(await operationId(page)).not.toBe(rejected);
  await fillDateTimeLocalWithSeconds(page.getByLabel("実際の開始日時"), "2001-01-01T09:10:11");
  await page.getByRole("button", { name: "公式セッションを開始", exact: true }).click();
  const id = await createdId(page);
  const row = (
    await admin.query("select started_at,location_id from public.surveys where id=$1", [id])
  ).rows[0];
  expect(row.started_at.toISOString()).toBe("2001-01-01T00:10:11.000Z");
  expect(row.location_id).toBeNull();
  await expect(page.locator("main")).toContainText("設定なし");
});

test("leader-only has no Site selector; Site-only, membership-only, admin-only, expired/revoked actors cannot create", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leaderOnly.email);
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await page.getByRole("link", { name: "新しい公式セッションを開始" }).click();
  await expect(page.locator("main")).toContainText("作成に利用できるサイトがありません");
  await expect(page.getByLabel("サイトを選択")).toHaveCount(0);
  for (const actor of [f.siteOnly, f.member, f.adminOnly, f.expired, f.revoked]) {
    await page.context().clearCookies();
    await login(page, actor.email);
    await expect(page.getByRole("link", { name: "公式セッションを管理", exact: true })).toHaveCount(
      0,
    );
    await page.goto(`/management/sessions/new?site=${f.site}`);
    await expect(page.locator("main")).toContainText("作成できる有効な Program はありません");
    await expect(
      page.getByRole("button", { name: "公式セッションを開始", exact: true }),
    ).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText("G2 安全サイト");
  }
});

for (const authority of ["Program", "Site"] as const)
  test(`a stale rendered form fails after ${authority} revocation, with no fallback Session`, async ({
    page,
  }) => {
    const f = await setup();
    await login(page, f.operator.email);
    await openForm(page, f);
    const operation = await operationId(page);
    await f.rpc(authority === "Program" ? "revoke_program_leader" : "revoke_site_role", [
      authority === "Program" ? f.program : f.site,
      f.pid(f.operator),
      "G2-PRIVATE-REASON",
    ]);
    await page.getByRole("button", { name: "公式セッションを開始", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "現在の Program・サイト権限では作成できません",
    );
    await expect(page.getByRole("button", { name: "同じ操作を再試行" })).toBeVisible();
    expect(
      (await admin.query("select 1 from public.surveys where client_sync_id=$1", [operation]))
        .rowCount,
    ).toBe(0);
  });

test("double submit + ignored committed response + reload + identical retry converges; altered replay conflicts without fallback", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.operator.email);
  await openForm(page, f);
  await page.getByLabel("天候（任意）").fill("晴れ");
  const operation = await operationId(page);
  let held = false;
  await page.route("**/management/sessions/new?*", async (route) => {
    if (!held && route.request().method() === "POST" && route.request().headers()["next-action"]) {
      held = true;
      await route.fetch(); // Let the action commit, then simulate a lost response.
      await route.abort("failed");
    } else await route.continue();
  });
  await page
    .getByRole("button", { name: "公式セッションを開始", exact: true })
    .evaluate((button) => {
      const form = (button as HTMLButtonElement).form!;
      form.requestSubmit();
      form.requestSubmit();
    });
  await expect(page.locator("main").getByRole("alert")).toContainText("作成結果を確認できません");
  expect(held).toBe(true);
  const id = (
    await admin.query<{ id: string }>("select id from public.surveys where client_sync_id=$1", [
      operation,
    ])
  ).rows[0].id;
  await assertCardinality(operation, id);
  const { key: savedKey, original } = await page.evaluate(
    ({ prefix, operation }) => {
      const key = Object.keys(sessionStorage).find(
        (key) =>
          key.startsWith(`${prefix}:`) && JSON.parse(sessionStorage.getItem(key)!).id === operation,
      )!;
      return { key, original: sessionStorage.getItem(key)! };
    },
    { prefix: storageKey, operation },
  );
  await page.reload();
  expect(await operationId(page)).toBe(operation);
  await expect(page.getByLabel("天候（任意）")).toHaveValue("晴れ");
  await expect(page.getByLabel("天候（任意）")).toBeDisabled();
  await expect(page.getByLabel("サイトを選択")).toBeDisabled();
  await page.getByRole("button", { name: "同じ操作を再試行" }).click();
  expect(await createdId(page)).toBe(id);
  await assertCardinality(operation, id);
  await expect.poll(() => page.evaluate((key) => sessionStorage.getItem(key), savedKey)).toBeNull();
  // Deliberately tamper with persisted request content. The real application
  // action must surface D's conflict, never rotate or create a fallback Session.
  await page.evaluate(
    ({ key, saved }) => {
      const value = JSON.parse(saved);
      value.values.weather = "雨";
      sessionStorage.setItem(key, JSON.stringify(value));
    },
    { key: savedKey, saved: original },
  );
  await page.goto(`/management/sessions/new?site=${f.site}`);
  await page.getByRole("button", { name: "同じ操作を再試行" }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(
    "異なる入力で送信されています",
  );
  expect(await operationId(page)).toBe(operation);
  await assertCardinality(operation, id);
  await page.getByRole("button", { name: "新しい操作として入力を変更" }).click();
  expect(await operationId(page)).not.toBe(operation);
  await expect(page.getByLabel("天候（任意）")).toBeEnabled();
});

test("forged cross-Site, archived and nonexistent Locations fail through the action/RPC", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.operator.email);
  for (const location of [f.otherLocation, f.inactiveLocation, randomUUID()]) {
    await page.goto(`/management/sessions/new?site=${f.site}`);
    await expect(page.locator('input[name="client_sync_id"]')).toHaveValue(/[0-9a-f-]{36}/);
    await page.getByLabel("設定地点（任意）").evaluate((select, id) => {
      const option = new Option("forged", id);
      (select as HTMLSelectElement).add(option);
      (select as HTMLSelectElement).value = id;
    }, location);
    const operation = await operationId(page);
    await page.getByRole("button", { name: "公式セッションを開始", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toContainText("設定地点を確認");
    expect(
      (await admin.query("select 1 from public.surveys where client_sync_id=$1", [operation]))
        .rowCount,
    ).toBe(0);
    await page.getByRole("button", { name: "新しい操作として入力を変更" }).click();
  }
});

test("an unresolved create request stays isolated when another eligible Account signs in", async ({
  page,
}) => {
  const f = await setup();
  const bootstrap = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/rest/v1/rpc/ensure_device_installation_context" &&
      r.request().method() === "POST",
  );
  await login(page, f.operator.email);
  const context = (await (await bootstrap).json())[0];
  await openForm(page, f);
  await page.getByLabel("メモ（任意）").fill("G2 account A private draft");
  const operation = await operationId(page);
  const key = `${storageKey}:${context.auth_context_id}`;
  await page.locator('input[name="client_sync_id"]').evaluate((input, key) => {
    const values = Object.fromEntries(new FormData((input as HTMLInputElement).form!));
    sessionStorage.setItem(key, JSON.stringify({ id: values.client_sync_id, values }));
  }, key);
  await page.reload();
  await expect(page.getByLabel("メモ（任意）")).toHaveValue("G2 account A private draft");
  await page.goto("/");
  await page.getByRole("button", { name: "ログアウト", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await login(page, f.owner.email);
  await openForm(page, f);
  expect(await operationId(page)).not.toBe(operation);
  await expect(page.getByLabel("メモ（任意）")).toHaveValue("");
  await expect(page.getByRole("button", { name: "同じ操作を再試行" })).toHaveCount(0);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), key)).not.toBeNull();
  const completed = await page.evaluate(
    ({ key, surveyId }) => {
      const saved = JSON.parse(sessionStorage.getItem(key)!);
      saved.surveyId = surveyId;
      const value = JSON.stringify(saved);
      sessionStorage.setItem(key, value);
      return value;
    },
    { key, surveyId: f.retained },
  );
  await unconfirmedContext(page, f.retained);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), key)).toBe(completed);
});
