import { notFound } from "next/navigation";
import Link from "next/link";
import { verifySession } from "@/lib/auth/dal";
import { testDeleteUiEnabled, observationDeleteEnabled } from "@/lib/test-delete/features";
import { OwnerObservationSearch } from "@/components/field/owner-observation-search";
import { Page } from "@/components/ui";
export const dynamic = "force-dynamic";
export default async function TestRecordsPage() {
  if (!testDeleteUiEnabled()) notFound();
  const { user } = await verifySession();
  if (user.is_anonymous !== false) notFound();
  return (
    <Page>
      <Link href="/">ホームへ</Link>
      <h1 className="text-xl font-semibold">自分の観察記録</h1>
      <OwnerObservationSearch withAttachments={observationDeleteEnabled()} />
    </Page>
  );
}
