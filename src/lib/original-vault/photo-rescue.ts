"use client";

import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import {
  getPhotoState,
  journalPhotoExport,
  listUnlinkedOriginals,
  setPhotoIntent,
} from "@/lib/local-drafts/store";
import type { ActiveNamespace } from "@/lib/queue/db";
import { receiveCameraFile, saveCameraFile, type CameraFileHandle } from "./camera-intake";
import type { LocalOriginal, LocalOriginalId } from "./types";
import { ensureCurrent, getLocalOriginal, OriginalVaultError } from "./vault";

export interface RescuePhoto {
  original: LocalOriginal;
  state: Awaited<ReturnType<typeof getPhotoState>>;
}
interface RescueView {
  available: boolean;
  busy: boolean;
  pending: "saving" | "failed" | null;
  photos: RescuePhoto[];
  preview: { id: LocalOriginalId; url: string } | null;
  message: string;
}
const LOCKED: RescueView = Object.freeze({
  available: false,
  busy: false,
  pending: null,
  photos: [],
  preview: null,
  message: "本人の保管状況を安全に確認できるまで操作できません。",
});

/** One screen lifetime, one verified full binding/generation. No network dependencies. */
export class PhotoRescue {
  private readonly token: ContextToken | null;
  private view: RescueView = { ...LOCKED, available: true, message: "" };
  private handle: CameraFileHandle | null = null;
  private live = true;
  private running = false;
  private listeners = new Set<() => void>();
  private stopRuntime: (() => void) | null = null;
  private urls = new Map<string, ReturnType<typeof setTimeout> | null>();

  constructor(private readonly namespace: ActiveNamespace) {
    this.token = installationRuntime.capture(namespace);
  }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  getSnapshot = (): RescueView => (this.current() ? this.view : LOCKED);
  getServerSnapshot = (): RescueView => LOCKED;
  private current() {
    return this.live && this.token !== null && installationRuntime.isCurrent(this.token);
  }
  private assertCurrent() {
    if (!this.current()) throw new OriginalVaultError("NAMESPACE_UNAVAILABLE");
    ensureCurrent(this.namespace, this.token!);
  }
  private publish(patch: Partial<RescueView>) {
    this.view = { ...this.view, ...patch };
    for (const notify of this.listeners) notify();
  }
  start() {
    this.live = true;
    this.stopRuntime = installationRuntime.subscribe(() => {
      if (!this.current()) {
        this.revokeAll();
        this.view = { ...this.view, preview: null };
      }
      for (const notify of this.listeners) notify();
    });
    void this.refresh();
  }
  dispose() {
    this.live = false;
    this.stopRuntime?.();
    this.handle = null;
    this.revokeAll();
    this.listeners.clear();
  }
  private revoke(url: string) {
    const timer = this.urls.get(url);
    if (timer) clearTimeout(timer);
    if (this.urls.has(url)) URL.revokeObjectURL(url);
    this.urls.delete(url);
  }
  private revokeAll() {
    for (const url of this.urls.keys()) this.revoke(url);
  }
  private async run(action: () => Promise<void>) {
    if (this.running || !this.current()) return;
    this.running = true;
    this.publish({ busy: true, message: "" });
    try {
      await action();
    } catch (error) {
      if (this.current())
        this.publish({
          message:
            error instanceof OriginalVaultError && error.code === "CAPACITY"
              ? "容量不足です。原本未保存の場合は、この画面を閉じずに空き容量を確保して再試行してください。"
              : "処理結果を確認できませんでした。原本は削除していません。保存状況を読み直してください。",
        });
    } finally {
      this.running = false;
      this.publish({ busy: false });
      // A camera may return a File while a previously started list/read is busy.
      // Keep that receipt immediately, then save when the current action yields.
      if (this.handle && this.view.pending === "saving") {
        if (this.current()) void this.retry();
        else this.publish({ pending: "failed" });
      }
    }
  }
  private async readPhotos() {
    this.assertCurrent();
    const originals = await listUnlinkedOriginals(this.namespace);
    const photos: RescuePhoto[] = [];
    for (const original of originals) {
      const state = await getPhotoState(this.namespace, original.local_id);
      // Another tab may have selected the photo since enumeration.
      if (state.selection === "unlinked") photos.push({ original, state });
    }
    this.assertCurrent();
    this.publish({ photos });
  }
  refresh = () => this.run(() => this.readPhotos());

  /** Receipt and save attempt precede any preview/decoding. A pending File cannot be replaced. */
  receive = (file: File) => {
    if (this.handle || !this.current()) return Promise.resolve();
    try {
      this.handle = receiveCameraFile(this.namespace, file);
    } catch {
      this.publish({ message: "原本未保存：対応する写真Fileを受け取れませんでした。" });
      return Promise.resolve();
    }
    this.publish({ pending: "saving" });
    return this.running ? Promise.resolve() : this.retry();
  };
  retry = () => this.run(() => this.savePending());
  private async savePending() {
    if (!this.handle) return;
    this.publish({ pending: "saving" });
    try {
      await saveCameraFile(this.handle);
      this.assertCurrent();
    } catch (error) {
      this.publish({ pending: "failed" });
      throw error;
    }
    this.handle = null;
    this.publish({
      pending: null,
      message: "アプリ内保存済み。観察登録・サーバー送信はしていません。",
    });
    await this.readPhotos();
  }
  keepPhotoOnly = (photo: RescuePhoto) =>
    this.run(async () => {
      await setPhotoIntent(
        this.namespace,
        photo.original.local_id,
        "photo_only",
        photo.state.revision,
      );
      this.assertCurrent();
      await this.readPhotos();
    });
  open = (id: LocalOriginalId) =>
    this.run(async () => {
      this.closePreview();
      const saved = await getLocalOriginal(this.namespace, id);
      this.assertCurrent();
      if (!saved) throw new OriginalVaultError("READ_FAILED");
      const url = URL.createObjectURL(saved.blob);
      this.urls.set(url, null);
      this.publish({ preview: { id, url } });
    });
  closePreview = () => {
    if (this.view.preview) this.revoke(this.view.preview.url);
    this.publish({ preview: null });
  };
  exportPhoto = (id: LocalOriginalId) =>
    this.run(async () => {
      const operationId = crypto.randomUUID();
      // Durable pending evidence BEFORE invoking a browser handoff. Reload never retries it.
      await journalPhotoExport(this.namespace, id, operationId, "prepare");
      this.assertCurrent();
      const saved = await getLocalOriginal(this.namespace, id);
      this.assertCurrent();
      if (!saved) throw new OriginalVaultError("READ_FAILED");
      const url = URL.createObjectURL(saved.blob);
      this.urls.set(url, null);
      let requested = false;
      try {
        this.assertCurrent();
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = saved.original.original_filename || `photo-${id}`;
        anchor.click();
        requested = true;
        // Browser dispatch is not proof of destination persistence.
      } finally {
        if (this.urls.has(url))
          this.urls.set(
            url,
            setTimeout(() => this.revoke(url), 30_000),
          );
        await journalPhotoExport(
          this.namespace,
          id,
          operationId,
          requested ? "requested" : "failed",
        );
        this.assertCurrent();
        await this.readPhotos();
      }
    });
  confirmDestination = (id: LocalOriginalId, operationId: string) =>
    this.run(async () => {
      await journalPhotoExport(this.namespace, id, operationId, "user_confirmed");
      this.assertCurrent();
      await this.readPhotos();
    });
}
