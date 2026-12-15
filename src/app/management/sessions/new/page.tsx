import { verifySession } from "@/lib/auth/dal";
import { listActiveLeaderProgramsSafe } from "@/lib/field/session-management";
import {
  listOfficialCreationSites,
  getOfficialCreationLocations,
} from "@/lib/field/official-session-create";
import { OfficialSessionCreateForm } from "@/components/field/official-session-create-form";
import { Page, PageHeader, EmptyState } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function NewOfficialSessionPage({
  searchParams,
}: {
  searchParams: Promise<{ site?: string; program?: string }>;
}) {
  const { supabase } = await verifySession();
  const programs = await listActiveLeaderProgramsSafe(supabase);
  const query = await searchParams;
  // A Site role never unlocks Program discovery. Do not disclose Sites to a
  // non-leader merely because they followed the creation URL.
  const sites = programs && programs.length > 0 ? await listOfficialCreationSites(supabase) : null;
  const selected = sites?.find((s) => s.id === query.site);
  const locations = selected ? await getOfficialCreationLocations(supabase, selected.id) : null;
  return (
    <Page>
      <PageHeader
        title="公式セッションを開始"
        back={{ href: "/management/sessions", label: "公式セッション管理" }}
      />
      <p className="text-sm opacity-70">
        有効な Program と、独立した権限のあるサイトで、公式セッションを開始します。
      </p>
      {!programs?.length ? (
        <EmptyState>作成できる有効な Program はありません。</EmptyState>
      ) : !sites?.length ? (
        <EmptyState>作成に利用できるサイトがありません。</EmptyState>
      ) : selected && locations === null ? (
        <EmptyState>このサイトの地点情報を利用できません。</EmptyState>
      ) : (
        <OfficialSessionCreateForm
          programs={programs}
          sites={sites}
          siteId={selected?.id ?? ""}
          locations={locations}
          programId={
            programs.find((p) => p.program_id === query.program)?.program_id ??
            programs[0].program_id
          }
        />
      )}
    </Page>
  );
}
