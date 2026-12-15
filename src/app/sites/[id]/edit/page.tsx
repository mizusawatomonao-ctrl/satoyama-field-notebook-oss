import { getSiteCatalog } from "@/lib/field/site-access";
import {
  hasVisibleV1SiteReference,
  SITE_EDIT_NOTICE,
  SITE_V1_REFERENCE_MESSAGE,
} from "@/lib/field/site-edit-access";
import { notFound } from "next/navigation";
import { z } from "zod";
import { verifySession } from "@/lib/auth/dal";
import { SiteEditForm } from "@/components/field/site-edit-form";
import { Card, Page, PageHeader } from "@/components/ui";

export default async function EditSitePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const { supabase } = await verifySession();
  const catalog = await getSiteCatalog(supabase, id);
  if (!catalog) notFound();
  const { site } = catalog;
  const protectedReference = await hasVisibleV1SiteReference(supabase, site.id);
  return (
    <Page>
      <PageHeader
        title={protectedReference ? "サイト（参照専用）" : "サイトを編集"}
        back={{ href: `/sites/${site.id}`, label: "サイト詳細に戻る" }}
      />
      {protectedReference ? (
        <p role="status">{SITE_V1_REFERENCE_MESSAGE}</p>
      ) : (
        <>
          <p role="status">{SITE_EDIT_NOTICE}</p>
          <Card>
            <SiteEditForm
              key={site.id}
              site={{ id: site.id, name: site.name, description: site.description }}
            />
          </Card>
          <p className="text-xs opacity-60">
            名前・説明の編集は履歴を残さない通常の更新です。調査の場所訂正は各調査画面から行い、理由付きで履歴に記録されます。
          </p>
        </>
      )}
    </Page>
  );
}
