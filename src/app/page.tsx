import Link from "next/link";
import { listSites } from "@/lib/field/site-access";
import { listHomeSessions, type HomeSession } from "@/lib/field/session-route-access";
import {
  listActiveLeaderProgramsSafe,
  listLeaderProgramsForSessionManagementSafe,
} from "@/lib/field/session-management";
import { getCurrentProfile, verifySession } from "@/lib/auth/dal";
import { LogoutGuard } from "@/components/auth/logout-guard";
import { canUsePhotoCustodyTrial } from "@/lib/photo-custody/trial-access";
import { vaultFirstCaptureEnabled } from "@/lib/local-drafts/v2-features";
import { CapturedRecords } from "@/components/field/captured-records";
import { LocalObservationDiagnosticsPanel } from "@/components/field/local-observation-diagnostics";
import { formatInstant } from "@/lib/time/zoned";
import { Card, EmptyState, Page, buttonClass, secondaryButtonClass } from "@/components/ui";
import { testDeleteUiEnabled } from "@/lib/test-delete/features";
import { ownerOriginalCustodyEnabled } from "@/lib/media/native-v2/features";
import { canUseLocalOriginalCustody } from "@/lib/original-vault/custody-features";

function SessionLinks({ sessions }: { sessions: HomeSession[] }) {
  return (
    <ul className="divide-y divide-current/10">
      {sessions.map((session) => (
        <li key={session.survey_id}>
          <Link
            href={`/surveys/${session.survey_id}`}
            className="flex items-center justify-between py-3"
          >
            <span>
              <span className="block text-base">{session.field_name}</span>
              <span className="block text-xs opacity-60">
                {formatInstant(session.started_at, session.time_zone, false)} 開始
                {session.state === "archived"
                  ? " ・ アーカイブ済み"
                  : session.state === "ended"
                    ? " ・ 終了"
                    : ""}
              </span>
            </span>
            <span className="text-sm text-accent">
              {session.state === "open" ? "続ける →" : "閲覧する →"}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export default async function HomePage() {
  const { user, supabase } = await verifySession();
  const profile = await getCurrentProfile();
  const photoCustodyTrial = await canUsePhotoCustodyTrial();
  const localCustody = user.is_anonymous === false && (await canUseLocalOriginalCustody());

  const sites = await listSites(supabase);
  const siteName = new Map((sites ?? []).map((s) => [s.id, s.name]));
  const sessions = await listHomeSessions(supabase, siteName);
  const [managementPrograms, creationPrograms] = await Promise.all([
    listLeaderProgramsForSessionManagementSafe(supabase),
    listActiveLeaderProgramsSafe(supabase),
  ]);
  const openSurveys = sessions.filter((session) => session.state === "open");
  const finishedSurveys = sessions.filter((session) => session.state !== "open");

  return (
    <Page>
      <header className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Satoyama Field Notebook</h1>
        <LogoutGuard />
      </header>
      {vaultFirstCaptureEnabled() ? (
        <CapturedRecords custodyAccount={localCustody ? user.id : undefined} />
      ) : null}
      {user.is_anonymous === false ? <LocalObservationDiagnosticsPanel /> : null}
      {user.is_anonymous === false && (ownerOriginalCustodyEnabled() || localCustody) ? (
        <Link href="/my/original-custody" prefetch={false} className={secondaryButtonClass}>
          原本の保全・容量管理
        </Link>
      ) : null}
      {testDeleteUiEnabled() && user.is_anonymous === false ? (
        <Card title="試験記録の整理">
          <Link href="/my/test-records" prefetch={false} className={secondaryButtonClass}>
            自分のテスト記録を整理
          </Link>
        </Card>
      ) : null}

      {photoCustodyTrial ? (
        <Card title="この端末の写真保全">
          <Link href="/my/photos" prefetch={false} className={secondaryButtonClass}>
            写真を保管する
          </Link>
          <p className="mt-2 text-sm opacity-70">
            写真のみの端末内保管・書き出し・安全なログアウト
          </p>
        </Card>
      ) : null}

      {(managementPrograms && managementPrograms.length > 0) ||
      (creationPrograms && creationPrograms.length > 0) ? (
        <Card title="公式セッション管理">
          <Link href="/management/sessions" prefetch={false} className={secondaryButtonClass}>
            公式セッションを管理
          </Link>
        </Card>
      ) : null}

      {openSurveys.length > 0 ? (
        <Card title="進行中の調査">
          <SessionLinks sessions={openSurveys} />
        </Card>
      ) : null}
      {finishedSurveys.length > 0 ? (
        <Card title="終了・アーカイブ済みの調査">
          <SessionLinks sessions={finishedSurveys} />
        </Card>
      ) : null}

      <Card title="サイト">
        {sites && sites.length > 0 ? (
          <ul className="divide-y divide-current/10">
            {sites.map((site) => (
              <li key={site.id}>
                <Link href={`/sites/${site.id}`} className="flex items-center justify-between py-3">
                  <span className="text-base">{site.name}</span>
                  <span className="text-sm text-accent">調査へ →</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState>まだサイトがありません。</EmptyState>
        )}
        <div className="mt-3">
          <Link
            href="/sites"
            className={sites && sites.length > 0 ? secondaryButtonClass : buttonClass}
          >
            サイトを管理・作成
          </Link>
        </div>
      </Card>

      <p className="text-xs opacity-60">
        {profile?.display_name || user.email} ・ 役割: {profile?.role ?? "不明"}
      </p>
    </Page>
  );
}
