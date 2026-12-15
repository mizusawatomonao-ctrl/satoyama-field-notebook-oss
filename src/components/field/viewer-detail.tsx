import "server-only";
import Link from "next/link";
import type {
  ObservationViewer,
  SessionViewer,
  ViewerObservation,
  ViewerSession,
} from "@/lib/field/session-viewer-contract";
import {
  participantIdentificationLabel,
  viewerCountText,
  viewerPlaceLabel,
} from "@/lib/field/viewer-presentation";
import { OBSERVED_AT_SOURCE_LABELS, PRESENCE_LABELS } from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";
import { ViewerChangeHistory } from "@/components/place/viewer-change-history";
import { QueuePanel } from "@/components/queue/queue-panel";
import { Card, EmptyState, Page, PageHeader } from "@/components/ui";

const STATE_LABELS = {
  open: "調査（進行中）",
  ended: "調査（終了）",
  archived: "調査（アーカイブ済み）",
};
function ParticipantProvenance() {
  return (
    <p className="text-xs opacity-70">
      生物名と同定状態は参加者が入力した記録です。科学的な確認・採用・提出可否を示すものではありません。
    </p>
  );
}
function SessionFacts({ session }: { session: ViewerSession }) {
  return (
    <p className="text-sm opacity-80">
      開始: {formatInstant(session.started_at, session.time_zone)}
      {session.ended_at ? (
        <>
          <br />
          記録受付終了: {formatInstant(session.ended_at, session.time_zone)}
        </>
      ) : null}
      {session.field_end ? (
        <>
          <br />
          現地終了時刻:{" "}
          {session.field_end.mode === "known"
            ? formatInstant(session.field_end.at, session.time_zone)
            : "不明"}
        </>
      ) : null}
      <br />
      {viewerPlaceLabel(session.place)}
      {session.weather ? ` ・ ${session.weather}` : ""}
      {session.air_temperature_c !== null ? ` ・ ${session.air_temperature_c}℃` : ""}
    </p>
  );
}
function ObservationFacts({
  observation,
  timeZone,
}: {
  observation: ViewerObservation;
  timeZone: string;
}) {
  return (
    <>
      <p>
        {observation.current_vernacular_name ||
          observation.current_scientific_name ||
          "（名前未記入）"}
      </p>
      {observation.current_scientific_name && observation.current_vernacular_name ? (
        <p>{observation.current_scientific_name}</p>
      ) : null}
      <p className="text-xs opacity-70">
        {formatInstant(observation.observed_at, timeZone)}（
        {OBSERVED_AT_SOURCE_LABELS[observation.observed_at_source]}）
        <br />
        {viewerPlaceLabel(observation.place)}
        {observation.taxonomic_group ? ` ・ ${observation.taxonomic_group}` : ""}
        <br />
        {PRESENCE_LABELS[observation.presence]} ・ {viewerCountText(observation)}
        <br />
        {participantIdentificationLabel(observation.participant_entered_identification_status)}
      </p>
    </>
  );
}

export function ViewerSessionDetail({ payload }: { payload: SessionViewer }) {
  const { session } = payload;
  return (
    <Page>
      <PageHeader
        title={session.place.field_name}
        eyebrow={STATE_LABELS[session.state]}
        back={{ href: "/", label: "ホーム" }}
      />
      <SessionFacts session={session} />
      <ParticipantProvenance />
      {/* Only device-local pending records; no server media IDs or evidence state. */}
      <QueuePanel surveyId={session.survey_id} readOnly />
      <Card title={`観察（${payload.observations.length} 件）`}>
        {payload.observations.length ? (
          <ul className="divide-y divide-current/10">
            {payload.observations.map((observation) => (
              <li key={observation.observation_id} className="py-3">
                <Link href={`/observations/${observation.observation_id}/edit`} className="block">
                  <ObservationFacts observation={observation} timeZone={session.time_zone} />
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState>観察はまだありません。</EmptyState>
        )}
      </Card>
      <Card title="訂正履歴（場所・日時）">
        <ViewerChangeHistory
          placeEvents={payload.place_history}
          timeEvents={payload.time_history}
          timeZone={session.time_zone}
        />
      </Card>
    </Page>
  );
}

export function ViewerObservationDetail({ payload }: { payload: ObservationViewer }) {
  return (
    <Page>
      <PageHeader
        title="観察"
        back={{ href: `/surveys/${payload.session.survey_id}`, label: "調査に戻る" }}
      />
      <ParticipantProvenance />
      <Card title="観察記録（参加者入力）">
        <ObservationFacts observation={payload.observation} timeZone={payload.session.time_zone} />
      </Card>
      <Card title="訂正履歴（場所・日時）">
        <ViewerChangeHistory
          placeEvents={payload.place_history}
          timeEvents={payload.time_history}
          timeZone={payload.session.time_zone}
        />
      </Card>
    </Page>
  );
}
