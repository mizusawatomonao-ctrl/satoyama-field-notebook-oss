import { notFound } from "next/navigation";
import { LocalPhotoRescueScreen } from "@/components/media/local-photo-rescue";

export const dynamic = "force-dynamic";

export default function LocalPhotosDevelopmentPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4">
      <h1>写真のローカル保全（開発専用）</h1>
      <LocalPhotoRescueScreen />
    </main>
  );
}
