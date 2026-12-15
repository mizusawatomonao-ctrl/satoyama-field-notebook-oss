import { createUploadIdentityVerifier } from "@/lib/media/native-v2/identity";
import { createUploadDb, uploadDbConfig } from "@/lib/media/native-v2/db";
import { nativeUpload, uploadRefusal } from "@/lib/media/native-v2/protocol";
import { createOriginalVerifier } from "@/lib/media/native-v2/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request) {
  const historicalOnly =
    process.env.NATIVE_MEDIA_UPLOAD_ENABLED !== "true" ||
    process.env.V2_PREVIEW_ONLY_ENABLED === "true";
  if (
    historicalOnly &&
    process.env.V2_PREVIEW_ONLY_ENABLED !== "true" &&
    process.env.NATIVE_MEDIA_RECONCILE_ENABLED !== "true"
  )
    return uploadRefusal();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishable = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const storage = process.env.NATIVE_MEDIA_UPLOAD_STORAGE_KEY;
  if (!url || !publishable || !storage || !process.env.NATIVE_MEDIA_UPLOAD_DATABASE_URL)
    return uploadRefusal(503);
  try {
    return await nativeUpload(request, {
      verify: createUploadIdentityVerifier(url, publishable),
      historicalOnly,
      resumeEnabled: !historicalOnly && process.env.NATIVE_MEDIA_RESUME_ENABLED === "true",
      db: createUploadDb(uploadDbConfig(), historicalOnly),
      original: createOriginalVerifier(url, storage),
    });
  } catch {
    return uploadRefusal(503);
  }
}
