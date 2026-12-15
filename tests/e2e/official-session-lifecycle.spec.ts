import { randomUUID } from "node:crypto";
import { expect, test as baseTest, type Page, type Locator } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";

const users: TestUser[] = [];
let actors: TestUser[] | undefined;
const test = baseTest.extend<object, { lifecycleDatabase: void }>({
  lifecycleDatabase: [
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
      "member",
      "site-only",
      "admin-only",
      "expired",
      "revoked",
    ].map((name) => createUser(`g3-${name}`)),
  );
  if (first) users.push(...actors);
  const [owner, leader, otherLeader, member, siteOnly, adminOnly, expired, revoked] = actors;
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
  if (first)
    for (const actor of [owner, adminOnly])
      await admin.query(
        "insert into public.global_administrators(participant_id,grant_reason) values($1,'G3-PRIVATE-ADMIN')",
        [pid(actor)],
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
  const program = await rpc("create_program", ["G3 安全 Program", "G3-PRIVATE-REASON"]);
  for (const actor of [owner, leader, otherLeader, expired, revoked])
    await rpc("grant_program_leader", [program, pid(actor), null, "G3-PRIVATE-REASON"]);
  await replica(
    "update public.program_roles set valid_from='2000-01-01',valid_until='2000-01-02' where program_id=$1 and participant_id=$2",
    [program, pid(expired)],
  );
  await rpc("revoke_program_leader", [program, pid(revoked), "G3-PRIVATE-REASON"]);
  const site = await rpc("create_site_v2", ["G3 安全フィールド", "G3-PRIVATE-DESCRIPTION"]);
  const location = await rpc("create_location_v2", [site, null, "area", "G3-A", "G3 安全地点"]);
  const sibling = await rpc("create_location_v2", [
    site,
    null,
    "area",
    "PRIVATE",
    "G3-PRIVATE-SIBLING",
  ]);
  await rpc("grant_site_role", [site, pid(siteOnly), "viewer", null, "G3-PRIVATE-REASON"]);
  await admin.query(
    "insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude,legacy_name) values($1,'G3-PRIVATE-PROTECTED',35.987654,139.987654,'G3-PRIVATE-RAW')",
    [site],
  );
  await admin.query(
    "insert into private.location_sensitive_details(location_id,protected_label,geometry_note) values($1,'G3-PRIVATE-LOCATION','G3-PRIVATE-GEOMETRY')",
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
      "G3-PRIVATE-NOTES",
      randomUUID(),
    ]);
  const survey = await create();
  const second = await create();
  await rpc("grant_session_membership", [
    survey,
    pid(member),
    "contributor",
    null,
    null,
    "G3-PRIVATE-REASON",
  ]);
  const observation = (
    await queryAs<{ id: string }>(
      owner,
      "insert into public.observations(survey_id,location_id,current_scientific_name,notes,observed_at_source) values($1,$2,'G3-PRIVATE-SPECIES','G3-PRIVATE-OBSERVATION','manual') returning id",
      [survey, location],
    )
  ).rows[0].id;
  expect(
    (
      await admin.query("select 1 from public.session_memberships where participant_id=$1", [
        pid(leader),
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (await admin.query("select 1 from public.site_roles where participant_id=$1", [pid(leader)]))
      .rowCount,
  ).toBe(0);
  return {
    owner,
    leader,
    otherLeader,
    member,
    siteOnly,
    adminOnly,
    expired,
    revoked,
    program,
    site,
    location,
    sibling,
    survey,
    second,
    observation,
    pid,
    rpc,
    privateIds: [
      site,
      location,
      sibling,
      observation,
      ...actors.map((a) => a.id),
      ...codes.values(),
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
async function openEnd(page: Page, survey: string) {
  await page.goto(`/management/sessions/${survey}`);
  await page.getByRole("link", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.locator('input[name="operation_id"]')).toHaveValue(/[0-9a-f-]{36}/);
}
async function fillEnd(page: Page, time = "2026-01-01T10:00:00") {
  await wall(page.getByLabel("実際の現地終了日時"), time);
  await page.getByLabel("記録受付を終了する理由").fill("調査責任者に確認し、受付を閉じる");
}
async function fillCorrection(page: Page, time = "2026-01-01T11:00:00") {
  await expect(page.locator('input[name="operation_id"]')).toHaveValue(/[0-9a-f-]{36}/);
  await wall(page.getByLabel("実際の現地終了日時"), time);
  await page.getByLabel("根拠・確認元", { exact: true }).fill("調査責任者の原記録");
  await page.getByLabel("現地終了時刻を訂正する理由").fill("原記録で時刻を確認した");
}
async function operation(page: Page) {
  return page.locator('input[name="operation_id"]').inputValue();
}
async function stored(page: Page, id: string) {
  return page.evaluate((id) => {
    for (const key of Object.keys(sessionStorage).filter((k) =>
      k.startsWith("official-session-lifecycle:v1:"),
    )) {
      const raw = sessionStorage.getItem(key)!;
      try {
        if (JSON.parse(raw).request?.operation_id === id) return { key, raw };
      } catch {
        /* malformed is unrelated */
      }
    }
    return null;
  }, id);
}
async function cardinality(op: string, action: string) {
  const row = (
    await admin.query(
      "select (select count(*) from public.session_lifecycle_events where operation_id=$1)::text events,(select count(*) from public.audit_events where correlation_id=$1 and action=$2)::text audits",
      [op, action],
    )
  ).rows[0];
  expect(row).toEqual({ events: "1", audits: "1" });
}
async function lostResponse(page: Page, path: string) {
  let held = false;
  await page.route(`**${path}`, async (route) => {
    if (!held && route.request().method() === "POST" && route.request().headers()["next-action"]) {
      held = true;
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  return () => held;
}
function disclosure(page: Page) {
  const bodies: Promise<string>[] = [];
  const errors: string[] = [];
  const rpcs: string[] = [];
  page.on("request", (r) => {
    if (
      /\/rest\/v1\/rpc\/(?:get_official_session_management_context|end_official_survey|correct_official_survey_field_end)$/.test(
        new URL(r.url()).pathname,
      )
    )
      rpcs.push(r.url());
  });
  page.on("console", (m) => {
    if (["error", "warning"].includes(m.type())) errors.push(m.text());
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
    assert: async (forbidden: string[] = []) => {
      expect(rpcs).toEqual([]);
      for (const body of [
        await page.content(),
        await page.locator("body").innerText(),
        ...(await Promise.all(bodies)),
        ...errors,
      ])
        for (const sentinel of ["G3-PRIVATE", "35.987654", "139.987654", ...forbidden])
          expect(body).not.toContain(sentinel);
      expect(errors.join("\n")).not.toMatch(
        /42501|PostgREST|permission denied|operation_id_reuse_conflict|official_session_/,
      );
    },
  };
}

test("Home → management → exact open Session → known finish → fresh ended context; server close and disclosure remain separate", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  const capture = disclosure(page);
  await page.goto("/");
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await page.locator(`a[href='/management/sessions/${f.survey}']`).click();
  await page.getByRole("link", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.locator('input[name="operation_id"]')).toHaveValue(/[0-9a-f-]{36}/);
  await expect(page.locator("main")).toContainText("G3 安全地点");
  await expect(page.locator("main")).toContainText("72 時間の受付例外は保証しません");
  await expect(page.getByLabel("実際の現地終了日時")).toHaveValue(""); // no proxy/default finish
  await fillEnd(page);
  const op = await operation(page);
  const before = Date.now();
  await page.getByRole("button", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("公式セッションの記録受付を終了しました。");
  await expect.poll(() => stored(page, op)).toBeNull();
  const state = (
    await admin.query(
      "select ended_at,field_ended_at,field_end_version from public.surveys where id=$1",
      [f.survey],
    )
  ).rows[0];
  expect(state.field_ended_at.toISOString()).toBe("2026-01-01T01:00:00.000Z");
  expect(state.ended_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
  expect(state.field_end_version).toBe("1");
  await cardinality(op, "official_session_ended");
  expect(
    (await admin.query("select 1 from public.observations where id=$1", [f.observation])).rowCount,
  ).toBe(1);
  expect(
    (await admin.query("select ended_at from public.surveys where id=$1", [f.second])).rows[0]
      .ended_at,
  ).toBeNull();
  await page.getByRole("link", { name: "公式セッション管理情報に戻る" }).click();
  await expect(page.locator("main")).toContainText("現地終了時刻");
  await expect(page.locator("main")).toContainText("記録受付終了");
  await expect(
    page.getByRole("link", { name: "公式セッションの記録受付を終了", exact: true }),
  ).toHaveCount(0);
  // The H2 detail roster approves these exact participant codes, not PII or actors.
  await capture.assert(
    f.privateIds.filter((id) => ![f.pid(f.owner), f.pid(f.member)].includes(id)),
  );
});

test("archived Program retains open Session end; explicit unknown finish then evidence-backed known and known correction", async ({
  page,
}) => {
  const f = await setup();
  await f.rpc("archive_program", [f.program, "G3-PRIVATE-ARCHIVE"]);
  await login(page, f.leader.email);
  const capture = disclosure(page);
  await page.goto("/management/sessions");
  await expect(page.locator("main")).toContainText("アーカイブ済み Program");
  await page.locator(`a[href='/management/sessions/${f.survey}']`).click();
  await page.getByRole("link", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.getByLabel("現地終了時刻の確認")).toBeVisible();
  await page.getByLabel("現地終了時刻の確認").selectOption("unknown");
  await expect(page.getByLabel("実際の現地終了日時")).toHaveCount(0);
  await page.getByLabel("時刻が不明な理由・確認元").fill("責任者の原記録を確認中");
  await page.getByLabel("記録受付を終了する理由").fill("未確認の時刻を捏造せず受付を閉じる");
  await page.getByRole("button", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("終了しました");
  const close = (
    await admin.query("select ended_at,field_ended_at from public.surveys where id=$1", [f.survey])
  ).rows[0];
  expect(close.field_ended_at).toBeNull();
  // Retained archived Session, not only an archived Program, permits factual correction.
  await replica("update public.surveys set archived_at=now() where id=$1", [f.survey]);
  await page.getByRole("link", { name: "現地終了時刻を訂正", exact: true }).click();
  await fillCorrection(page);
  const first = await operation(page);
  await page.getByRole("button", { name: "根拠を記録して現地終了時刻を訂正" }).click();
  await expect(page.getByRole("status")).toHaveText("根拠に基づき現地終了時刻を訂正しました。");
  await cardinality(first, "official_session_field_end_corrected");
  await page.reload();
  await fillCorrection(page, "2026-01-01T12:00:00");
  const second = await operation(page);
  expect(second).not.toBe(first);
  await page.getByRole("button", { name: "根拠を記録して現地終了時刻を訂正" }).click();
  await expect(page.getByRole("status")).toContainText("訂正しました");
  const after = (
    await admin.query(
      "select ended_at,field_ended_at,field_end_version from public.surveys where id=$1",
      [f.survey],
    )
  ).rows[0];
  expect(after.ended_at).toEqual(close.ended_at);
  expect(after.field_ended_at.toISOString()).toBe("2026-01-01T03:00:00.000Z");
  expect(after.field_end_version).toBe("3");
  await cardinality(second, "official_session_field_end_corrected");
  await capture.assert(
    f.privateIds.filter((id) => ![f.pid(f.owner), f.pid(f.member)].includes(id)),
  );
});

for (const kind of ["end", "correct"] as const)
  test(`${kind}: double submit + committed response loss + reload + same operation converge; altered replay conflicts`, async ({
    page,
  }) => {
    const f = await setup();
    if (kind === "correct")
      await f.rpc("end_official_survey", [
        f.survey,
        "unknown",
        null,
        "fixture unknown",
        "fixture close",
        randomUUID(),
      ]);
    await login(page, f.leader.email);
    const path = `/management/sessions/${f.survey}/${kind === "end" ? "end" : "field-end"}`;
    await page.goto(path);
    await expect(page.locator('input[name="operation_id"]')).toHaveValue(/[0-9a-f-]{36}/);
    await (kind === "end" ? fillEnd(page) : fillCorrection(page));
    const op = await operation(page);
    const held = await lostResponse(page, path);
    await page.locator("form").evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(page.locator("main").getByRole("alert")).toContainText("操作結果を確認できません");
    expect(held()).toBe(true);
    const original = (await stored(page, op))!;
    expect(original).not.toBeNull();
    const audit =
      kind === "end" ? "official_session_ended" : "official_session_field_end_corrected";
    await cardinality(op, audit);
    await page.reload();
    await expect(page.locator('input[name="operation_id"]')).toHaveValue(op);
    await expect(page.getByLabel("実際の現地終了日時")).toBeDisabled();
    if (kind === "correct")
      await expect(page.locator('input[name="expected_field_end_version"]')).toHaveValue("1");
    await page.getByRole("button", { name: "同じ操作を再試行" }).click();
    await expect(page.getByRole("status")).toContainText(
      kind === "end" ? "終了しました" : "訂正しました",
    );
    await cardinality(op, audit);
    await expect.poll(() => stored(page, op)).toBeNull();
    await page.evaluate(({ key, raw }) => {
      const value = JSON.parse(raw);
      value.request.reason = "altered retry";
      sessionStorage.setItem(key, JSON.stringify(value));
    }, original);
    await page.goto(path);
    await page.getByRole("button", { name: "同じ操作を再試行" }).click();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "異なる内容で使用されています",
    );
    await expect(page.locator('input[name="operation_id"]')).toHaveValue(op);
    await cardinality(op, audit);
    await page.getByRole("button", { name: "以前の操作を破棄して新しい操作を開始" }).click();
    if (kind === "correct") {
      await expect(page.getByLabel("実際の現地終了日時")).toBeEnabled();
      expect(await operation(page)).not.toBe(op);
    } else await expect(page.locator("form")).toHaveCount(0);
  });

test("stale field-end version never overwrites or automatically adopts a new version", async ({
  page,
}) => {
  const f = await setup();
  await f.rpc("end_official_survey", [
    f.survey,
    "unknown",
    null,
    "fixture unknown",
    "fixture close",
    randomUUID(),
  ]);
  await login(page, f.leader.email);
  await page.goto(`/management/sessions/${f.survey}/field-end`);
  await fillCorrection(page);
  const op = await operation(page);
  await f.rpc("correct_official_survey_field_end", [
    f.survey,
    1,
    "2026-01-01T01:00:00Z",
    "other source",
    "other correction",
    randomUUID(),
  ]);
  await page.getByRole("button", { name: "根拠を記録して現地終了時刻を訂正" }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("自動で上書きしません");
  await page.getByRole("button", { name: "管理情報を更新して確認" }).click();
  await expect(page.locator('input[name="expected_field_end_version"]')).toHaveValue("1");
  await page.getByRole("button", { name: "同じ操作を再試行" }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("変更されています");
  expect(
    (
      await admin.query("select field_end_version,field_ended_at from public.surveys where id=$1", [
        f.survey,
      ])
    ).rows[0],
  ).toMatchObject({ field_end_version: "2", field_ended_at: new Date("2026-01-01T01:00:00Z") });
  expect(
    (await admin.query("select 1 from public.session_lifecycle_events where operation_id=$1", [op]))
      .rowCount,
  ).toBe(0);
});

test("DB rejects before-start/future finish; explicit abandonment is required for changed input", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await openEnd(page, f.survey);
  for (const time of ["2025-01-01T10:00:00", "2099-01-01T10:00:00"]) {
    await fillEnd(page, time);
    const op = await operation(page);
    await page.getByRole("button", { name: "公式セッションの記録受付を終了", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "開始より前や記録受付終了より後",
    );
    await expect(page.getByLabel("実際の現地終了日時")).toBeDisabled();
    await page.getByRole("button", { name: "以前の操作を破棄して新しい操作を開始" }).click();
    await expect(page.getByLabel("実際の現地終了日時")).toBeEnabled();
    expect(await operation(page)).not.toBe(op);
  }
  expect(
    (await admin.query("select ended_at from public.surveys where id=$1", [f.survey])).rows[0]
      .ended_at,
  ).toBeNull();
});

for (const loss of ["revoked", "expired"] as const)
  test(`${loss} leadership after render removes safe identity on stale action and refresh`, async ({
    page,
  }) => {
    const f = await setup();
    await login(page, f.leader.email);
    await openEnd(page, f.survey);
    await fillEnd(page);
    if (loss === "revoked")
      await f.rpc("revoke_program_leader", [f.program, f.pid(f.leader), "G3-PRIVATE-REVOKE"]);
    else
      await replica(
        "update public.program_roles set valid_until=clock_timestamp() where program_id=$1 and participant_id=$2",
        [f.program, f.pid(f.leader)],
      );
    const capture = disclosure(page);
    await page.getByRole("button", { name: "公式セッションの記録受付を終了", exact: true }).click();
    await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
    await expect(page.locator("main")).not.toContainText("G3 安全");
    await page.reload();
    await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
    await capture.assert([...f.privateIds, "G3 安全フィールド", "G3 安全地点", "G3 安全 Program"]);
    expect(
      (await admin.query("select ended_at from public.surveys where id=$1", [f.survey])).rows[0]
        .ended_at,
    ).toBeNull();
  });

test("member/Site-only/admin-only/expired/revoked cannot enter either lifecycle route; inaccessible and nonexistent IDs are generic", async ({
  page,
}) => {
  const f = await setup();
  for (const actor of [f.member, f.siteOnly, f.adminOnly, f.expired, f.revoked]) {
    await login(page, actor.email);
    for (const route of ["end", "field-end"]) {
      await page.goto(`/management/sessions/${f.survey}/${route}`);
      await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
      await expect(page.locator("main")).not.toContainText("G3 安全");
      await expect(page.locator("form")).toHaveCount(0);
    }
    await page.context().clearCookies();
  }
  await login(page, f.leader.email);
  await page.goto(`/management/sessions/${randomUUID()}/end`);
  await expect(page.getByRole("heading", { name: "管理情報を利用できません" })).toBeVisible();
});

test("Account-partitioned pending operation and forged query cannot activate success for another Account or Session", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.leader.email);
  await openEnd(page, f.survey);
  await fillEnd(page);
  const op = await operation(page);
  const path = `/management/sessions/${f.survey}/end`;
  await lostResponse(page, path);
  await page.getByRole("button", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("操作結果を確認できません");
  const saved = (await stored(page, op))!;
  await page.context().clearCookies();
  await login(page, f.otherLeader.email);
  await page.goto(`${path}?ended=1`);
  await expect(page.locator("main")).toContainText("この状態では新しい終了操作を開始できません");
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "同じ操作を再試行" })).toHaveCount(0);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), saved.key)).toBe(saved.raw);
  await page.goto(`/management/sessions/${f.second}/end?ended=1`);
  await expect(page.locator('input[name="operation_id"]')).toHaveValue(/[0-9a-f-]{36}/);
  expect(await operation(page)).not.toBe(op);
  await expect(page.getByRole("status")).toHaveCount(0);
  expect(await page.evaluate((key) => sessionStorage.getItem(key), saved.key)).toBe(saved.raw);
});

test("G2 create/start → exact context → G3 end remains one visible official flow", async ({
  page,
}) => {
  const f = await setup();
  await login(page, f.owner.email);
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await page.getByRole("link", { name: "新しい公式セッションを開始", exact: true }).click();
  await page.getByLabel("Program を選択").selectOption(f.program);
  await page.getByLabel("サイトを選択").selectOption(f.site);
  await page.getByRole("button", { name: "このサイトの地点を確認" }).click();
  await expect(page.locator('input[name="client_sync_id"]')).toHaveValue(/[0-9a-f-]{36}/);
  await page.getByLabel("開始方法").selectOption("explicit");
  // Home takes the latest five; distinguish this Session from the reused
  // Account's same-time fixtures while retaining the explicit-start/end path.
  await wall(page.getByLabel("実際の開始日時"), "2026-01-01T09:00:01");
  await page.getByLabel("設定地点（任意）").selectOption(f.location);
  await page.getByRole("button", { name: "公式セッションを開始", exact: true }).click();
  await expect(page).toHaveURL(/\/management\/sessions\/[0-9a-f-]{36}\?created=1$/);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  await expect(page.locator("main")).toContainText("公式セッションを作成し、開始しました。");
  await page.goto("/");
  await expect(page.locator(`a[href='/surveys/${id}']`)).toBeVisible();
  await page.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
  await page.locator(`a[href='/management/sessions/${id}']`).click();
  await page.getByRole("link", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.locator('input[name="operation_id"]')).toHaveValue(/[0-9a-f-]{36}/);
  await fillEnd(page);
  const op = await operation(page);
  await page.getByRole("button", { name: "公式セッションの記録受付を終了", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("終了しました");
  await cardinality(op, "official_session_ended");
  await page.getByRole("link", { name: "公式セッション管理情報に戻る" }).click();
  await expect(page.locator("main")).toContainText(id);
  await expect(page.getByRole("link", { name: "現地終了時刻を訂正", exact: true })).toBeVisible();
});
