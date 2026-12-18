import Link from "next/link";
import { listSites } from "@/lib/field/site-access";
import { verifySession } from "@/lib/auth/dal";
import { SiteForm } from "@/components/field/site-form";
import { UpperCleanupRecovery } from "@/components/field/upper-cleanup";
import { Card, EmptyState, Page, PageHeader } from "@/components/ui";

export default async function SitesPage() {
  const { supabase } = await verifySession();
  const sites = await listSites(supabase);

  return (
    <Page>
      <PageHeader title="サイト" back={{ href: "/", label: "ホーム" }} />
      <UpperCleanupRecovery group="place" />
      <Card title="サイト一覧">
        {sites && sites.length > 0 ? (
          <ul className="divide-y divide-current/10">
            {sites.map((s) => (
              <li key={s.id}>
                <Link href={`/sites/${s.id}`} className="block py-3">
                  <span className="text-base">{s.name}</span>
                  {s.description ? (
                    <span className="block text-xs opacity-60">{s.description}</span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState>まだサイトがありません。下のフォームから作成してください。</EmptyState>
        )}
      </Card>
      <Card title="新しいサイト">
        <SiteForm />
      </Card>
    </Page>
  );
}
