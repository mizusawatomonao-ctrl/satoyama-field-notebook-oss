"use client";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { ensureCurrent } from "@/lib/original-vault/vault";
import { assertBindingWritable } from "@/lib/custody/protection";

import {
  getQueueDb,
  namespacedRecordId,
  namespaceColumns,
  sameNamespace,
  type ActiveNamespace,
  type TusResumeRecord,
} from "@/lib/queue/db";

export interface TusPreviousUpload {
  size: number | null;
  metadata: Record<string, string>;
  creationTime: string;
  urlStorageKey: string;
  uploadUrl: string | null;
  parallelUploadUrls: string[] | null;
}

/** Dexie-backed TUS URL storage scoped to one immutable auth context. */
export class NamespacedTusUrlStorage {
  constructor(
    private readonly namespace: ActiveNamespace,
    private readonly localId: string,
    private readonly token: ContextToken | null = installationRuntime.capture(namespace),
  ) {}

  /** No nested Web Lock: the upload owns the shared dispatch lock. Late SDK
   * callbacks still have to pass their issuing generation and the durable seal
   * inside the same serializable IDB transaction as the resume-state access. */
  private async access<T>(mode: "r" | "rw", action: () => Promise<T>): Promise<T> {
    if (!this.token || !(await installationRuntime.waitForCurrent(this.token)))
      throw new Error("tus_context_changed");
    const token = this.token;
    const db = getQueueDb(this.namespace);
    const result = await db.transaction(
      mode,
      [db.tus_resume, db.custody_switch_seals],
      async (tx) => {
        ensureCurrent(this.namespace, token);
        const unregister = installationRuntime.registerAbort(token, () => tx.abort());
        try {
          await assertBindingWritable(db, this.namespace);
          const value = await action();
          ensureCurrent(this.namespace, token);
          return value;
        } finally {
          unregister();
        }
      },
    );
    ensureCurrent(this.namespace, token);
    return result;
  }

  async findAllUploads(): Promise<TusPreviousUpload[]> {
    return this.access("r", async () => {
      const db = getQueueDb(this.namespace);
      const rows = await db.tus_resume
        .where("[installation_id+auth_context_id+participant_id+local_id]")
        .equals([
          this.namespace.installation_id,
          this.namespace.auth_context_id,
          this.namespace.participant_id,
          this.localId,
        ])
        .toArray();
      return rows.map(toPreviousUpload);
    });
  }

  async findUploadsByFingerprint(fingerprint: string): Promise<TusPreviousUpload[]> {
    return this.access("r", async () => {
      const db = getQueueDb(this.namespace);
      const rows = await db.tus_resume
        .where("[installation_id+auth_context_id+participant_id+fingerprint]")
        .equals([
          this.namespace.installation_id,
          this.namespace.auth_context_id,
          this.namespace.participant_id,
          fingerprint,
        ])
        .toArray();
      return rows.map(toPreviousUpload);
    });
  }

  async removeUpload(urlStorageKey: string): Promise<void> {
    return this.access("rw", async () => {
      const db = getQueueDb(this.namespace);
      await db.transaction("rw", db.tus_resume, async () => {
        const row = await db.tus_resume.get(urlStorageKey);
        if (row && sameNamespace(row, this.namespace)) await db.tus_resume.delete(urlStorageKey);
      });
    });
  }

  async addUpload(
    fingerprint: string,
    upload: Omit<TusPreviousUpload, "urlStorageKey">,
  ): Promise<string> {
    return this.access("rw", async () => {
      const db = getQueueDb(this.namespace);
      const id = namespacedRecordId(this.namespace, `tus-${crypto.randomUUID()}`);
      const now = Date.now();
      const record: TusResumeRecord = {
        ...namespaceColumns(this.namespace),
        id,
        fingerprint,
        local_id: this.localId,
        upload: {
          size: upload.size,
          metadata: upload.metadata,
          creationTime: upload.creationTime,
          uploadUrl: upload.uploadUrl,
          parallelUploadUrls: upload.parallelUploadUrls,
        },
        created_at: now,
        updated_at: now,
      };
      await db.tus_resume.add(record);
      return id;
    });
  }
}

function toPreviousUpload(row: TusResumeRecord): TusPreviousUpload {
  return { ...row.upload, urlStorageKey: row.id };
}

export function tusFingerprint(
  namespace: ActiveNamespace,
  mediaReservationId: string,
  endpointVersion: string,
  bucket: string,
  path: string,
  size: number,
): string {
  return [
    "satoyama-tus-v2",
    namespace.installation_id,
    namespace.auth_context_id,
    namespace.participant_id,
    mediaReservationId,
    endpointVersion,
    bucket,
    path,
    String(size),
  ].join(":");
}
