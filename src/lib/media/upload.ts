"use client";

import { Upload } from "tus-js-client";
import { createClient } from "@/lib/supabase/client";
import { getPublicEnv } from "@/lib/env";
import { TUS_CHUNK_BYTES, uploadStrategyFor } from "./validate";
import { MediaSyncError, mediaDiagnostic } from "./sync-diagnostics";
import type { ActiveNamespace } from "@/lib/queue/db";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { NamespacedTusUrlStorage, tusFingerprint } from "./tus-storage";

export interface UploadTarget {
  bucket: string;
  path: string;
  mime: string;
}

/**
 * Upload one original object to the private bucket with the user's own
 * session (RLS on storage.objects applies). ≤ 6 MB: standard upload.
 * > 6 MB: TUS resumable upload in 6 MB chunks; the fingerprint is the object
 * key, so an interrupted upload resumes from the last accepted chunk even
 * after the app was killed and restarted. Both paths upsert, so a repeat of a
 * completed upload is harmless.
 */
export async function uploadOriginal(
  namespace: ActiveNamespace,
  token: ContextToken,
  localId: string,
  mediaReservationId: string,
  target: UploadTarget,
  blob: Blob,
  expectedSizeBytes: number,
  onProgress?: (sent: number, total: number) => void,
): Promise<void> {
  if (uploadStrategyFor(blob.size) === "direct") {
    try {
      // IndexedDB can restore a File whose size is intact but whose disk-backed
      // body cannot be serialized by WebKit's multipart network path. Read it
      // in the page and hand Storage a fresh in-memory Blob instead.
      let bytes: ArrayBuffer;
      try {
        bytes = await blob.arrayBuffer();
      } catch {
        throw new MediaSyncError(mediaDiagnostic("DIRECT_UPLOAD", undefined, "blob_read_failed"));
      }
      if (
        !Number.isSafeInteger(expectedSizeBytes) ||
        expectedSizeBytes <= 0 ||
        bytes.byteLength !== expectedSizeBytes ||
        bytes.byteLength !== blob.size
      ) {
        throw new MediaSyncError(mediaDiagnostic("DIRECT_UPLOAD", undefined, "blob_size_mismatch"));
      }
      if (!(await installationRuntime.waitForCurrent(token)))
        throw new MediaSyncError(mediaDiagnostic("DIRECT_UPLOAD", undefined, "permission_denied"));
      const uploadBlob = new Blob([bytes], { type: target.mime });
      const supabase = createClient();
      const { error } = await supabase.storage.from(target.bucket).upload(target.path, uploadBlob, {
        contentType: target.mime,
        upsert: true,
        cacheControl: "3600",
      });
      if (error) throw error;
      onProgress?.(blob.size, blob.size);
      return;
    } catch (error) {
      if (error instanceof MediaSyncError) throw error;
      throw new MediaSyncError(mediaDiagnostic("DIRECT_UPLOAD", error));
    }
  }
  await uploadResumable(namespace, token, localId, mediaReservationId, target, blob, onProgress);
}

/** Upload an immutable, deterministic derivative. Existing evidence is never overwritten. */
export async function uploadDerivative(target: UploadTarget, blob: Blob): Promise<void> {
  try {
    const supabase = createClient();
    const { error } = await supabase.storage.from(target.bucket).upload(target.path, blob, {
      contentType: target.mime,
      upsert: false,
      cacheControl: "31536000",
    });
    if (error) throw error;
  } catch (error) {
    throw new MediaSyncError(mediaDiagnostic("DERIVATIVE_UPLOAD", error));
  }
}

async function uploadResumable(
  namespace: ActiveNamespace,
  token: ContextToken,
  localId: string,
  mediaReservationId: string,
  target: UploadTarget,
  blob: Blob,
  onProgress?: (sent: number, total: number) => void,
): Promise<void> {
  let session;
  try {
    const supabase = createClient();
    const result = await supabase.auth.getSession();
    session = result.data.session;
    // Preserve the existing no-token failure condition (do not add a new auth gate).
    if (!session?.access_token) {
      throw new MediaSyncError(mediaDiagnostic("TUS_AUTH", result.error, "session_missing"));
    }
  } catch (error) {
    if (error instanceof MediaSyncError) throw error;
    throw new MediaSyncError(mediaDiagnostic("TUS_AUTH", error, "auth_error"));
  }
  try {
    if (!(await installationRuntime.waitForCurrent(token)))
      throw new MediaSyncError(mediaDiagnostic("TUS_UPLOAD", undefined, "permission_denied"));
    const env = getPublicEnv();
    const endpoint = `${env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/upload/resumable`;
    const fingerprint = tusFingerprint(
      namespace,
      mediaReservationId,
      "storage-v1-layout-v1",
      target.bucket,
      target.path,
      blob.size,
    );
    const urlStorage = new NamespacedTusUrlStorage(namespace, localId, token);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let unregisterAbort: () => void = () => undefined;
      const upload = new Upload(blob, {
        endpoint,
        retryDelays: [0, 1000, 3000, 5000],
        headers: {
          authorization: `Bearer ${session.access_token}`,
          apikey: env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
          "x-upsert": "true",
        },
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        chunkSize: TUS_CHUNK_BYTES,
        metadata: {
          bucketName: target.bucket,
          objectName: target.path,
          contentType: target.mime,
          cacheControl: "3600",
        },
        urlStorage,
        fingerprint: async () => fingerprint,
        onProgress: (sent, total) => {
          if (!settled && installationRuntime.isCurrent(token)) onProgress?.(sent, total);
        },
        onError: (error) => {
          if (settled) return;
          settled = true;
          unregisterAbort();
          reject(new MediaSyncError(mediaDiagnostic("TUS_UPLOAD", error)));
        },
        onSuccess: () => {
          if (settled) return;
          settled = true;
          unregisterAbort();
          resolve();
        },
      });
      unregisterAbort = installationRuntime.registerAbort(token, () => {
        if (settled) return;
        settled = true;
        unregisterAbort();
        // tus.abort() does not invoke onError. Settle our Promise as well so
        // Queue releases its shared lock and the exclusive switch can proceed.
        reject(new MediaSyncError(mediaDiagnostic("TUS_UPLOAD", undefined, "permission_denied")));
        void upload.abort(false).catch(() => undefined);
      });
      const start = async (previous: Awaited<ReturnType<Upload["findPreviousUploads"]>>) => {
        if (settled || !(await installationRuntime.waitForCurrent(token)) || settled) return;
        if (previous.length > 0) upload.resumeFromPreviousUpload(previous[0]);
        upload.start();
      };
      upload
        .findPreviousUploads()
        .then(start, () => start([]))
        .catch((error) => {
          if (settled) return;
          settled = true;
          unregisterAbort();
          reject(new MediaSyncError(mediaDiagnostic("TUS_UPLOAD", error)));
        });
    });
  } catch (error) {
    if (error instanceof MediaSyncError) throw error;
    throw new MediaSyncError(mediaDiagnostic("TUS_UPLOAD", error));
  }
}
