import { randomUUID } from "node:crypto";
import { expect, test as baseTest } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";
import { officialFixture } from "./g0-fixtures";

const users: TestUser[] = [];
const test = baseTest.extend<object, { reviewDatabase: void }>({
  reviewDatabase: [
    async ({}, runTests) => {
      try {
        await runTests();
      } finally {
        await closeDb();
      }
    },
    { scope: "worker", auto: true },
  ],
});
test.beforeAll(() => {
  for (const url of [DATABASE_URL, SUPABASE_URL])
    expect(new URL(url).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
});
test.afterAll(async () => {
  await deleteTestUsers(users);
});
async function owner(label: string) {
  const result = await createUser(label);
  users.push(result);
  return result;
}
async function site(user: TestUser, name: string) {
  return (await queryAs(user, "insert into public.sites(name) values($1) returning id", [name]))
    .rows[0].id as string;
}
async function historicalReference(
  user: TestUser,
  previousSite: string,
  kind: "survey" | "observation",
) {
  const currentSite = await site(user, "G0 current field");
  const participant = (
    await admin.query(
      "select participant_id from public.participant_auth_bindings where auth_subject=$1",
      [user.id],
    )
  ).rows[0].participant_id;
  const survey = randomUUID(),
    observation = randomUUID();
  const db = await admin.connect();
  try {
    await db.query("begin");
    // Historical synthetic setup only; restore all G0 guards before browser access.
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "insert into public.surveys(id,owner_id,observer_id,creator_participant_id,site_id) values($1,$2,$2,$3,$4)",
      [survey, user.id, participant, currentSite],
    );
    await db.query(
      "insert into public.observations(id,owner_id,observer_id,creator_participant_id,survey_id) values($1,$2,$2,$3,$4)",
      [observation, user.id, participant, survey],
    );
    await db.query(
      "insert into public.place_change_events(owner_id,entity_type,survey_id,observation_id,old_site_id,new_site_id,changed_by,reason) values($1,$2,$3,$4,$5,$6,$1,'G0 preserved historical reference')",
      [
        user.id,
        kind,
        kind === "survey" ? survey : null,
        kind === "observation" ? observation : null,
        previousSite,
        currentSite,
      ],
    );
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
}

for (const kind of ["survey", "observation"] as const) {
  test(`Site referenced only by readable ${kind} place history has no ordinary edit form`, async ({
    page,
  }) => {
    const user = await owner(`g0-history-${kind}`);
    const id = await site(user, `G0 historical ${kind} field`);
    await historicalReference(user, id, kind);
    await login(page, user.email);
    await page.locator(`a[href="/sites/${id}"]`).first().click();
    await expect(page.getByText(/名前・説明は参照専用/)).toBeVisible();
    await expect(page.locator(`a[href="/sites/${id}/edit"]`)).toHaveCount(0);
    await page.goto(`/sites/${id}/edit`);
    await expect(page.getByRole("button", { name: "変更を保存" })).toHaveCount(0);
    expect(
      (
        await admin.query("select reason from public.place_change_events where old_site_id=$1", [
          id,
        ])
      ).rows[0].reason,
    ).toBe("G0 preserved historical reference");
  });
}
test("a Site with no protected reference remains editable", async ({ page }) => {
  const user = await owner("g0-unprotected-site");
  const id = await site(user, "G0 non-protected field");
  await login(page, user.email);
  await page.locator(`a[href="/sites/${id}"]`).first().click();
  await page.getByRole("link", { name: "サイトを編集（名前・説明）", exact: true }).click();
  await expect(page.getByText(/保存時に権限と保全状態を再確認/)).toBeVisible();
  await page.getByLabel("サイト名", { exact: true }).fill("G0 updated field");
  await page.getByRole("button", { name: "変更を保存" }).click();
  await expect(page).toHaveURL(new RegExp(`/sites/${id}$`));
  await expect(page.getByRole("heading", { name: "G0 updated field", exact: true })).toBeVisible();
});
test("a hidden historical reference produces a generic refusal without disclosing it or losing input", async ({
  page,
}) => {
  const user = await owner("g0-site-owner"),
    other = await owner("g0-hidden-history-owner");
  const id = await site(user, "G0 hidden-reference field");
  await historicalReference(other, id, "observation");
  await login(page, user.email);
  await page.goto(`/sites/${id}/edit`);
  await expect(page.getByText(/旧v1調査・履歴の保全対象サイトは通常編集できません/)).toBeVisible();
  await expect(page.getByText(/このサイトは旧v1調査またはその履歴の保全対象/)).toHaveCount(0);
  await page.getByLabel("サイト名", { exact: true }).fill("G0 unsaved input");
  await page.getByLabel("説明", { exact: true }).fill("G0 unsaved description");
  await page.getByRole("button", { name: "変更を保存" }).click();
  await expect(page.locator('p[role="alert"]')).toContainText(
    "このサイトは現在編集できません。入力内容は保存されていません。",
  );
  await expect(page.getByLabel("サイト名", { exact: true })).toHaveValue("G0 unsaved input");
  await expect(page.locator('textarea[name="description"]')).toHaveValue("G0 unsaved description");
  expect((await admin.query("select name from public.sites where id=$1", [id])).rows[0].name).toBe(
    "G0 hidden-reference field",
  );
  expect(await page.content()).not.toMatch(
    /G0 preserved historical reference|legacy_v1_parent_read_only/,
  );
});
test("an unrelated v2 Site saves normally and a real official Session correction keeps its success/history", async ({
  page,
}) => {
  const user = await owner("g0-v2-site");
  const survey = await officialFixture(user);
  const id = (await admin.query("select site_id from public.surveys where id=$1", [survey])).rows[0]
    .site_id;
  const location = (
    await queryAs(
      user,
      "select public.create_location_v2($1,null,'area',null,'G0 v2 next location') id",
      [id],
    )
  ).rows[0].id;
  await login(page, user.email);
  await page.goto(`/sites/${id}`);
  await page.getByRole("link", { name: "サイトを編集（名前・説明）", exact: true }).click();
  await page.getByLabel("サイト名", { exact: true }).fill("G0 v2 updated field");
  await page.getByRole("button", { name: "変更を保存" }).click();
  await expect(
    page.getByRole("heading", { name: "G0 v2 updated field", exact: true }),
  ).toBeVisible();
  await page.locator(`a[href="/surveys/${survey}"]`).click();
  await page.getByRole("link", { name: "場所を訂正", exact: true }).click();
  const field = page.locator('select[name="site_id"]');
  await field.selectOption("");
  await expect(page.locator('select[name="location_id"] option')).toHaveCount(1);
  await field.selectOption(id);
  await expect(page.locator(`select[name="location_id"] option[value="${location}"]`)).toHaveCount(
    1,
  );
  await page.locator('select[name="location_id"]').selectOption(location);
  await expect(page.locator('select[name="location_id"]')).toHaveValue(location);
  await page.getByLabel("訂正理由（必須）").fill("G0 v2 correction still works");
  await page.getByRole("button", { name: "場所を訂正して履歴に記録", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/surveys/${survey}$`));
  await page.goto(`/surveys/${survey}/place?corrected=1`);
  await expect(page.getByText("場所の訂正を記録しました。", { exact: true })).toBeVisible();
  await expect(page.getByText("理由: G0 v2 correction still works", { exact: true })).toBeVisible();
  await page.goto(`/sites/${id}/edit`);
  await expect(page.getByRole("button", { name: "変更を保存", exact: true })).toBeVisible();
});
