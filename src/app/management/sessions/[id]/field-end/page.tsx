import { notFound } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { getOfficialSessionManagementContext } from "@/lib/field/session-management";
import { ManagementSessionIdentity } from "@/components/field/management-session-identity";
import { OfficialSessionLifecycleForm } from "@/components/field/official-session-lifecycle-form";
import { Card, Page, PageHeader } from "@/components/ui";

export const dynamic = "force-dynamic";
export default async function FieldEndPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { supabase } = await verifySession();
  const session = await getOfficialSessionManagementContext(supabase, id);
  if (!session) notFound();
  const { survey_id, started_at, ended_at, field_end, field_end_version, state, time_zone } =
    session;
  return (
    <Page>
      <PageHeader
        title="現地終了時刻を訂正"
        back={{ href: `/management/sessions/${survey_id}`, label: "公式セッション管理情報" }}
      />
      <OfficialSessionLifecycleForm
        kind="correct"
        context={{
          survey_id,
          started_at,
          ended_at,
          field_end,
          field_end_version,
          state,
          time_zone,
        }}
      >
        <Card title="訂正するセッションの識別情報">
          <ManagementSessionIdentity session={session} />
        </Card>
      </OfficialSessionLifecycleForm>
    </Page>
  );
}
