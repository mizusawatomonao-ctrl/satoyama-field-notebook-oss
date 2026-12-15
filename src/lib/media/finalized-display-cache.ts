"use client";

import { installationRuntime, bindingKey, type ContextToken } from "@/lib/installation/runtime";
import {
  generateImageDerivatives,
  type GeneratedImageDerivative,
  type ImageDerivativeKind,
} from "./image-derivatives";
import { intentSchema, receiptSchema, type Intent, type Receipt } from "./native-v2/contract";
import { originalDigest } from "./native-v2/operation";

type Runtime = Pick<typeof installationRuntime, "isCurrent" | "waitForCurrent" | "subscribe">;
type Entry = {
  token: ContextToken;
  observationId: string;
  mediaId: string;
  revision: number;
  images: GeneratedImageDerivative[];
};
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_IMAGES = 12;

/** Optional, document-lifetime display data only. No IndexedDB, Storage, File
 * persistence, counts or authority. Full binding + runtime generation qualifies
 * every read/write. Fresh creator-safe authorization is the caller's prerequisite. */
export class FinalizedDisplayCache {
  private entries = new Map<string, Entry>();
  private urls = new Map<string, string>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private epoch = 0;
  private running = 0;
  private unsubscribe: () => void;
  constructor(
    private runtime: Runtime,
    private generate = generateImageDerivatives,
    private maxBytes = MAX_BYTES,
    private maxImages = MAX_IMAGES,
  ) {
    this.unsubscribe = runtime.subscribe(() => {
      const suspended = [...this.entries.entries()].filter(
        ([, entry]) => !runtime.isCurrent(entry.token),
      );
      if (!suspended.length && !this.running) return;
      for (const url of this.urls.keys()) this.releaseUrl(url);
      this.changed();
      // The app revalidates on every pathname change. Retain encoded bytes but
      // never display them while identity is unknown. The existing runtime
      // alone decides whether this is the same generation/binding, or a loss.
      for (const [key, entry] of suspended) {
        void runtime.waitForCurrent(entry.token).then((current) => {
          if (this.entries.get(key) !== entry) return;
          if (!current) this.remove(key);
          this.changed();
        });
      }
    });
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.revision;

  /** Changes in other observations must not restart an authorized list card. */
  thumbnailSnapshot(token: ContextToken, observationId: string) {
    if (!this.runtime.isCurrent(token)) return "";
    const scope = bindingKey(token.namespace);
    return [...this.entries.values()]
      .filter(
        (entry) =>
          entry.observationId === observationId &&
          entry.token.generation === token.generation &&
          bindingKey(entry.token.namespace) === scope &&
          entry.images.some((image) => image.kind === "thumbnail"),
      )
      .map((entry) => entry.revision)
      .sort((a, b) => a - b)
      .join(",");
  }

  private changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  private key(token: ContextToken, observationId: string, mediaId: string) {
    return `${bindingKey(token.namespace)}:${token.generation}:${observationId}:${mediaId}`;
  }
  private remove(key: string) {
    this.entries.delete(key);
    for (const [url, owner] of this.urls) if (owner === key) this.releaseUrl(url);
  }
  clear() {
    this.epoch++;
    for (const url of this.urls.keys()) this.releaseUrl(url);
    this.entries.clear();
    this.changed();
  }
  releaseUrl(url: string) {
    this.urls.delete(url);
    URL.revokeObjectURL(url);
  }
  ownsUrl(url: string) {
    return this.urls.has(url);
  }
  has(token: ContextToken, observationId: string, mediaId: string, kind: ImageDerivativeKind) {
    return (
      this.runtime.isCurrent(token) &&
      !!this.entries
        .get(this.key(token, observationId, mediaId))
        ?.images.some((image) => image.kind === kind)
    );
  }
  createUrl(
    token: ContextToken,
    observationId: string,
    mediaId: string,
    kind: ImageDerivativeKind,
  ) {
    if (!this.runtime.isCurrent(token)) return null;
    const key = this.key(token, observationId, mediaId);
    const entry = this.entries.get(key);
    const image = entry?.images.find((value) => value.kind === kind);
    if (!entry || !image) return null;
    // Refresh insertion order for the bounded LRU cache.
    this.entries.delete(key);
    this.entries.set(key, entry);
    const url = URL.createObjectURL(image.blob);
    this.urls.set(url, key);
    return url;
  }
  /** Call only after NativeMediaOperation verifies its finalized receipt.
   * Decoder/hash/quota failures cannot change that operation or its receipt. */
  async generateFinalized(
    token: ContextToken,
    observationId: string,
    file: File,
    receipt: Receipt,
    intent: Intent,
  ) {
    const parsedReceipt = receiptSchema.safeParse(receipt);
    const parsedIntent = intentSchema.safeParse(intent);
    if (
      !this.runtime.isCurrent(token) ||
      this.running >= 2 ||
      !parsedReceipt.success ||
      !parsedIntent.success ||
      !file.type.startsWith("image/")
    )
      return;
    const r = parsedReceipt.data,
      i = parsedIntent.data;
    if (
      i.observationId !== observationId ||
      r.operation_id !== i.operationId ||
      r.verified_size_bytes !== i.size ||
      r.verified_mime_type !== i.mime ||
      r.verified_sha256 !== i.sha256 ||
      file.size !== i.size ||
      file.type !== i.mime
    )
      return;
    const key = this.key(token, observationId, r.media_asset_id);
    if (this.entries.has(key)) return;
    const epoch = this.epoch;
    this.running++;
    try {
      // Verify the exact immutable source even if a caller accidentally passes a different File.
      if (
        (await originalDigest(file)) !== r.verified_sha256 ||
        !(await this.runtime.waitForCurrent(token)) ||
        !this.runtime.isCurrent(token) ||
        epoch !== this.epoch
      )
        return;
      const images = await this.generate(file, ["thumbnail", "preview"]);
      if (
        !(await this.runtime.waitForCurrent(token)) ||
        !this.runtime.isCurrent(token) ||
        epoch !== this.epoch ||
        !images.length ||
        images.some(
          (image) =>
            image.blob.size !== image.byteSize ||
            image.blob.type !== "image/webp" ||
            !["thumbnail", "preview"].includes(image.kind),
        )
      )
        return;
      const size = images.reduce((sum, image) => sum + image.byteSize, 0);
      if (size > this.maxBytes) return;
      while (
        this.entries.size &&
        (this.entries.size >= this.maxImages ||
          [...this.entries.values()].reduce(
            (sum, entry) => sum + entry.images.reduce((n, image) => n + image.byteSize, 0),
            0,
          ) +
            size >
            this.maxBytes)
      )
        this.remove(this.entries.keys().next().value!);
      this.entries.set(key, {
        token,
        observationId,
        mediaId: r.media_asset_id,
        revision: this.revision + 1,
        images,
      });
      this.changed();
    } catch {
      /* Optional display failure; verified original remains finalized. */
    } finally {
      this.running--;
    }
  }
  dispose() {
    this.clear();
    this.unsubscribe();
    this.listeners.clear();
  }
}

export const finalizedDisplayCache = new FinalizedDisplayCache(installationRuntime);
