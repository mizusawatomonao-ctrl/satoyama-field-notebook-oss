import { randomUUID } from "node:crypto";
import { expect, test as baseTest } from "@playwright/test";
import { admin, closeDb, queryAs, type TestUser } from "../rls/db";
import { createUser, login, SUPABASE_URL } from "./helpers";

export async function officialFixture(user: TestUser) {
  const participant = (
    await admin.query(
      "select participant_id from public.participant_auth_bindings where auth_subject=$1",
      [user.id],
    )
  ).rows[0].participant_id;
  await admin.query(
    "insert into public.global_administrators(participant_id,grant_reason) values($1,'G0 isolated fixture') on conflict do nothing",
    [participant],
  );
  const program = (await queryAs(user, "select public.create_program('G0 official','fixture') id"))
    .rows[0].id;
  await queryAs(user, "select public.grant_program_leader($1,$2,null,'fixture')", [
    program,
    participant,
  ]);
  const site = (await queryAs(user, "select public.create_site_v2('G0 official field') id")).rows[0]
    .id;
  return (
    await queryAs(
      user,
      "select public.create_official_survey($1,$2,null,null,'Asia/Tokyo',null,null,null,$3) id",
      [program, site, randomUUID()],
    )
  ).rows[0].id as string;
}
const test = baseTest.extend<object, { g0Database: void }>({
  g0Database: [
    async ({}, run) => {
      try {
        await run();
      } finally {
        await closeDb();
      }
    },
    { scope: "worker", auto: true },
  ],
});

export function legacyReadOnlyTest(scenario: string) {
  test(`G0 ${scenario}: existing evidence is readable and old writes/photographs stay paused`, async ({
    page,
  }) => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const owner = await createUser(`g0-${scenario}`);
    const identity = (
      await admin.query(
        "select participant_id,id binding_id from public.participant_auth_bindings where auth_subject=$1",
        [owner.id],
      )
    ).rows[0];
    const participant = identity.participant_id;
    const site = (
      await queryAs(
        owner,
        "insert into public.sites(name) values('G0 retained field') returning id",
      )
    ).rows[0].id;
    const survey = randomUUID(),
      observation = randomUUID();
    const archived = scenario === "archive",
      ended = archived || scenario === "time";
    const db = await admin.connect();
    try {
      await db.query("begin");
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "insert into public.surveys(id,owner_id,observer_id,creator_participant_id,site_id,started_at,ended_at,archived_at) values($1,$2,$2,$3,$4,'2026-10-01',case when $5 then '2026-10-02'::timestamptz end,case when $6 then now() end)",
        [survey, owner.id, participant, site, ended, archived],
      );
      await db.query(
        "insert into public.observations(id,owner_id,observer_id,creator_participant_id,survey_id,current_vernacular_name,notes,archived_at) values($1,$2,$2,$3,$4,'G0 retained observation','G0 retained scientific note',case when $5 then now() end)",
        [observation, owner.id, participant, survey, archived],
      );
      await db.query(
        "insert into public.v1_archive_state_events(entity_kind,survey_id,observation_id,old_archived_at,new_archived_at,changed_by,reason,request_id) values('observation',$1,$2,null,now(),$3,'G0 retained archive history',$4)",
        [survey, observation, owner.id, randomUUID()],
      );
      await db.query(
        "insert into public.observation_time_change_events(owner_id,observation_id,old_observed_at,new_observed_at,old_source,new_source,changed_by,reason) values($1,$2,'2026-10-01','2026-10-02','manual','manual',$1,'G0 retained time history')",
        [owner.id, observation],
      );
      await db.query(
        "insert into public.place_change_events(owner_id,entity_type,survey_id,new_site_id,changed_by,reason) values($1,'survey',$2,$3,$1,'G0 retained survey place history')",
        [owner.id, survey, site],
      );
      if (ended)
        await db.query(
          "insert into public.survey_time_change_events(survey_id,old_started_at,new_started_at,old_ended_at,new_ended_at,changed_by,actor_participant_id,actor_binding_id,reason,request_id,outside_observation_count,conflict_confirmation_required,review_receipt) values($1,'2026-09-30','2026-10-01','2026-10-01','2026-10-02',$2,$3,$4,'G0 retained survey time history',$5,0,false,$6)",
          [survey, owner.id, participant, identity.binding_id, randomUUID(), "a".repeat(64)],
        );
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally {
      db.release();
    }
    await login(page, owner.email);
    const signing: string[] = [];
    page.on("request", (request) => {
      if (/\/storage\/v1\/object\/sign/.test(request.url())) signing.push(request.url());
    });
    await page
      .context()
      .addCookies([
        { name: "satoyama-photo-display", value: "all", url: new URL(page.url()).origin },
      ]);
    // Enter from the visible Home Survey list; archived discovery goes through Site.
    await page
      .getByRole("link", { name: /G0 retained field/ })
      .last()
      .click();
    await page.locator(`a[href="/surveys/${survey}"]`).click();
    await expect(page.getByText(/移行準備中のため参照専用/).first()).toBeVisible();
    await expect(page.getByTestId("save-observation")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "調査を終了", exact: true })).toHaveCount(0);
    if (scenario === "site") {
      await page.goto(`/sites/${site}`);
      await expect(page.getByRole("button", { name: "調査を開始", exact: true })).toHaveCount(0);
      await expect(page.getByText(/名前・説明は参照専用/)).toBeVisible();
      await expect(page.locator(`a[href="/sites/${site}/edit"]`)).toHaveCount(0);
      await page.goto(`/sites/${site}/edit`);
      await expect(page.getByText(/名前・説明は参照専用/)).toBeVisible();
      await expect(page.getByRole("button", { name: "変更を保存" })).toHaveCount(0);
      await page.goto(`/sites/${site}`);
      await page.locator("summary").filter({ hasText: "地点を追加" }).click();
      await page.getByLabel("地点名").fill("G0 permitted additional location");
      await page.getByRole("button", { name: "地点を追加", exact: true }).click();
      await expect(
        page.locator("li span").getByText("G0 permitted additional location", { exact: true }),
      ).toBeVisible();
    } else if (scenario === "time") {
      await page.getByRole("link", { name: "調査日時の訂正履歴" }).click();
      await expect(
        page.getByRole("heading", { name: "調査日時の訂正履歴", exact: true, level: 1 }),
      ).toBeVisible();
      await expect(page.getByText("G0 retained survey time history")).toBeVisible();
      await expect(page.getByRole("button", { name: /確認|保存/ })).toHaveCount(0);
    } else {
      if (scenario === "correction") {
        await page.getByRole("link", { name: "場所の訂正履歴" }).click();
        await page.goto(`/surveys/${survey}/place?corrected=1`);
        await expect(page.getByText("場所の訂正を記録しました。", { exact: true })).toHaveCount(0);
        await expect(page.getByText("G0 retained survey place history")).toBeVisible();
        await expect(page.getByRole("button", { name: /訂正/ })).toHaveCount(0);
        await page.goto(`/surveys/${survey}`);
      }
      await page.getByRole("link", { name: /G0 retained observation/ }).click();
      if (scenario === "correction") {
        await page.goto(`/observations/${observation}/edit?survey_corrected=1`);
        await expect(
          page.getByText("所属調査を訂正し、履歴に記録しました。", { exact: true }),
        ).toHaveCount(0);
      }
      await expect(page.getByText("G0 retained scientific note")).toBeVisible();
      await expect(page.getByText(/G0 retained time history/)).toBeVisible();
      await expect(page.getByText(/G0 retained archive history/)).toBeVisible();
      await expect(page.locator("input[type=file]")).toHaveCount(0);
      await expect(page.getByRole("button", { name: /復元|アーカイブ|保存/ })).toHaveCount(0);
      await expect(page.getByText(/旧写真の表示は一時停止/).first()).toBeVisible();
    }
    expect(signing).toEqual([]);
  });
}
