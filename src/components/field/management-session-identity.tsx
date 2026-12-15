import "server-only";
import type { ManagedSessionSummary } from "@/lib/field/session-management-contract";
import { LOCATION_TYPE_LABELS } from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";

const stateLabels = { open: "進行中", ended: "終了", archived: "アーカイブ済み" };

/** Full canonical identity; place labels are display context, never authority. */
export function ManagementSessionIdentity({ session }: { session: ManagedSessionSummary }) {
  const location = session.place.location;
  return (
    <dl className="space-y-2 text-sm">
      <div>
        <dt className="opacity-60">セッションコード / Survey UUID</dt>
        <dd className="break-all font-mono">{session.survey_id}</dd>
      </div>
      <div>
        <dt className="opacity-60">Program</dt>
        <dd>{session.program_name}</dd>
        <dd className="break-all font-mono text-xs">{session.program_id}</dd>
      </div>
      <div>
        <dt className="opacity-60">フィールド</dt>
        <dd>{session.place.field_name}</dd>
      </div>
      <div>
        <dt className="opacity-60">設定地点</dt>
        <dd>
          {location ? (
            <>
              {location.name}
              {location.code !== null ? ` ・ ${location.code}` : ""}
              {location.location_type ? ` ・ ${LOCATION_TYPE_LABELS[location.location_type]}` : ""}
              {location.archived ? " ・ アーカイブ済み" : ""}
            </>
          ) : (
            "設定なし"
          )}
        </dd>
      </div>
      <div>
        <dt className="opacity-60">状態</dt>
        <dd>{stateLabels[session.state]}</dd>
      </div>
      <div>
        <dt className="opacity-60">開始</dt>
        <dd>{formatInstant(session.started_at, session.time_zone)}</dd>
      </div>
      {session.ended_at ? (
        <div>
          <dt className="opacity-60">記録受付終了</dt>
          <dd>{formatInstant(session.ended_at, session.time_zone)}</dd>
        </div>
      ) : null}
      {session.field_end ? (
        <div>
          <dt className="opacity-60">現地終了時刻</dt>
          <dd>
            {session.field_end.mode === "known"
              ? formatInstant(session.field_end.at, session.time_zone)
              : "不明"}
          </dd>
        </div>
      ) : null}
      <div>
        <dt className="opacity-60">タイムゾーン</dt>
        <dd>{session.time_zone}</dd>
      </div>
    </dl>
  );
}
