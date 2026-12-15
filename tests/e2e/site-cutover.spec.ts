import { expect, test } from "@playwright/test";
import { admin, closeDb, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";

const fixtureUsers: TestUser[] = [];
test.afterAll(async () => {
  try {
    await deleteTestUsers(fixtureUsers);
  } finally {
    await closeDb();
  }
});

// Legacy editing is now denied; Site-only preservation is tested in G0 DB tests.
test("Site-role-free contributor edits an Observation with Session-safe Location choices", async ({
  page,
}) => {
  page.setDefaultTimeout(15_000);
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const leader = await createUser("s24-e2e-leader");
  const contributor = await createUser("s24-e2e-contributor");
  fixtureUsers.push(leader, contributor);
  const leaderParticipant = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [leader.id],
    )
  ).rows[0].id;
  const contributorParticipant = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [contributor.id],
    )
  ).rows[0].id;
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'E2E fixture')`,
    [leaderParticipant],
  );
  const program = (
    await queryAs<{ id: string }>(leader, `select public.create_program('S2.4 E2E','fixture') id`)
  ).rows[0].id;
  await queryAs(leader, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    program,
    leaderParticipant,
  ]);
  const site = (
    await queryAs<{ id: string }>(leader, `select public.create_site_v2('E2E Session Field') id`)
  ).rows[0].id;
  const first = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_location_v2($1,null,'area','A','Safe first') id`,
      [site],
    )
  ).rows[0].id;
  const second = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_location_v2($1,null,'area','B','Safe second') id`,
      [site],
    )
  ).rows[0].id;
  await admin.query(
    `insert into private.location_sensitive_details(location_id,protected_label,geometry_note)
     values($1,'E2E-PROTECTED-LOCATION','E2E-PROTECTED-GEOMETRY')`,
    [second],
  );
  const survey = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey($1,$2,$3,null,null,null,null,null,gen_random_uuid()) id`,
      [program, site, first],
    )
  ).rows[0].id;
  await queryAs(
    leader,
    `select public.grant_session_membership($1,$2,'contributor',null,null,'fixture')`,
    [survey, contributorParticipant],
  );
  const observation = (
    await queryAs<{ id: string }>(
      contributor,
      `insert into public.observations(survey_id,location_id) values($1,$2) returning id`,
      [survey, first],
    )
  ).rows[0].id;
  expect(
    await admin.query(`select 1 from public.site_roles where site_id=$1 and participant_id=$2`, [
      site,
      contributorParticipant,
    ]),
  ).toMatchObject({ rowCount: 0 });

  const payloads: Promise<string>[] = [];
  page.on("requestfinished", (request) => {
    payloads.push(
      request.response().then(async (response) => {
        if (
          !response ||
          !/text\/html|text\/x-component/.test(response.headers()["content-type"] ?? "")
        )
          return "";
        return response.text().catch(() => "");
      }),
    );
  });
  await login(page, contributor.email);
  await page.goto(`/observations/${observation}/edit`);
  await expect(page.getByRole("heading", { name: "観察を編集" })).toBeVisible();
  const correction = page.getByRole("heading", { name: /地点を訂正/ }).locator("..");
  await expect(correction.locator(`option[value="${second}"]`)).toHaveText(/B Safe second/);
  await correction.locator('select[name="location_id"]').selectOption(second);
  await correction.locator('textarea[name="reason"]').fill("S2.4 E2E correction");
  await correction.getByRole("button", { name: "地点を訂正して履歴に記録" }).click();
  await expect(page).toHaveURL(new RegExp(`/surveys/${survey}$`));
  await page.goto(`/observations/${observation}/edit`);
  await expect(page.getByText("S2.4 E2E correction")).toBeVisible();
  const rendered = await page.content();
  const network = (await Promise.all(payloads)).join("\n");
  for (const body of [rendered, network]) expect(body).not.toMatch(/E2E-PROTECTED-/);
});

test("manager without Session membership corrects to an independently accessible Field", async ({
  page,
}) => {
  page.setDefaultTimeout(15_000);
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const owner = await createUser("s24-e2e-owner");
  const manager = await createUser("s24-e2e-manager");
  fixtureUsers.push(owner, manager);
  const ownerParticipant = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [owner.id],
    )
  ).rows[0].id;
  const managerParticipant = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [manager.id],
    )
  ).rows[0].id;
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason) values($1,'E2E fixture')`,
    [ownerParticipant],
  );
  const program = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_program('S2.4 manager','fixture') id`,
    )
  ).rows[0].id;
  for (const user of [ownerParticipant, managerParticipant]) {
    await queryAs(owner, `select public.grant_program_leader($1,$2,null,'fixture')`, [
      program,
      user,
    ]);
  }
  const sourceSite = (
    await queryAs<{ id: string }>(owner, `select public.create_site_v2('HIDDEN-SOURCE-FIELD') id`)
  ).rows[0].id;
  const destinationSite = (
    await queryAs<{ id: string }>(owner, `select public.create_site_v2('Visible destination') id`)
  ).rows[0].id;
  const destinationLocation = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_location_v2($1,null,'area','D','Safe destination') id`,
      [destinationSite],
    )
  ).rows[0].id;
  await queryAs(owner, `select public.grant_site_role($1,$2,'viewer',null,'fixture')`, [
    destinationSite,
    managerParticipant,
  ]);
  const survey = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid()) id`,
      [program, sourceSite],
    )
  ).rows[0].id;
  expect(
    (await queryAs(manager, `select id from public.surveys where id=$1`, [survey])).rowCount,
  ).toBe(0);

  const payloads: Promise<string>[] = [];
  page.on("requestfinished", (request) => {
    payloads.push(
      request.response().then(async (response) => {
        if (
          !response ||
          !/text\/html|text\/x-component/.test(response.headers()["content-type"] ?? "")
        )
          return "";
        return response.text().catch(() => "");
      }),
    );
  });
  await login(page, manager.email);
  await page.goto(`/surveys/${survey}/place`);
  await expect(page.getByRole("heading", { name: "調査場所を訂正" })).toBeVisible();
  await expect(page.getByText(/現在の場所の詳細は/)).toBeVisible();
  await expect(page.locator(`option[value="${destinationSite}"]`)).toHaveText(
    "Visible destination",
  );
  await page.locator('select[name="site_id"]').selectOption(destinationSite);
  await page.locator('select[name="location_id"]').selectOption(destinationLocation);
  await page.locator('textarea[name="reason"]').fill("S2.4 manager correction");
  await page.getByRole("button", { name: "場所を訂正して履歴に記録" }).click();
  await expect(page).toHaveURL(new RegExp(`/surveys/${survey}/place\\?corrected=1$`));
  await expect(page.getByRole("status")).toHaveText("場所の訂正を記録しました。");
  const rendered = await page.content();
  const network = (await Promise.all(payloads)).join("\n");
  for (const body of [rendered, network]) {
    expect(body).not.toContain("HIDDEN-SOURCE-FIELD");
    expect(body).not.toContain(sourceSite);
  }
  expect(
    (await queryAs(manager, `select id from public.surveys where id=$1`, [survey])).rowCount,
  ).toBe(0);

  const legacySite = (
    await queryAs<{ id: string }>(
      manager,
      `insert into public.sites(name) values('Legacy-only candidate') returning id`,
    )
  ).rows[0].id;
  const readableSurvey = (
    await queryAs<{ id: string }>(
      owner,
      `select public.create_official_survey($1,$2,null,null,null,null,null,null,gen_random_uuid()) id`,
      [program, sourceSite],
    )
  ).rows[0].id;
  await queryAs(
    owner,
    `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture')`,
    [readableSurvey, managerParticipant],
  );
  expect(
    (await queryAs(manager, `select id from public.sites where id=$1`, [legacySite])).rowCount,
  ).toBe(1);
  expect(
    (await queryAs(manager, `select id from public.surveys where id=$1`, [readableSurvey]))
      .rowCount,
  ).toBe(0);
  expect(
    (await queryAs(manager, `select public.get_session_viewer_safe($1)`, [readableSurvey]))
      .rowCount,
  ).toBe(1);
  await page.goto(`/surveys/${readableSurvey}/place`);
  await expect(page.getByRole("heading", { name: "調査場所を訂正" })).toBeVisible();
  await expect(page.locator(`option[value="${legacySite}"]`)).toHaveCount(0);
  await expect(page.locator(`option[value="${destinationSite}"]`)).toHaveText(
    "Visible destination",
  );
});

test("Site-role-free v2 contributor records from Home, then becomes a read-only viewer", async ({
  page,
  context,
}) => {
  page.setDefaultTimeout(15_000);
  expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const leader = await createUser("s25a-e2e-leader");
  const participant = await createUser("s25a-e2e-participant");
  fixtureUsers.push(leader, participant);
  const leaderParticipant = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [leader.id],
    )
  ).rows[0].id;
  const participantId = (
    await admin.query<{ id: string }>(
      `select id from public.participants where legacy_profile_id=$1`,
      [participant.id],
    )
  ).rows[0].id;
  await admin.query(
    `insert into public.global_administrators(participant_id,grant_reason)
     values($1,'S2.5a E2E fixture')`,
    [leaderParticipant],
  );
  const program = (
    await queryAs<{ id: string }>(leader, `select public.create_program('S2.5a E2E','fixture') id`)
  ).rows[0].id;
  await queryAs(leader, `select public.grant_program_leader($1,$2,null,'fixture')`, [
    program,
    leaderParticipant,
  ]);
  const site = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_site_v2('S2.5a 安全なフィールド') id`,
    )
  ).rows[0].id;
  const first = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_location_v2($1,null,'area','A','入口') id`,
      [site],
    )
  ).rows[0].id;
  const second = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_location_v2($1,$2,'monitoring_point','B','観察地点') id`,
      [site, first],
    )
  ).rows[0].id;
  const archived = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_location_v2($1,null,'area','X','廃止地点') id`,
      [site],
    )
  ).rows[0].id;
  await admin.query(`update public.locations set archived_at=now() where id=$1`, [archived]);
  await admin.query(
    `insert into private.site_sensitive_details(
       site_id,protected_label,reference_latitude,reference_longitude
     ) values($1,'S25A-PROTECTED-FIELD',35.987654,139.987654)`,
    [site],
  );
  await admin.query(
    `insert into private.location_sensitive_details(location_id,protected_label,geometry_note)
     values($1,'S25A-PROTECTED-LOCATION','S25A-PROTECTED-GEOMETRY')`,
    [second],
  );
  const survey = (
    await queryAs<{ id: string }>(
      leader,
      `select public.create_official_survey($1,$2,$3,null,null,null,null,null,gen_random_uuid()) id`,
      [program, site, first],
    )
  ).rows[0].id;
  await queryAs(
    leader,
    `select public.grant_session_membership($1,$2,'contributor',null,null,'fixture')`,
    [survey, participantId],
  );
  expect(
    await admin.query(`select 1 from public.site_roles where site_id=$1 and participant_id=$2`, [
      site,
      participantId,
    ]),
  ).toMatchObject({ rowCount: 0 });

  const payloads: Promise<string>[] = [];
  const capturedTypes = new Set<string>();
  page.on("requestfinished", (request) => {
    payloads.push(
      request.response().then(async (response) => {
        if (!response) return "";
        const type = response.headers()["content-type"] ?? "";
        if (!/text\/html|text\/x-component/.test(type)) return "";
        capturedTypes.add(type.split(";")[0]);
        return response.text().catch(() => "");
      }),
    );
  });

  await login(page, participant.email);
  const sessionLink = page.locator(`a[href="/surveys/${survey}"]`);
  await expect(sessionLink).toContainText("S2.5a 安全なフィールド");
  await sessionLink.click();
  await expect(
    page.getByRole("heading", { name: "S2.5a 安全なフィールド", exact: true }),
  ).toBeVisible();
  await expect(page.locator("p").filter({ hasText: "A 入口" })).toBeVisible();
  await expect(page.getByRole("link", { name: "場所を訂正" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "調査を終了" })).toHaveCount(0);
  await expect(page.getByTestId("input-originals")).toHaveCount(0);
  const place = page.locator('select[name="location_id"]');
  await expect(place.locator(`option[value="${first}"]`)).toHaveText("A 入口");
  await expect(place.locator(`option[value="${second}"]`)).toHaveText("B 観察地点");
  await expect(place.locator(`option[value="${archived}"]`)).toHaveCount(0);
  await place.selectOption(second);
  await page.getByLabel("名前（和名など、不明なら空欄可）").fill("S2.5a アカネ");
  await page.getByTestId("save-observation").click();
  await expect(page.getByTestId("save-notice")).toContainText("端末に保存しました");
  const observationLink = page
    .locator('a[href^="/observations/"]')
    .filter({ hasText: "S2.5a アカネ" });
  await expect(observationLink).toContainText("B 観察地点", { timeout: 60_000 });
  await observationLink.click();
  await expect(page.getByRole("heading", { name: "観察を編集", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: /添付メディア/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "変更を保存" })).toBeVisible();
  const observationId = new URL(page.url()).pathname.split("/")[2];

  await page.goto(`/surveys/${survey}`);
  const offlineSave = page.getByTestId("save-observation");
  await expect(offlineSave).toBeEnabled();
  await context.setOffline(true);
  await page.getByLabel("名前（和名など、不明なら空欄可）").fill("S2.5a 端末内記録");
  await offlineSave.click();
  await expect(page.getByTestId("save-notice")).toContainText("端末に保存しました");
  await queryAs(
    leader,
    `select public.grant_session_membership($1,$2,'viewer',null,null,'fixture downgrade')`,
    [survey, participantId],
  );
  await context.setOffline(false);
  await page.goto(`/surveys/${survey}`);
  await expect(page.getByRole("heading", { name: "観察を追加" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "場所を訂正" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "調査を終了" })).toHaveCount(0);
  const pendingHeading = page.getByRole("heading", { name: /端末内の未送信データ/ });
  const pending = page.locator("section").filter({ has: pendingHeading });
  await expect(pending).toContainText("S2.5a 端末内記録");
  await expect(pending.getByRole("button", { name: "今すぐ送信" })).toHaveCount(0);
  await expect(pending.getByRole("button", { name: /再送/ })).toHaveCount(0);
  await expect(pending).toContainText("未送信データはこの端末に保持されています");
  const readOnlyObservation = page.locator(`a[href="/observations/${observationId}/edit"]`);
  await expect(readOnlyObservation).toContainText("S2.5a アカネ");
  await readOnlyObservation.click();
  await expect(page.getByRole("heading", { name: "観察", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: /日時を訂正/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /地点を訂正/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "観察内容を編集" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /アーカイブ/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /添付メディア/ })).toHaveCount(0);

  expect(
    (await admin.query(`select id from public.observations where survey_id=$1`, [survey])).rowCount,
  ).toBe(1);
  const rendered = await page.content();
  const network = (await Promise.all(payloads)).join("\n");
  expect(capturedTypes.has("text/html")).toBe(true);
  expect(capturedTypes.has("text/x-component")).toBe(true);
  for (const body of [rendered, network]) {
    expect(body).not.toMatch(
      /S25A-PROTECTED|35\.987654|139\.987654|geometry_note|reference_latitude|reference_longitude/,
    );
  }
});
