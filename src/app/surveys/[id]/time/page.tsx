import { randomUUID } from "node:crypto";
import { V1_READ_ONLY_MESSAGE } from "@/lib/field/v1-read-only";
import { notFound } from "next/navigation";
import { z } from "zod";
import { verifySession } from "@/lib/auth/dal";
import { eligibleSurveyTimeOwner, readSurveyTime, surveyTimeActor } from "@/lib/field/survey-time";
import { SURVEY_TIME_SUCCESS } from "@/lib/field/survey-time-contract";
import { isValidTimeZone, formatInstant } from "@/lib/time/zoned";
import { SurveyTimeForm } from "@/components/field/survey-time-form";
import { Card, Page, PageHeader, FormError } from "@/components/ui";

export default async function SurveyTimePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ corrected?: string | string[] }>;
}) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const { corrected } = await searchParams;
  const { user, supabase } = await verifySession();
  const [survey, identity] = await Promise.all([
    readSurveyTime(supabase, id),
    surveyTimeActor(supabase, user),
  ]);
  if (!survey || !identity || !eligibleSurveyTimeOwner(user.id, identity.actor, survey)) notFound();
  const validZone = isValidTimeZone(survey.time_zone);
  const canCorrect = false;
  const { data: events, error: historyError } = await supabase
    .from("survey_time_change_events")
    .select(
      "id, changed_at, changed_by, old_started_at, new_started_at, old_ended_at, new_ended_at, reason, outside_observation_count, conflict_confirmation_required",
    )
    .eq("survey_id", id)
    .order("changed_at", { ascending: false })
    .order("id", { ascending: false });
  // Query parameters only identify an event; current RLS-readable target history
  // must prove it exists before acknowledging a correction (including exact replay).
  const correctedEvent = z.uuid().safeParse(corrected);
  const correctionConfirmed =
    !historyError &&
    correctedEvent.success &&
    events?.some((event) => event.id === correctedEvent.data);
  const actorIds = [...new Set((events ?? []).map((event) => event.changed_by))];
  const { data: profiles } = actorIds.length
    ? await supabase.from("profiles").select("id, display_name").in("id", actorIds)
    : { data: [] };
  const names = new Map((profiles ?? []).map((profile) => [profile.id, profile.display_name]));
  return (
    <Page>
      <PageHeader
        title="調査日時の訂正履歴"
        back={{ href: `/surveys/${id}`, label: "調査に戻る" }}
      />
      <p role="status">{V1_READ_ONLY_MESSAGE}</p>
      {correctionConfirmed ? <p role="status">{SURVEY_TIME_SUCCESS}</p> : null}
      {survey.ended_at && validZone ? (
        <Card>
          <SurveyTimeForm
            key={identity.context}
            surveyId={id}
            startedAt={survey.started_at}
            endedAt={survey.ended_at}
            timeZone={survey.time_zone}
            context={identity.context}
            canCorrect={canCorrect}
            requestId={randomUUID()}
          />
        </Card>
      ) : (
        <p>この調査の日時訂正は利用できません。終了状態とタイムゾーンを確認してください。</p>
      )}
      <Card title="調査日時の訂正履歴">
        {historyError ? (
          <FormError message="訂正履歴を取得できませんでした。ページを再読み込みしてください。" />
        ) : !validZone ? (
          <p>タイムゾーンが不正なため履歴の日時を表示できません。</p>
        ) : events?.length ? (
          <ul className="divide-y divide-current/10 text-sm" data-testid="survey-time-history">
            {events.map((event) => (
              <li key={event.id} className="space-y-1 py-3">
                <p className="text-xs opacity-70">
                  {formatInstant(event.changed_at, survey.time_zone, true, true)} ・{" "}
                  {names.get(event.changed_by) ?? "（他のユーザー）"}
                </p>
                <p>
                  開始日時: {formatInstant(event.old_started_at, survey.time_zone, false, true)} →{" "}
                  {formatInstant(event.new_started_at, survey.time_zone, false, true)}
                </p>
                <p>
                  終了日時: {formatInstant(event.old_ended_at, survey.time_zone, false, true)} →{" "}
                  {formatInstant(event.new_ended_at, survey.time_zone, false, true)}
                </p>
                <p className="whitespace-pre-wrap break-words">理由: {event.reason}</p>
                <p>
                  範囲外の観察: {event.outside_observation_count}件 ・ 範囲外確認:{" "}
                  {event.conflict_confirmation_required ? "あり" : "不要"}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm opacity-70">調査日時の訂正履歴はありません。</p>
        )}
      </Card>
    </Page>
  );
}
