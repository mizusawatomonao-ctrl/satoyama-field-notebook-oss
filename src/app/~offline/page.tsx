import Link from "next/link";
import { Page, PageHeader } from "@/components/ui";

/** Shown by the service worker when a page is requested offline and is not cached. */
export default function OfflinePage() {
  return (
    <Page>
      <PageHeader title="オフラインです" />
      <p className="text-sm opacity-80">
        このページはまだ端末に保存されていません。通信が回復してから開き直してください。
        既に開いたことのある調査ページは、オフラインでも開けます。保存した観察と添付は端末内に残り、
        通信回復後に自動で送信されます。
      </p>
      <Link href="/" className="text-accent">
        ← ホームへ
      </Link>
    </Page>
  );
}
