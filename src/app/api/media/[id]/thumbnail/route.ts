import { refusal } from "@/lib/media/delivery/protocol";
import { createUploadDb, uploadDbConfig } from "@/lib/media/native-v2/db";
import { nativeThumbnailAllowed, nativeThumbnailConfigured } from "@/lib/media/native-v2/features";
import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import { createThumbnailStorage } from "@/lib/media/thumbnail/prepare";
import { ensureThumbnail } from "@/lib/media/thumbnail/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!nativeThumbnailConfigured()) return refusal();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishable = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const storage = process.env.NATIVE_MEDIA_UPLOAD_STORAGE_KEY;
  if (!url || !publishable || !storage || !process.env.NATIVE_MEDIA_UPLOAD_DATABASE_URL)
    return refusal(503);

  try {
    return await ensureThumbnail(request, (await context.params).id, {
      verify: createUploadIdentityVerifier(url, publishable),
      allowsAccount: nativeThumbnailAllowed,
      db: createUploadDb(uploadDbConfig()),
      storage: createThumbnailStorage(url, storage),
    });
  } catch {
    return refusal();
  }
}
