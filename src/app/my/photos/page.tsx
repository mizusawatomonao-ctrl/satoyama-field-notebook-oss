import Link from "next/link";
import { notFound } from "next/navigation";
import { LocalPhotoRescueScreen } from "@/components/media/local-photo-rescue";
import { canUsePhotoCustodyTrial } from "@/lib/photo-custody/trial-access";
import { Page, secondaryButtonClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function MyPhotosPage() {
  if (!(await canUsePhotoCustodyTrial())) notFound();
  return (
    <Page>
      <Link href="/" prefetch={false} className={secondaryButtonClass}>
        ホームへ戻る
      </Link>
      <h1 className="text-xl font-semibold">写真を保管する</h1>
      <LocalPhotoRescueScreen />
    </Page>
  );
}
