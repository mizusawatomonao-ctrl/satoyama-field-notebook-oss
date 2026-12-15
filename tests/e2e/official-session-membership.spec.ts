import { randomUUID } from "node:crypto";
import { expect, test as baseTest, type Page, type Locator } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";
const users: TestUser[] = [];
let actors: TestUser[] | undefined;
const test = baseTest.extend<object, { membershipDatabase: void }>({
  membershipDatabase: [
    async ({}, run) => {
      expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
      expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
      try {
        await run();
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
async function replica(sql: string, values: unknown[]) {
  const c = await admin.connect();
  try {
    await c.query("begin");
    await c.query("set local session_replication_role='replica'");
    await c.query(sql, values);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
async function setup() {
  const first = !actors;
  actors ??= await Promise.all(
    [
      "owner",
      "leader",
      "other-leader",
      "target",
      "site-only",
      "admin-only",
      "expired",
      "revoked",
      "outsider",
      "foreign-member",
    ].map((name) => createUser(`h2-${name}`)),
  );
  if (first) users.push(...actors);
  const [
    owner,
    leader,
    otherLeader,
    target,
    siteOnly,
    adminOnly,
    expired,
    revoked,
    outsider,
    foreignMember,
  ] = actors;
  const codes = new Map<string, string>(),
    bindings: string[] = [];
  for (const actor of actors) {
    const row = (
      await admin.query<{ participant_id: string; id: string }>(
        "select id,participant_id from public.participant_auth_bindings where auth_subject=$1 and revoked_at is null",
        [actor.id],
      )
    ).rows[0];
    codes.set(actor.id, row.participant_id);
    bindings.push(row.id);
  }
  const pid = (a: TestUser) => codes.get(a.id)!;
  if (first)
    for (const a of [owner, adminOnly])
      await admin.query(
        "insert into public.global_administrators(participant_id,grant_reason) values($1,'H2-PRIVATE-ADMIN')",
        [pid(a)],
      );
  async function rpc<T = string>(name: string, args: unknown[], actor = owner): Promise<T> {
    return (
      await queryAs<{ value: T }>(
        actor,
        `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) value`,
        args,
      )
    ).rows[0].value;
  }
  const program = await rpc("create_program", ["H2 安全 Program", "H2-PRIVATE-REASON"]);
  for (const a of [owner, leader, otherLeader, expired, revoked])
    await rpc("grant_program_leader", [program, pid(a), null, "H2-PRIVATE-REASON"]);
  await replica(
    "update public.program_roles set valid_from='2000-01-01',valid_until='2000-01-02' where program_id=$1 and participant_id=$2",
    [program, pid(expired)],
  );
  await rpc("revoke_program_leader", [program, pid(revoked), "H2-PRIVATE-REASON"]);
  const site = await rpc("create_site_v2", ["H2 安全フィールド", "H2-PRIVATE-DESCRIPTION"]);
  const location = await rpc("create_location_v2", [site, null, "area", "H2-A", "H2 安全地点"]);
  await rpc("grant_site_role", [site, pid(siteOnly), "viewer", null, "H2-PRIVATE-REASON"]);
  await admin.query(
    "insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude,legacy_name) values($1,'H2-PRIVATE-PROTECTED',35.987654,139.987654,'H2-PRIVATE-RAW')",
    [site],
  );
  await admin.query(
    "insert into private.location_sensitive_details(location_id,protected_label,geometry_note) values($1,'H2-PRIVATE-LOCATION','H2-PRIVATE-GEOMETRY')",
    [location],
  );
  const create = () =>
    rpc("create_official_survey", [
      program,
      site,
      location,
      "2026-01-01T00:00:00Z",
      "Asia/Tokyo",
      null,
      null,
      "H2-PRIVATE-NOTES",
      randomUUID(),
    ]);
  const survey = await create(),
    otherSurvey = await create();
  await rpc("grant_session_membership", [
    otherSurvey,
    pid(foreignMember),
    "viewer",
    null,
    null,
    "H2-PRIVATE-REASON",
  ]);
  const grant = (
    a: TestUser,
    role = "viewer",
    from: string | null = null,
    until: string | null = null,
    actor = leader,
    reason = "H2-PRIVATE-REASON",
  ) => rpc("grant_session_membership", [survey, pid(a), role, from, until, reason], actor);
  const path = `/management/sessions/${survey}`;
  return {
    owner,
    leader,
    otherLeader,
    target,
    siteOnly,
    adminOnly,
    expired,
    revoked,
    outsider,
    foreignMember,
    survey,
    otherSurvey,
    program,
    site,
    location,
    pid,
    rpc,
    grant,
    path,
    privateIds: [
      site,
      location,
      otherSurvey,
      pid(foreignMember),
      ...actors.map((a) => a.id),
      ...actors.map((a) => a.email),
      ...bindings,
      pid(leader),
      pid(otherLeader),
    ],
  };
}
async function wall(input: Locator, value: string) {
  await input.evaluate((el: HTMLInputElement, v) => {
    el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}
async function add(
  page: Page,
  f: Awaited<ReturnType<typeof setup>>,
  role = "viewer",
  until?: string,
) {
  await page.getByLabel("本人から受け取った参加者コード").fill(f.pid(f.target));
  await page.getByRole("button", { name: "参加者コードを確認", exact: true }).click();
  await edit(page, role, until);
}
async function edit(page: Page, role = "viewer", until?: string) {
  await expect(page.getByLabel("参加者の役割")).toBeVisible();
  await page.getByLabel("参加者の役割").selectOption(role);
  await page.getByLabel("有効期限の指定").selectOption(until ? "until" : "no_expiry");
  if (until) await wall(page.getByLabel("有効期限の日時 (Asia/Tokyo)"), until);
  await page.getByLabel("参加権限を変更する理由").fill("本人と確認した変更");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("membership-confirmation")).toBeVisible();
}
async function save(page: Page) {
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByRole("status")).toContainText("正常に応答しました");
}
const row = (page: Page, code: string) => page.locator(`article[data-participant-code='${code}']`);
async function evidence(page: Page) {
  return page.evaluate(() =>
    Object.keys(sessionStorage)
      .filter((k) => k.startsWith("official-session-membership-reconcile:v1:"))
      .map((key) => ({ key, raw: sessionStorage.getItem(key)! })),
  );
}
async function count(f: Awaited<ReturnType<typeof setup>>, n: number) {
  const values = (
    await admin.query(
      "select (select count(*) from public.session_membership_events where survey_id=$1 and participant_id=$2)::text events,(select generation from public.session_memberships where survey_id=$1 and participant_id=$2)::text generation",
      [f.survey, f.pid(f.target)],
    )
  ).rows[0];
  expect(values).toEqual({ events: String(n), generation: n ? String(n) : null });
}
async function interceptMutation(
  page: Page,
  path: string,
  after?: () => Promise<void>,
  execute = true,
) {
  let held = false;
  let mutationAction = "";
  await page.route(`**${path}`, async (route) => {
    const r = route.request();
    if (
      !held &&
      r.method() === "POST" &&
      r.headers()["next-action"] &&
      /"version":1/.test(r.postData() ?? "")
    ) {
      held = true;
      mutationAction = r.headers()["next-action"];
      if (execute) await route.fetch();
      if (after) await after();
      await route.abort("failed");
    } else await route.continue();
  });
  return Object.assign(() => held, { mutationAction: () => mutationAction });
}
function disclosure(page: Page) {
  const bodies: Promise<string>[] = [],
    errors: string[] = [],
    rpcs: string[] = [];
  page.on("request", (r) => {
    if (
      /\/rest\/v1\/rpc\/(?:list_active_leader_programs_safe|list_leader_programs_for_session_management_safe|list_official_sessions_for_management_safe|get_official_session_management_context|get_official_session_roster_safe|verify_participant_code_for_session|get_official_session_membership_reconciliation_receipt_safe|grant_session_membership|revoke_session_membership)$/.test(
        new URL(r.url()).pathname,
      )
    )
      rpcs.push(r.url());
  });
  page.on("console", (m) => {
    if (["warning", "error"].includes(m.type())) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("requestfinished", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/auth/") || path === "/rest/v1/rpc/ensure_device_installation_context")
      return;
    bodies.push(
      (async () => {
        const r = await request.response();
        return r &&
          /text\/html|text\/x-component|application\/json/.test(r.headers()["content-type"] ?? "")
          ? r.text().catch(() => "")
          : "";
      })(),
    );
  });
  return {
    assert: async (forbidden: string[]) => {
      expect(rpcs).toEqual([]);
      for (const body of [
        await page.content(),
        await page.locator("body").innerText(),
        ...(await Promise.all(bodies)),
        ...errors,
      ])
        for (const value of ["H2-PRIVATE", "35.987654", "139.987654", ...forbidden])
          expect(body).not.toContain(value);
      expect(errors.join("\n")).not.toMatch(
        /42501|PostgREST|permission denied|active_participant_required/,
      );
    },
  };
}
test("leader without membership/Site role: Home → exact roster → viewer/contributor/validity/no-expiry/downgrade/revoke, safe disclosure", async ({
  page,
  browser,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  const capture = disclosure(page);
  await page.goto("/");
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await page.locator(`a[href='${f.path}']`).click();
  await expect(page.getByRole("heading", { name: "参加者管理", exact: true })).toBeVisible();
  await expect(page.locator("main")).toContainText(f.survey);
  await expect(page.locator("main")).toContainText("H2 安全地点");
  expect(
    (
      await admin.query(
        "select 1 from public.session_memberships where survey_id=$1 and participant_id=$2",
        [f.survey, f.pid(f.leader)],
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query("select 1 from public.site_roles where site_id=$1 and participant_id=$2", [
        f.site,
        f.pid(f.leader),
      ])
    ).rowCount,
  ).toBe(0);
  await add(page, f);
  await save(page);
  await expect(row(page, f.pid(f.target))).toContainText("viewer");
  await count(f, 1);
  const participantContext = await browser.newContext();
  const participant = await participantContext.newPage();
  await login(participant, f.target.email);
  await participant.goto(`/surveys/${f.survey}`);
  await expect(participant.locator("main")).toContainText("調査（進行中）"); // S2.5a viewer entry
  await expect(participant.getByRole("heading", { name: "観察を追加", exact: true })).toHaveCount(
    0,
  );
  await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
  await edit(page, "contributor");
  await save(page);
  await count(f, 2);
  await participant.reload();
  await expect(participant.getByRole("heading", { name: "観察を追加", exact: true })).toBeVisible();
  await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
  await edit(page, "contributor", "2099-01-01T09:00:00");
  await save(page);
  await count(f, 3);
  await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
  await edit(page, "viewer");
  await save(page);
  await count(f, 4);
  await expect(row(page, f.pid(f.target))).toContainText("無期限");
  await row(page, f.pid(f.target)).getByRole("button", { name: "取消の内容を入力" }).click();
  await page.getByLabel("参加権限を変更する理由").fill("本人と取消を確認");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await count(f, 4);
  await expect(page.getByTestId("membership-confirmation")).toContainText(
    "72 時間の受付例外は保証しません",
  );
  await page.getByRole("button", { name: "参加権限を取り消す", exact: true }).click();
  await expect(row(page, f.pid(f.target))).toContainText("revoked");
  await count(f, 5);
  await participant.reload();
  await expect(participant.getByRole("heading", { name: "404", exact: true })).toBeVisible();
  await participantContext.close();
  expect(
    (
      await admin.query("select 1 from public.site_roles where participant_id=$1", [
        f.pid(f.target),
      ])
    ).rowCount,
  ).toBe(0);
  // Capture only target detail; list deliberately contains the other Session UUID.
  await capture.assert(f.privateIds.filter((id) => id !== f.otherSurvey));
});
test("acknowledged membership save blocks next operations until the held roster refresh completes", async ({
  page,
}) => {
  const f = await setup();
  await f.grant(f.target, "viewer");
  await login(page, f.leader.email);
  await page.goto(f.path);
  const target = row(page, f.pid(f.target));
  await target.getByRole("button", { name: "役割・期限を変更" }).click();
  await edit(page, "contributor", "2099-01-01T09:00:00");

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  let holdNextRoster = true;
  let mutationRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && /"version":1/.test(request.postData() ?? ""))
      mutationRequests++;
  });
  await page.route(`**${f.path}`, async (route) => {
    const request = route.request(),
      body = request.postData() ?? "";
    if (
      holdNextRoster &&
      request.method() === "POST" &&
      request.headers()["next-action"] &&
      /"survey_id"/.test(body) &&
      !/"participant_code"/.test(body)
    ) {
      holdNextRoster = false;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      markHeld();
      await gate;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    await save(page);
    await held;
    await count(f, 2);
    await expect.poll(() => evidence(page)).toEqual([]);
    const manager = page.getByTestId("participant-management");
    // Assert immediately after the acknowledged response: waiting for disabled
    // could hide the bug when boundedRead eventually times out and removes the roster.
    expect(
      await manager.getByRole("button", { name: "参加者コードを確認", exact: true }).isDisabled(),
    ).toBe(true);
    expect(await page.getByLabel("本人から受け取った参加者コード").isDisabled()).toBe(true);
    expect(await target.getByRole("button", { name: "役割・期限を変更" }).isDisabled()).toBe(true);
    expect(await target.getByRole("button", { name: "取消の内容を入力" }).isDisabled()).toBe(true);
    for (const button of await manager.getByRole("button").all())
      expect(await button.isDisabled()).toBe(true);
    await expect(page.getByTestId("membership-editor")).toHaveCount(0);
    await expect(page.getByTestId("membership-confirmation")).toHaveCount(0);
    expect(mutationRequests).toBe(1);
  } finally {
    release(); // Always unblock the route, including when the old UI fails the assertions.
  }

  await expect(target.locator("dd").nth(5)).toHaveText("2");
  await expect(target.locator("dd").nth(0)).toHaveText("contributor");
  await expect(target.locator("dd").nth(4)).toContainText("2099-01-01 09:00:00");
  await target.getByRole("button", { name: "役割・期限を変更" }).click();
  await edit(page, "viewer");
  await expect(page.getByTestId("membership-confirmation")).toContainText("役割: viewer");
  await count(f, 2);
  await save(page);
  await expect(target.locator("dd").nth(5)).toHaveText("3");
  await expect(target.locator("dd").nth(0)).toHaveText("viewer");
  await expect(target.locator("dd").nth(4)).toHaveText("無期限");
  await count(f, 3);
  await expect.poll(() => evidence(page)).toEqual([]);
  expect(mutationRequests).toBe(2);
  expect(
    (
      await admin.query("select 1 from public.site_roles where participant_id=$1", [
        f.pid(f.target),
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query("select 1 from public.program_roles where participant_id=$1", [
        f.pid(f.target),
      ])
    ).rowCount,
  ).toBe(0);
});

test("roster shows active, revoked, expired, API scheduled and exact Session only; ended management and archived read-only", async ({
  page,
}) => {
  const f = await setup();
  await f.grant(f.target);
  await f.grant(f.expired, "viewer", "2000-01-01", "2000-01-02");
  await f.grant(f.revoked);
  await f.rpc(
    "revoke_session_membership",
    [f.survey, f.pid(f.revoked), "H2-PRIVATE-REASON"],
    f.leader,
  );
  await f.grant(f.outsider, "viewer", "2099-01-01");
  await login(page, f.leader.email);
  const capture = disclosure(page);
  await page.goto(f.path);
  for (const [actor, status] of [
    [f.target, "active"],
    [f.revoked, "revoked"],
    [f.expired, "expired"],
    [f.outsider, "scheduled"],
  ] as const) {
    await expect(row(page, f.pid(actor))).toContainText(`(${status})`);
    await expect(row(page, f.pid(actor))).toContainText("generation");
  }
  await expect(page.locator("main")).not.toContainText(f.pid(f.foreignMember));
  await expect(page.locator("main")).not.toContainText(f.otherSurvey);
  await f.rpc(
    "end_official_survey",
    [f.survey, "unknown", null, "fixture", "fixture", randomUUID()],
    f.leader,
  );
  for (const state of ["ended", "archived"]) {
    if (state === "archived")
      await replica("update public.surveys set archived_at=now() where id=$1", [f.survey]);
    await page.reload();
    if (state === "archived") {
      await expect(page.getByTestId("participant-management")).toContainText("読み取り専用");
      await expect(
        page.getByTestId("participant-management").locator("form,button,input,select"),
      ).toHaveCount(0);
    } else {
      await expect(
        page.getByRole("button", { name: "参加者コードを確認", exact: true }),
      ).toBeVisible();
      await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
      await expect(page.locator('select[name="role"] option[value="contributor"]')).toHaveCount(0);
      await expect(page.getByLabel("参加者の役割")).toHaveValue("viewer");
    }
    await expect(row(page, f.pid(f.target))).toBeVisible();
  }
  await capture.assert(f.privateIds);
});
test("participant syntax/eligibility errors indistinguishable, blank expiry and unchanged edit blocked, no delayed start", async ({
  page,
}) => {
  const f = await setup();
  await f.grant(f.target);
  await login(page, f.leader.email);
  await page.goto(f.path);
  for (const code of ["invalid", randomUUID()]) {
    await page.getByLabel("本人から受け取った参加者コード").fill(code);
    await page.getByRole("button", { name: "参加者コードを確認", exact: true }).click();
    await expect(page.getByTestId("participant-management").getByRole("alert")).toContainText(
      "この参加者コードを確認できません",
    );
  }
  await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
  await expect(page.locator('input[name="valid_from"]')).toHaveCount(0);
  await page.getByLabel("有効期限の指定").selectOption("until");
  await page.getByLabel("参加権限を変更する理由").fill("explicit interval");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("membership-confirmation")).toHaveCount(0);
  await count(f, 1);
  await page.getByRole("button", { name: "入力を取り消す", exact: true }).click();
  await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
  await page.getByLabel("参加権限を変更する理由").fill("submitted validity");
  await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
  await expect(page.getByTestId("membership-confirmation")).toHaveCount(0);
  // Hold React's render mode empty while the native form explicitly submits
  // no_expiry. Confirmation must use that submitted value, never the stale state.
  await page.getByTestId("membership-editor").evaluate((form: HTMLFormElement) => {
    form.querySelectorAll("select")[1].value = "no_expiry";
    form.requestSubmit();
  });
  await expect(page.getByTestId("membership-confirmation")).toContainText("有効期限: 無期限");
  await count(f, 1); // Confirmation alone must not dispatch a membership mutation.
  await page.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await edit(page);
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByTestId("participant-management").getByRole("alert")).toBeVisible();
  await count(f, 1);
});
for (const duplicate of ["double-click", "enter-click"] as const)
  test(`${duplicate}: one intent creates one generation/event`, async ({ page }) => {
    const f = await setup();
    await login(page, f.leader.email);
    await page.goto(f.path);
    await add(page, f, "contributor");
    await page
      .getByTestId("membership-confirmation")
      .locator("form")
      .evaluate((form: HTMLFormElement, kind) => {
        if (kind === "enter-click") form.requestSubmit();
        (form.querySelector("button") as HTMLButtonElement).click();
        (form.querySelector("button") as HTMLButtonElement).click();
        form.requestSubmit();
      }, duplicate);
    await expect(page.getByRole("status")).toContainText("正常に応答しました");
    await count(f, 1);
  });
test("committed lost response reconciles N+1 without mutation resend and exact evidence is cleared", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await page.goto(f.path);
  await add(page, f);
  const held = await interceptMutation(page, f.path);
  const actionIds: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"])
      actionIds.push(r.headers()["next-action"]);
  });
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByRole("status")).toContainText("指定した内容と一致する変更記録");
  expect(held()).toBe(true);
  await count(f, 1);
  await expect.poll(() => evidence(page)).toEqual([]);
  // The same mutation action is dispatched once; reconciliation has another action ID.
  expect(actionIds.filter((id) => id === held.mutationAction())).toHaveLength(1);
  await expect(page.getByRole("button", { name: "同じ操作を再試行" })).toHaveCount(0);
});
for (const scenario of [
  "never-dispatched",
  "generation-jump",
  "actor-mismatch",
  "projection-mismatch",
  "authority-loss",
] as const)
  test(`${scenario}: uncertainty remains non-replayable through reload and explicit abandonment`, async ({
    page,
  }) => {
    const f = await setup();
    await login(page, f.leader.email);
    await page.goto(f.path);
    await add(page, f);
    const held = await interceptMutation(
      page,
      f.path,
      async () => {
        if (scenario === "generation-jump")
          await f.grant(f.target, "contributor", null, null, f.leader, "intervening");
        if (scenario === "actor-mismatch")
          await f.grant(f.target, "viewer", null, null, f.otherLeader, "本人と確認した変更");
        if (scenario === "projection-mismatch")
          await replica(
            "update public.session_memberships set role='contributor' where survey_id=$1 and participant_id=$2",
            [f.survey, f.pid(f.target)],
          );
        if (scenario === "authority-loss")
          await f.rpc("revoke_program_leader", [f.program, f.pid(f.leader), "fixture loss"]);
      },
      scenario !== "never-dispatched" && scenario !== "actor-mismatch",
    );
    await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
    await expect(page.getByRole("status")).toContainText(
      scenario === "authority-loss"
        ? "未確定"
        : scenario === "never-dispatched"
          ? "記録されたかは確認できません"
          : "操作結果は特定できません",
    );
    expect(held()).toBe(true);
    const original = await evidence(page);
    expect(original).toHaveLength(1);
    await expect(page.getByRole("button", { name: "同じ操作を再試行" })).toHaveCount(0);
    await count(f, scenario === "never-dispatched" ? 0 : scenario === "generation-jump" ? 2 : 1);
    if (scenario === "authority-loss") {
      await page.reload();
      await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
      expect(await evidence(page)).toEqual(original);
      return;
    }
    await page.reload();
    await expect(page.getByTestId("participant-management")).toContainText("保存した不確定な操作");
    await page.getByRole("button", { name: "現在の参加状態と変更記録を確認", exact: true }).click();
    await expect(page.getByRole("status")).not.toContainText("指定した内容と一致する変更記録");
    expect(await evidence(page)).toEqual(original);
    await page
      .getByRole("button", { name: "不確定な操作を終了し、現在状態から新しい操作を開始" })
      .click();
    await expect(page.getByTestId("participant-management")).toContainText("失敗を証明しません");
    await page.getByRole("button", { name: "警告を確認し、不確定な操作を終了" }).click();
    await expect.poll(() => evidence(page)).toEqual([]);
    await expect(page.getByTestId("membership-editor")).toHaveCount(0);
  });
test("Account A recovery never activates in Account B; switch back restores A, corruption/storage failure block dispatch", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await page.goto(f.path);
  await add(page, f);
  await interceptMutation(page, f.path, undefined, false);
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByRole("status")).toContainText("記録されたかは確認できません");
  const saved = await evidence(page);
  await page.context().clearCookies();
  await login(page, f.otherLeader.email);
  await page.goto(f.path);
  await expect(page.getByTestId("participant-management")).not.toContainText(
    "保存した不確定な操作",
  );
  expect(await evidence(page)).toEqual(saved);
  await page.context().clearCookies();
  await login(page, f.leader.email);
  await page.goto(f.path);
  await expect(page.getByTestId("participant-management")).toContainText("保存した不確定な操作");
  await page.evaluate(({ key }) => sessionStorage.setItem(key, "PRIVATE corrupt"), saved[0]);
  await page.reload();
  await expect(page.getByTestId("participant-management")).toContainText("送信は停止しています");
  await expect(
    page.getByRole("button", { name: "参加者コードを確認", exact: true }),
  ).toBeDisabled();
  await count(f, 0);
  await page.evaluate(({ key }) => sessionStorage.removeItem(key), saved[0]);
  await page.reload();
  await add(page, f);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Quota");
    };
  });
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByTestId("participant-management")).toContainText("変更は送信していません");
  await count(f, 0);
});
test("open render → end before confirmation dispatch fails closed, and reconciliation reads after concurrent end", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await page.goto(f.path);
  await add(page, f, "contributor");
  await f.rpc(
    "end_official_survey",
    [f.survey, "unknown", null, "fixture", "fixture", randomUUID()],
    f.leader,
  );
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByTestId("participant-management").getByRole("alert")).toContainText(
    "利用できません",
  );
  await count(f, 0);
  const g = await setup();
  await page.goto(g.path);
  await add(page, g);
  await interceptMutation(page, g.path, async () => {
    await g.rpc(
      "end_official_survey",
      [g.survey, "unknown", null, "fixture", "fixture", randomUUID()],
      g.leader,
    );
  });
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByRole("status")).toContainText("一致する変更記録");
  await count(g, 1);
  await expect(page.getByTestId("participant-management")).toContainText("viewer の閲覧権限のみ");
});

for (const kind of ["change", "revoke"] as const)
  test(`${kind}: committed lost response matches next generation without replay`, async ({
    page,
  }) => {
    const f = await setup();
    await f.grant(f.target);
    await login(page, f.leader.email);
    await page.goto(f.path);
    if (kind === "change") {
      await row(page, f.pid(f.target)).getByRole("button", { name: "役割・期限を変更" }).click();
      await edit(page, "contributor");
    } else {
      await row(page, f.pid(f.target)).getByRole("button", { name: "取消の内容を入力" }).click();
      await page.getByLabel("参加権限を変更する理由").fill("本人と取消を確認");
      await page.getByRole("button", { name: "変更内容を確認", exact: true }).click();
    }
    await interceptMutation(page, f.path);
    await page
      .getByRole("button", {
        name: kind === "change" ? "確認した参加権限を保存" : "参加権限を取り消す",
        exact: true,
      })
      .click();
    await expect(page.getByRole("status")).toContainText("指定した内容と一致する変更記録");
    await count(f, 2);
    await expect.poll(() => evidence(page)).toEqual([]);
  });

test("committed response loss plus unavailable reconciliation survives reload, then matches without replay", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await page.goto(f.path);
  await add(page, f);
  let snapshotPosts = 0;
  await page.route(`**${f.path}`, async (route) => {
    const r = route.request();
    if (
      r.method() === "POST" &&
      r.headers()["next-action"] &&
      /"version":1/.test(r.postData() ?? "")
    ) {
      snapshotPosts++;
      if (snapshotPosts === 1) await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByRole("status")).toContainText("未確定");
  await count(f, 1);
  expect(await evidence(page)).toHaveLength(1);
  await page.unroute(`**${f.path}`);
  await page.reload();
  await expect(page.getByTestId("participant-management")).toContainText("保存した不確定な操作");
  await page.getByRole("button", { name: "現在の参加状態と変更記録を確認", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("指定した内容と一致する変更記録");
  await count(f, 1);
  await expect.poll(() => evidence(page)).toEqual([]);
});

test("acknowledged normal response stays successful when subsequent roster refresh is unavailable", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await page.goto(f.path);
  await add(page, f);
  await page.route(`**${f.path}`, async (route) => {
    const r = route.request(),
      body = r.postData() ?? "";
    if (
      r.method() === "POST" &&
      r.headers()["next-action"] &&
      /"survey_id"/.test(body) &&
      !/"participant_code"/.test(body)
    )
      await route.abort("failed");
    else await route.continue();
  });
  await page.getByRole("button", { name: "確認した参加権限を保存" }).click();
  await expect(page.getByRole("status")).toContainText("正常に応答しました");
  await expect.poll(() => evidence(page)).toEqual([]);
  await count(f, 1);
  await expect(page.getByTestId("participant-management")).not.toContainText(
    "保存した不確定な操作",
  );
});
