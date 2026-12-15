import { notFound } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import {
  getOfficialSessionManagementContext,
  getOfficialSessionRosterSafe,
} from "@/lib/field/session-management";
import { OfficialSessionParticipants } from "@/components/field/official-session-participants";
import { ManagementSessionIdentity } from "@/components/field/management-session-identity";
import { Card, Page, PageHeader } from "@/components/ui";
import { OfficialSessionCreated } from "@/components/field/official-session-created";
import { OfficialSessionLifecycleRecovery } from "@/components/field/official-session-lifecycle-form";

export const dynamic = "force-dynamic";

export default async function ManagementSessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ created?: string }>;
}) {
  const { id } = await params;
  const { supabase } = await verifySession();
  const session = await getOfficialSessionManagementContext(supabase, id);
  if (!session) notFound();
  const created = (await searchParams)?.created === "1";
  const roster = await getOfficialSessionRosterSafe(supabase, session.survey_id);

  return (
    <Page>
      <PageHeader
        title="公式セッション管理情報"
        back={{ href: "/management/sessions", label: "公式セッション管理" }}
      />
      <Card title="セッションの識別情報">
        <ManagementSessionIdentity session={session} />
      </Card>
      {created ? <OfficialSessionCreated surveyId={session.survey_id} /> : null}
      {session.ended_at ? <OfficialSessionLifecycleRecovery surveyId={session.survey_id} /> : null}
      {session.state === "open" ? (
        <a className="block text-accent" href={`/management/sessions/${session.survey_id}/end`}>
          公式セッションの記録受付を終了
        </a>
      ) : session.ended_at !== null ? (
        <a
          className="block text-accent"
          href={`/management/sessions/${session.survey_id}/field-end`}
        >
          現地終了時刻を訂正
        </a>
      ) : null}
      <OfficialSessionParticipants
        surveyId={session.survey_id}
        state={session.state}
        timeZone={session.time_zone}
        roster={roster?.time_zone === session.time_zone ? roster : null}
      />
    </Page>
  );
}
