import { randomUUID } from "node:crypto";
import { expect, test as baseTest, devices, type Page } from "@playwright/test";
import {
  admin,
  closeDb,
  deleteTestUsers,
  endOfficialSession,
  queryAs,
  type TestUser,
} from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { createUser, login, SUPABASE_URL } from "./helpers";

const users: TestUser[] = [];
// A distinct worker fixture prevents this file's pool teardown from closing the
// shared db module in another E2E file that Playwright would otherwise reuse.
const test = baseTest.extend<object, { viewerDatabase: void }>({
  viewerDatabase: [
    // Playwright requires destructuring even for a fixture with no dependencies.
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
  const [leader, contributor, viewer] = await Promise.all([
    createUser("s25b-leader"),
    createUser("s25b-contributor"),
    createUser("s25b-viewer"),
  ]);
  users.push(leader, contributor, viewer);
  const participant = async (user: TestUser) =>
    (
      await admin.query<{ id: string }>(
        "select id from public.participants where legacy_profile_id=$1",
        [user.id],
      )
    ).rows[0].id;
  const [leaderParticipant, contributorParticipant, viewerParticipant] = await Promise.all([
    participant(leader),
    participant(contributor),
    participant(viewer),
  ]);
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'S25B-PRIVATE-ADMIN')",
    [leaderParticipant],
  );
  const program = (
    await queryAs<{ id: string }>(
      leader,
      "select public.create_program('S25B-PRIVATE-PROGRAM','S25B-PRIVATE-PROGRAM-REASON') id",
    )
  ).rows[0].id;
  await queryAs(
    leader,
    "select public.grant_program_leader($1,$2,null,'S25B-PRIVATE-LEADER-REASON')",
    [program, leaderParticipant],
  );
  const site = (
    await queryAs<{ id: string }>(
      leader,
      "select public.create_site_v2('S2.5b 安全なフィールド') id",
    )
  ).rows[0].id;
  const location = async (code: string, name: string) =>
    (
      await queryAs<{ id: string }>(
        leader,
        "select public.create_location_v2($1,null,'area',$2,$3) id",
        [site, code, name],
      )
    ).rows[0].id;
  const first = await location("A", "旧地点");
  const second = await location("B", "安全地点");
  const unselected = await location("X", "S25B-PRIVATE-UNSELECTED-LOCATION");
  await admin.query(
    "insert into private.site_sensitive_details(site_id,protected_label,reference_latitude,reference_longitude) values($1,'S25B-PRIVATE-FIELD',35.998877,139.998877)",
    [site],
  );
  await admin.query(
    "insert into private.location_sensitive_details(location_id,protected_label,geometry_note) values($1,'S25B-PRIVATE-LOCATION','S25B-PRIVATE-GEOMETRY')",
    [second],
  );
  const privateIds = [
    leader.id,
    contributor.id,
    leaderParticipant,
    contributorParticipant,
    program,
    site,
    first,
    second,
    unselected,
  ];
  async function session(
    label: string,
    state: "open" | "ended" | "archived" = "open",
    assigned = true,
  ) {
    const syncId = randomUUID();
    const survey = (
      await queryAs<{ id: string }>(
        leader,
        "select public.create_official_survey($1,$2,$3,null,'Asia/Tokyo','晴れ',22,'S25B-PRIVATE-SESSION-NOTES',$4) id",
        [program, site, first, syncId],
      )
    ).rows[0].id;
    await queryAs(
      leader,
      "select public.grant_session_membership($1,$2,'contributor',null,null,'S25B-PRIVATE-CONTRIBUTOR-REASON')",
      [survey, contributorParticipant],
    );
    if (assigned)
      await queryAs(
        leader,
        "select public.grant_session_membership($1,$2,'viewer',null,null,'S25B-PRIVATE-VIEWER-REASON')",
        [survey, viewerParticipant],
      );
    const observationSync = randomUUID();
    const observation = (
      await queryAs<{ id: string }>(
        contributor,
        `insert into public.observations(survey_id,location_id,current_vernacular_name,current_scientific_name,
        identification_status,notes,observed_at_source,client_sync_id)
       values($1,$2,$3,'Participant species sp.','confirmed','S25B-PRIVATE-OBSERVATION-NOTES','manual',$4) returning id`,
        [survey, first, label, observationSync],
      )
    ).rows[0].id;
    await queryAs(
      contributor,
      "select public.correct_observation_place($1,$2,'S25B-PRIVATE-PLACE-REASON')",
      [observation, second],
    );
    await queryAs(
      contributor,
      "select public.correct_observation_time($1,now(),'manual','S25B-PRIVATE-TIME-REASON')",
      [observation],
    );
    await queryAs(
      leader,
      "select public.correct_survey_place($1,$2,$3,'S25B-PRIVATE-SESSION-PLACE-REASON')",
      [survey, site, second],
    );
    privateIds.push(syncId, observationSync);
    const events = await admin.query<{ id: string }>(
      `select id from public.place_change_events where survey_id=$1 or observation_id=$2
       union all select id from public.observation_time_change_events where observation_id=$2
       union all select id from public.session_membership_events where survey_id=$1`,
      [survey, observation],
    );
    privateIds.push(...events.rows.map((event) => event.id));
    if (state !== "open") await endOfficialSession(leader, survey);
    if (state === "archived")
      await queryAs(leader, "update public.surveys set archived_at=clock_timestamp() where id=$1", [
        survey,
      ]);
    return { survey, observation, label };
  }
  return { leader, contributor, viewer, viewerParticipant, session, privateIds };
}

function captureDisclosure(page: Page) {
  const pending: Promise<string>[] = [];
  const snapshots: string[] = [];
  const types = new Set<string>();
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("requestfinished", (request) => {
    pending.push(
      request.response().then(async (response) => {
        if (!response || new URL(response.url()).pathname.includes("/auth/")) return "";
        const type = response.headers()["content-type"] ?? "";
        if (!/text\/html|text\/x-component|application\/json/.test(type)) return "";
        types.add(type.split(";")[0]);
        return response.text().catch(() => "");
      }),
    );
  });
  return {
    snapshot: async () => {
      snapshots.push(await page.content());
      snapshots.push(await page.locator("body").innerText());
    },
    assert: async (privateIds: string[]) => {
      const bodies = [...snapshots, ...(await Promise.all(pending)), ...errors];
      for (const body of bodies) {
        expect(body).not.toContain("S25B-PRIVATE-");
        expect(body).not.toMatch(/35\.998877|139\.998877/);
        for (const id of privateIds) expect(body).not.toContain(id);
        for (const key of [
          "owner_id",
          "observer_id",
          "site_id",
          "location_id",
          "parent_location_id",
          "program_id",
          "creator_participant_id",
          "changed_by",
          "reason",
          "notes",
          "client_sync_id",
          "identification_status",
          "media_count",
          "has_media",
          "upload_status",
          "geometry_note",
          "reference_latitude",
          "reference_longitude",
        ]) {
          expect(body).not.toContain(`"${key}"`);
          expect(body).not.toContain(`\\"${key}\\"`);
        }
      }
      expect(errors.join("\n")).not.toMatch(
        /session_unavailable|observation_unavailable|42501|PostgREST|permission denied/,
      );
      expect(types.has("text/html")).toBe(true);
      expect(types.has("text/x-component")).toBe(true);
    },
  };
}

async function viewerMarkup(page: Page) {
  // CSR and full-page SSR differ only in React's adjacent-text separators.
  // Keep every element/attribute/text value; full HTML/RSC is also leak-checked.
  return (await page.locator("main").innerHTML()).replaceAll("<!-- -->", "");
}

async function expectReadOnly(page: Page) {
  await expect(page.getByRole("button", { name: /保存|アーカイブ|送信|訂正/ })).toHaveCount(0);
  await expect(page.locator('select[name="location_id"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "場所を訂正" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(
    /evidenceなし|写真なし|内容を確認|未レビュー|empty|invalid|unreviewed/,
  );
}

test("viewer Home → open/ended/archived Session → Observation uses only safe disclosure", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const fixture = await setup();
  const sessions = [
    await fixture.session("閲覧中の記録"),
    await fixture.session("終了済みの記録", "ended"),
    await fixture.session("アーカイブ済みの記録", "archived"),
  ];
  const hidden = await fixture.session("S25B-PRIVATE-OTHER-SESSION-OBSERVATION", "open", false);
  const capture = captureDisclosure(page);
  await login(page, fixture.viewer.email);
  await page.goto("/");
  await expect(page.locator(`a[href="/surveys/${hidden.survey}"]`)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "終了・アーカイブ済みの調査" })).toBeVisible();
  await capture.snapshot();
  for (const record of sessions) {
    await page.locator(`a[href="/surveys/${record.survey}"]`).click();
    await expect(
      page.getByRole("heading", { name: "S2.5b 安全なフィールド", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("同定状態（参加者入力）：確定", { exact: false })).toBeVisible();
    await expect(page.getByTestId("viewer-change-history")).toContainText("A 旧地点");
    await expect(page.getByTestId("viewer-change-history")).toContainText("B 安全地点");
    if (record !== sessions[0])
      await expect(page.locator("body")).toContainText("現地終了時刻: 不明");
    await expectReadOnly(page);
    await expect(page.getByTestId("restore_survey-form")).toHaveCount(0);
    await expect(page.getByTestId("archive_survey-form")).toHaveCount(0);
    await capture.snapshot();
    await page.locator(`a[href="/observations/${record.observation}/edit"]`).click();
    await expect(page.getByRole("heading", { name: "観察", exact: true })).toBeVisible();
    await expect(page.getByTestId("restore_observation-form")).toHaveCount(0);
    await expect(page.getByText(record.label, { exact: true })).toBeVisible();
    await expect(page.locator("body")).toContainText(
      "科学的な確認・採用・提出可否を示すものではありません",
    );
    await expectReadOnly(page);
    await capture.snapshot();
    await page.goto("/");
  }
  for (const url of [`/surveys/${hidden.survey}`, `/observations/${hidden.observation}/edit`]) {
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "404", exact: true })).toBeVisible();
    await capture.snapshot();
  }
  await capture.assert(fixture.privateIds);
});

test("expired and revoked viewers fail closed through Home and direct URLs", async ({ page }) => {
  const fixture = await setup();
  const expired = await fixture.session("S25B-PRIVATE-EXPIRED-OBSERVATION");
  const revoked = await fixture.session("S25B-PRIVATE-REVOKED-OBSERVATION");
  await admin.query(
    "update public.session_memberships set valid_until=clock_timestamp() where survey_id=$1 and participant_id=$2",
    [expired.survey, fixture.viewerParticipant],
  );
  await queryAs(
    fixture.leader,
    "select public.revoke_session_membership($1,$2,'S25B-PRIVATE-REVOKE-REASON')",
    [revoked.survey, fixture.viewerParticipant],
  );
  const capture = captureDisclosure(page);
  await login(page, fixture.viewer.email);
  await page.goto("/");
  for (const record of [expired, revoked])
    await expect(page.locator(`a[href="/surveys/${record.survey}"]`)).toHaveCount(0);
  await capture.snapshot();
  for (const record of [expired, revoked]) {
    for (const url of [`/surveys/${record.survey}`, `/observations/${record.observation}/edit`]) {
      await page.goto(url);
      await expect(page.getByRole("heading", { name: "404", exact: true })).toBeVisible();
      await capture.snapshot();
    }
  }
  await capture.assert(fixture.privateIds);
});

for (const validity of ["no_expiry", "until"] as const)
  test(`H3 leader assigns ended viewer (${validity}) → Home → Session → Observation/history; hidden media is invariant`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const fixture = await setup();
    const record = await fixture.session("メディアと独立した記録", "ended", false);
    expect(
      (
        await admin.query(
          "select 1 from public.session_memberships where survey_id=$1 and participant_id=$2",
          [record.survey, fixture.viewerParticipant],
        )
      ).rowCount,
    ).toBe(0);
    const leaderContext = await browser.newContext({
      ...devices["Pixel 5"],
      baseURL: test.info().project.use.baseURL,
      timezoneId: "Asia/Tokyo",
      locale: "ja-JP",
    });
    try {
      const leaderPage = await leaderContext.newPage();
      await login(leaderPage, fixture.leader.email);
      await leaderPage.getByRole("link", { name: "公式セッションを管理", exact: true }).click();
      await leaderPage.locator(`a[href="/management/sessions/${record.survey}"]`).click();
      await leaderPage.getByLabel("本人から受け取った参加者コード").fill(fixture.viewerParticipant);
      await leaderPage.getByRole("button", { name: "参加者コードを確認", exact: true }).click();
      await expect(leaderPage.getByLabel("参加者の役割")).toHaveValue("viewer");
      await expect(leaderPage.locator('select[name="role"] option')).toHaveCount(1);
      await expect(leaderPage.locator('option[value="contributor"]')).toHaveCount(0);
      await leaderPage.getByLabel("有効期限の指定").selectOption(validity);
      if (validity === "until")
        await leaderPage
          .getByLabel("有効期限の日時 (Asia/Tokyo)")
          .evaluate((el: HTMLInputElement) => {
            el.value = "2099-01-01T09:00:00";
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          });
      await leaderPage.getByLabel("参加権限を変更する理由").fill("S25B-PRIVATE-POST-END-REASON");
      await leaderPage.getByRole("button", { name: "変更内容を確認", exact: true }).click();
      await expect(leaderPage.getByTestId("membership-confirmation")).toContainText(
        "viewer は読み取り専用",
      );
      await expect(leaderPage.getByTestId("membership-confirmation")).toContainText(
        "写真・メディアへのアクセスは付与されません",
      );
      await leaderPage.getByRole("button", { name: "確認した参加権限を保存" }).click();
      await expect(leaderPage.getByRole("status")).toContainText("正常に応答しました");
    } finally {
      await leaderContext.close();
    }
    const capture = captureDisclosure(page);
    await login(page, fixture.viewer.email);
    await expect(page.getByRole("heading", { name: "終了・アーカイブ済みの調査" })).toBeVisible();
    await expect(page.getByRole("link", { name: "公式セッションを管理", exact: true })).toHaveCount(
      0,
    );
    await capture.snapshot();
    await page.locator(`a[href="/surveys/${record.survey}"]`).click();
    await expect(
      page.getByRole("heading", { name: "S2.5b 安全なフィールド", exact: true }),
    ).toBeVisible();
    await expectReadOnly(page);
    await capture.snapshot();
    const beforeSession = await page.locator("main").innerText();
    const beforeSessionHtml = await viewerMarkup(page);
    await page.locator(`a[href="/observations/${record.observation}/edit"]`).click();
    await expect(page).toHaveURL(new RegExp(`/observations/${record.observation}/edit$`));
    await expect(page.getByRole("heading", { name: "観察", exact: true })).toBeVisible();
    await expect(page.getByTestId("viewer-change-history")).toContainText("A 旧地点");
    await expect(page.getByTestId("viewer-change-history")).toContainText("B 安全地点");
    await expectReadOnly(page);
    await expect(page.getByTestId("participant-management")).toHaveCount(0);
    await capture.snapshot();
    const before = await page.locator("main").innerText();
    const beforeHtml = await viewerMarkup(page);
    const safePayloads = async () =>
      (
        await queryAs(
          fixture.viewer,
          "select public.get_session_viewer_safe($1) session, public.get_observation_viewer_safe($2) observation",
          [record.survey, record.observation],
        )
      ).rows[0];
    const beforePayloads = await safePayloads();
    const connection = await admin.connect();
    const mediaId = randomUUID(),
      syncId = randomUUID();
    try {
      await connection.query("begin");
      // Deliberately retained v2 media exists only as a local fixture, with no object delivery.
      await connection.query("set local session_replication_role='replica'");
      await connection.query(
        `insert into public.media_assets(id,owner_id,observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,original_filename,upload_status)
      values($1,$2,$3,$4,'image',$5,'image/jpeg',10,'S25B-PRIVATE-PHOTO','pending')`,
        [
          mediaId,
          fixture.contributor.id,
          record.observation,
          syncId,
          `${fixture.contributor.id}/${syncId}/original.jpg`,
        ],
      );
      await connection.query("commit");
      expect(await safePayloads()).toEqual(beforePayloads);
      for (const state of ["pending", "failed", "uploaded"]) {
        await connection.query("begin");
        await connection.query("set local session_replication_role='replica'");
        await connection.query(
          "update public.media_assets set upload_status=$2::public.upload_status,uploaded_at=case when $2::public.upload_status='uploaded' then clock_timestamp() else null end where id=$1",
          [mediaId, state],
        );
        await connection.query("commit");
        expect(await safePayloads()).toEqual(beforePayloads);
        await page.goto(`/surveys/${record.survey}`);
        await expect(page.locator("main")).toHaveText(beforeSession, { useInnerText: true });
        expect(await viewerMarkup(page)).toBe(beforeSessionHtml);
        await expectReadOnly(page);
        await capture.snapshot();
        await page.locator(`a[href="/observations/${record.observation}/edit"]`).click();
        await expect(page).toHaveURL(new RegExp(`/observations/${record.observation}/edit$`));
        await expect(page.locator("main")).toHaveText(before, { useInnerText: true });
        expect(await viewerMarkup(page)).toBe(beforeHtml);
        await expectReadOnly(page);
        await capture.snapshot();
      }
    } finally {
      await connection.query("rollback");
      connection.release();
    }
    await capture.assert([...fixture.privateIds, mediaId, syncId]);
  });
