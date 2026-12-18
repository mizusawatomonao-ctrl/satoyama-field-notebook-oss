import Link from "next/link";
import { upperCleanupEnabled } from "@/lib/test-delete/features";
import { UpperCleanupRecovery, UpperProgramCleanup } from "@/components/field/upper-cleanup";
import { verifySession } from "@/lib/auth/dal";
import { ProgramNameForm } from "@/components/field/program-name-form";
import {
  listActiveLeaderProgramsSafe,
  listLeaderProgramsForSessionManagementSafe,
  listOfficialSessionsForManagementSafe,
  listProgramNamesForAdministration,
} from "@/lib/field/session-management";
import { ManagementSessionIdentity } from "@/components/field/management-session-identity";
import { Card, EmptyState, Page, PageHeader, secondaryButtonClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function ManagementSessionsPage() {
  const { supabase } = await verifySession();
  const [programs, creationPrograms, administrablePrograms] = await Promise.all([
    listLeaderProgramsForSessionManagementSafe(supabase),
    listActiveLeaderProgramsSafe(supabase),
    listProgramNamesForAdministration(supabase),
  ]);
  const groups = programs
    ? await Promise.all(
        programs.map(async (program) => ({
          program,
          sessions: await listOfficialSessionsForManagementSafe(supabase, program.program_id),
        })),
      )
    : null;
  // A failed fresh call is terminal; do not render previously discovered labels.
  const available = groups && groups.every((group) => group.sessions !== null);

  return (
    <Page>
      <PageHeader title="公式セッション管理" back={{ href: "/", label: "ホーム" }} />
      <p className="text-sm opacity-70">Program ごとの公式セッションの管理情報を閲覧できます。</p>
      {creationPrograms && creationPrograms.length > 0 ? (
        <Link href="/management/sessions/new" prefetch={false} className={secondaryButtonClass}>
          新しい公式セッションを開始
        </Link>
      ) : null}
      {upperCleanupEnabled() ? <UpperProgramCleanup /> : null}
      <UpperCleanupRecovery group="management" />
      {administrablePrograms && administrablePrograms.length > 0 && (
        <Card title="Program名を編集">
          {administrablePrograms.map((program) => (
            <details key={program.id} className="space-y-2">
              <summary>{program.name}</summary>
              <ProgramNameForm key={program.name} program={program} />
            </details>
          ))}
        </Card>
      )}
      {!available ? (
        <EmptyState>管理情報を利用できません。</EmptyState>
      ) : groups.length === 0 ? (
        <EmptyState>管理できる公式セッションはありません。</EmptyState>
      ) : (
        groups.map(({ program, sessions }) => (
          <Card key={program.program_id} title={program.name}>
            <p className="mb-3 text-sm opacity-70">
              {program.state === "archived" ? "アーカイブ済み Program" : "有効な Program"}
            </p>
            {sessions && sessions.length > 0 ? (
              <ul className="divide-y divide-current/10">
                {sessions.map((session) => (
                  <li key={session.survey_id} className="space-y-3 py-4">
                    <ManagementSessionIdentity session={session} />
                    <Link
                      href={`/management/sessions/${session.survey_id}`}
                      prefetch={false}
                      className={secondaryButtonClass}
                    >
                      管理情報を開く
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState>管理できる公式セッションはありません。</EmptyState>
            )}
          </Card>
        ))
      )}
    </Page>
  );
}
