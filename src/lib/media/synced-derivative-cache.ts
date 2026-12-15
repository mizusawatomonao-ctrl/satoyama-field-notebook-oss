"use client";

import { bindingKey, installationRuntime, type ContextToken } from "../installation/runtime";
import type { ActiveNamespace } from "../queue/db";
import type { NativeMediaContext } from "./native-v2/browser";
import {
  DerivativeCacheStore,
  derivativeLookup,
  type CachedDerivative,
  type CacheLease,
  type CacheSelection,
  type DerivativeKind,
} from "./derivative-cache-store";
import { DERIVATIVE_ETAG, DERIVATIVE_MIME } from "./derivative-cache-contract";
import type { ObservationListCandidate } from "./observation-list-contract";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "./derivatives";

type Runtime = Pick<typeof installationRuntime, "isCurrent" | "waitForCurrent" | "subscribe">;
type Notice = { scope?: string; media?: string; blocked?: boolean; retry?: boolean };
export type ListCacheCandidate = {
  value: ObservationListCandidate;
  lease: CacheLease;
  snapshot: string;
};
const targetKey = (scope: string, media: string) => JSON.stringify([scope, media]);
const observationFence = (observation: string) => `observation:${observation}`;
async function digest(blob: Blob) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())))
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}
export class DerivativeUnavailable extends Error {
  constructor(readonly status: number) {
    super("media_delivery_unavailable");
  }
}

/** Bytes are optional; every display needs fresh delivery or list authorization.
 * Local control epochs and shared IDB epochs reject responses predating purge. */
export class SyncedDerivativeCache {
  private revision = 0;
  private scopes = new Map<string, number>();
  private versions = new Map<string, number>();
  private retries = new Map<string, number>();
  private blocked = new Map<string, boolean>();
  private listeners = new Set<() => void>();
  private operations = new Set<{
    scope: string;
    media: string;
    observation: string;
    kind: DerivativeKind;
    controller: AbortController;
  }>();
  private urls = new Map<
    string,
    { scope: string; media: string; observation: string; kind: DerivativeKind; token: ContextToken }
  >();
  private tokens = new Map<string, ContextToken>();
  private pending = new Set<string>();
  private activeScope: string | undefined;
  private ready: Promise<unknown> = Promise.resolve();
  private channel: BroadcastChannel | undefined;
  private unsubscribe: () => void;
  constructor(
    readonly store = new DerivativeCacheStore(),
    private runtime: Runtime = installationRuntime,
    channelName = "satoyama-synced-derivative-cache-v1",
  ) {
    if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(channelName);
      this.channel.onmessage = ({ data }: MessageEvent<Notice>) => {
        if (
          !data ||
          (data.scope !== undefined && typeof data.scope !== "string") ||
          (data.media !== undefined && typeof data.media !== "string") ||
          (data.blocked !== undefined && typeof data.blocked !== "boolean")
        )
          return;
        this.notice(data);
      };
    }
    this.unsubscribe = runtime.subscribe(() => {
      for (const [scope, token] of this.tokens) {
        if (runtime.isCurrent(token)) continue;
        const key = `${scope}:${token.generation}`;
        if (this.pending.has(key)) continue;
        this.pending.add(key);
        this.notice({ scope });
        void runtime.waitForCurrent(token).then(async (current) => {
          this.pending.delete(key);
          if (!current) {
            if (this.tokens.get(scope) === token) this.tokens.delete(scope);
            await this.clearScope(scope);
          }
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
  snapshot(scope: string, media: string) {
    return `${this.revision}:${this.scopes.get(scope) ?? 0}:${this.versions.get(targetKey(scope, media)) ?? 0}`;
  }
  retrySnapshot(scope: string, media: string) {
    return this.retries.get(targetKey(scope, media)) ?? 0;
  }
  private notice(message: Notice) {
    const { scope, media, blocked } = message;
    if (scope && media) {
      const key = targetKey(scope, media);
      this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
      if (blocked !== undefined) this.blocked.set(key, blocked);
      if (message.retry) this.retries.set(key, (this.retries.get(key) ?? 0) + 1);
    } else if (scope) this.scopes.set(scope, (this.scopes.get(scope) ?? 0) + 1);
    else this.revision++;
    for (const op of this.operations)
      if ((!scope || op.scope === scope) && (!media || op.media === media)) op.controller.abort();
    for (const [url, entry] of this.urls)
      if ((!scope || entry.scope === scope) && (!media || entry.media === media))
        this.releaseUrl(url);
    for (const listener of this.listeners) listener();
  }
  async activate(namespace: ActiveNamespace) {
    const scope = bindingKey(namespace);
    if (this.activeScope !== scope) {
      if (this.activeScope) this.notice({ scope: this.activeScope });
      this.activeScope = scope;
      this.ready = this.store.activate(scope).catch(() => {});
    }
    await this.ready;
  }
  async invalidate(namespace: ActiveNamespace, media: string, blocked = false, retry = false) {
    const notice = { scope: bindingKey(namespace), media, blocked };
    this.notice(notice);
    await this.store.invalidate(notice.scope, media, blocked).catch(() => {});
    this.notice({ ...notice, retry });
    this.channel?.postMessage({ ...notice, retry });
  }
  async allow(namespace: ActiveNamespace, media: string) {
    const scope = bindingKey(namespace);
    const lease = await this.store.begin(scope, media).catch(() => null);
    if (this.blocked.get(targetKey(scope, media)) || lease?.blocked)
      await this.invalidate(namespace, media, false, true);
  }
  async deny(namespace: ActiveNamespace, media: string) {
    const scope = bindingKey(namespace);
    const lease = await this.store.begin(scope, media).catch(() => null);
    await this.invalidate(
      namespace,
      media,
      this.blocked.get(targetKey(scope, media)) || lease?.blocked || false,
    );
  }
  async forget(namespace: ActiveNamespace, media: string) {
    await this.store.entries
      .where("scope")
      .equals(bindingKey(namespace))
      .and((entry) => entry.media === media)
      .delete()
      .catch(() => {});
  }
  async reconcileObservation(
    namespace: ActiveNamespace,
    observation: string,
    visibleMedia: string[],
    previewsOnly = false,
  ) {
    const scope = bindingKey(namespace),
      visible = new Set(visibleMedia);
    const entries = await this.store.entries
      .where("scope")
      .equals(scope)
      .and((entry) => entry.observation === observation)
      .toArray()
      .catch(() => []);
    const known = [...entries, ...this.operations, ...this.urls.values()];
    const missing = new Set(
      known
        .filter(
          (entry) =>
            (entry.kind === "owner_preview") === previewsOnly &&
            entry.scope === scope &&
            entry.observation === observation &&
            !visible.has(entry.media),
        )
        .map((entry) => entry.media),
    );
    for (const media of missing) {
      const lease = await this.store.begin(scope, media).catch(() => null);
      // Preserve an explicit local deletion's pending fence. A refreshed list
      // alone is not authority to release an unresolved deletion receipt.
      const blocked = this.blocked.get(targetKey(scope, media)) || lease?.blocked || false;
      await this.invalidate(namespace, media, blocked);
    }
  }
  async fenceObservation(namespace: ActiveNamespace, observation: string, blocked: boolean) {
    const target = observationFence(observation);
    if (blocked) {
      // The in-memory fence takes effect before touching optional IndexedDB.
      // A cache failure cannot change the outcome of the actual delete request.
      await this.invalidate(namespace, target, true).catch(() => {});
      await this.reconcileObservation(namespace, observation, []).catch(() => {});
      await this.reconcileObservation(namespace, observation, [], true).catch(() => {});
    } else {
      await this.allow(namespace, target).catch(() => {});
    }
  }
  observationSnapshot(namespace: ActiveNamespace, observation: string) {
    return this.snapshot(bindingKey(namespace), observationFence(observation));
  }
  mediaSnapshot(namespace: ActiveNamespace, observation: string, media: string) {
    return `${this.observationSnapshot(namespace, observation)}:${this.snapshot(bindingKey(namespace), media)}`;
  }
  async protectDisplay(namespace: ActiveNamespace, observation: string, media: string) {
    const scope = bindingKey(namespace);
    const targets = [observationFence(observation), media];
    const snapshot = this.mediaSnapshot(namespace, observation, media);
    const leases = await Promise.all(
      targets.map((target) => this.store.begin(scope, target).catch(() => null)),
    );
    const current = () =>
      snapshot === this.mediaSnapshot(namespace, observation, media) &&
      targets.every((target) => !this.blocked.get(targetKey(scope, target)));
    return {
      current,
      verify: async () => {
        const intact = await Promise.all(
          leases.map(
            (lease) => !lease || (!lease.blocked && this.store.current(lease).catch(() => false)),
          ),
        );
        return current() && intact.every(Boolean);
      },
    };
  }
  async fencedObservations(namespace: ActiveNamespace, observations: string[]) {
    const scope = bindingKey(namespace);
    const targets = observations.map((id) => targetKey(scope, observationFence(id)));
    const fences = await this.store.fences.bulkGet(targets).catch(() => []);
    return new Set(
      observations.filter((_, index) => this.blocked.get(targets[index]) || fences[index]?.blocked),
    );
  }
  async clearScope(scope: string) {
    const notice = { scope };
    this.notice(notice);
    await this.store.clearScope(scope).catch(() => {});
    this.channel?.postMessage(notice);
  }
  async clearAll() {
    this.notice({});
    this.tokens.clear();
    this.blocked.clear();
    await this.store.clearAll().catch(() => {});
    this.channel?.postMessage({});
  }
  releaseUrl(url: string) {
    this.urls.delete(url);
    URL.revokeObjectURL(url);
  }
  ownsUrl(url: string) {
    const entry = this.urls.get(url);
    return !!entry && this.runtime.isCurrent(entry.token);
  }
  async listCandidates(context: NativeMediaContext, observations: Set<string>) {
    const { token } = context;
    await this.activate(token.namespace);
    context.assertCurrent();
    const scope = bindingKey(token.namespace);
    const cached = await this.store.candidates(scope, observations).catch(() => []);
    context.assertCurrent();
    const result = new Map<string, ListCacheCandidate>();
    for (const { entry, lease } of cached) {
      if (
        entry.mime !== "image/webp" ||
        entry.version !== IMAGE_DERIVATIVE_PROFILE_VERSION ||
        (entry.kind !== "thumbnail" && entry.kind !== "poster") ||
        !Number.isSafeInteger(entry.size) ||
        entry.size <= 0 ||
        entry.size > this.store.limits.imageBytes ||
        !/^[0-9a-f]{64}$/.test(entry.sha256)
      )
        continue;
      const { observation, kind, version, size, mime, sha256 } = entry;
      result.set(entry.media, {
        value: { observation, kind, version, size, mime, sha256 },
        lease,
        snapshot: this.snapshot(scope, entry.media),
      });
    }
    this.tokens.set(scope, token);
    return result;
  }
  private async valid(entry: CachedDerivative | undefined, selection: CacheSelection) {
    try {
      return (
        !!entry &&
        entry.lookup === derivativeLookup(selection) &&
        derivativeLookup(entry) === entry.lookup &&
        entry.key === JSON.stringify([entry.lookup, entry.mime]) &&
        DERIVATIVE_MIME.test(entry.mime) &&
        DERIVATIVE_ETAG.test(entry.etag) &&
        entry.blob instanceof Blob &&
        entry.blob.type === entry.mime &&
        Number.isSafeInteger(entry.size) &&
        entry.size > 0 &&
        entry.size <= this.store.limits.imageBytes &&
        entry.blob.size === entry.size &&
        Number.isFinite(entry.expires) &&
        entry.expires > Date.now() &&
        entry.expires <= Date.now() + this.store.limits.lifetime &&
        /^[a-f0-9]{64}$/.test(entry.sha256) &&
        (await digest(entry.blob)) === entry.sha256
      );
    } catch {
      return false;
    }
  }
  async load(
    context: NativeMediaContext,
    media: string,
    kind: DerivativeKind,
    version: number,
    headers: Record<string, string>,
    transport: typeof fetch = fetch,
    observation = "",
    list?: { match?: ListCacheCandidate; generate?: (signal: AbortSignal) => Promise<void> },
  ): Promise<string> {
    context.assertCurrent();
    await this.activate(context.token.namespace);
    context.assertCurrent();
    const scope = bindingKey(context.token.namespace),
      key = targetKey(scope, media);
    const token = context.token;
    this.tokens.set(scope, token);
    if (this.blocked.get(key)) throw new DerivativeUnavailable(503);
    const op = { scope, media, observation, kind, controller: new AbortController() };
    this.operations.add(op);
    const snapshot = this.snapshot(scope, media);
    const signal = AbortSignal.any([
      context.signal,
      op.controller.signal,
      AbortSignal.timeout(30_000),
    ]);
    const current = () =>
      !signal.aborted &&
      this.runtime.isCurrent(token) &&
      this.snapshot(scope, media) === snapshot &&
      !this.blocked.get(key);
    const check = () => {
      context.assertCurrent();
      if (!current()) throw new DerivativeUnavailable(503);
    };
    let lease: CacheLease | null = null;
    const selection: CacheSelection = {
      scope,
      observation,
      media,
      kind,
      version,
      accept: new Headers(headers).get("accept") ?? "*/*",
    };
    try {
      lease = await this.store.begin(scope, media).catch(() => null);
      check();
      if (lease?.blocked) {
        this.notice({ scope, media, blocked: true });
        throw new DerivativeUnavailable(503);
      }
      const match = list?.match;
      // M4 does not issue validators for migrated previews. Use the existing
      // binding and fence checks for their object URLs, without retaining bytes.
      const persistent = kind !== "preview";
      if (
        match &&
        (snapshot !== match.snapshot ||
          !lease ||
          lease.root !== match.lease.root ||
          lease.target !== match.lease.target)
      )
        throw new DerivativeUnavailable(503);
      let cached =
        persistent && lease
          ? await this.store.read(selection, lease).catch(() => undefined)
          : undefined;
      if (!(await this.valid(cached, selection))) {
        if (cached) await this.store.entries.delete(cached.key).catch(() => {});
        cached = undefined;
      }
      check();
      const makeUrl = (blob: Blob) => {
        check();
        const objectUrl = URL.createObjectURL(blob);
        this.urls.set(objectUrl, { scope, media, observation, kind, token });
        return objectUrl;
      };
      if (
        match &&
        lease &&
        cached &&
        cached.sha256 === match.value.sha256 &&
        cached.size === match.value.size &&
        cached.mime === match.value.mime
      ) {
        await this.store.touch(cached, lease).catch(() => {});
        if (!(await this.store.current(lease).catch(() => false)))
          throw new DerivativeUnavailable(503);
        const retained = await this.store.retained(cached, lease).catch(() => undefined);
        if (retained?.sha256 === cached.sha256) return makeUrl(cached.blob);
        cached = undefined;
      }
      if (list?.generate) {
        await list.generate(signal);
        check();
        cached = undefined;
      }
      const url =
        kind === "owner_preview"
          ? `/api/media/owner-preview?observation=${observation}&media=${media}&kind=preview`
          : `/api/media/${media}/delivery?class=${kind}&version=${version}`;
      const fetchImage = (etag?: string) =>
        transport(url, {
          headers: { ...headers, ...(etag ? { "If-None-Match": etag } : {}) },
          cache: "no-store",
          redirect: "error",
          signal,
        });
      let response = await fetchImage(cached?.etag);
      check();
      if (response.status === 304) {
        const retained =
          cached && lease
            ? await this.store.retained(cached, lease).catch(() => undefined)
            : undefined;
        if (
          cached &&
          retained &&
          (await this.valid(retained, selection)) &&
          retained.etag === cached.etag &&
          response.headers.get("etag") === cached.etag &&
          response.headers.get("content-type") === cached.mime
        ) {
          cached = retained;
        } else {
          await response.body?.cancel();
          cached = undefined;
          response = await fetchImage();
        }
      }
      let blob: Blob;
      if (response.status === 304 && cached) {
        blob = cached.blob;
        if (lease) await this.store.touch(cached, lease).catch(() => {});
      } else {
        if (response.status !== 200) throw new DerivativeUnavailable(response.status);
        const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
        const size = Number(response.headers.get("content-length"));
        if (
          !DERIVATIVE_MIME.test(mime) ||
          !Number.isSafeInteger(size) ||
          size <= 0 ||
          size > this.store.limits.imageBytes
        )
          throw new DerivativeUnavailable(502);
        const reader = response.body?.getReader();
        if (!reader) throw new DerivativeUnavailable(502);
        const parts: Uint8Array<ArrayBuffer>[] = [];
        let received = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            check();
            if (chunk.done) break;
            received += chunk.value.byteLength;
            if (received > size) throw new DerivativeUnavailable(502);
            parts.push(new Uint8Array(chunk.value));
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (received !== size) throw new DerivativeUnavailable(502);
        blob = new Blob(parts, { type: mime });
        const etag = response.headers.get("etag");
        if (persistent && (!etag || !DERIVATIVE_ETAG.test(etag)))
          await this.store.entries
            .where("lookup")
            .equals(derivativeLookup(selection))
            .delete()
            .catch(() => {});
        if (persistent && lease && etag && DERIVATIVE_ETAG.test(etag)) {
          const lookup = derivativeLookup(selection);
          const entry: CachedDerivative = {
            ...selection,
            key: JSON.stringify([lookup, mime]),
            lookup,
            blob,
            mime,
            size,
            etag,
            sha256: await digest(blob),
            expires: Date.now() + this.store.limits.lifetime,
            used: Date.now(),
          };
          check();
          await this.store.save(entry, lease, current).catch(() => false);
        }
      }
      check();
      if (lease && !(await this.store.current(lease).catch(() => false)))
        throw new DerivativeUnavailable(503);
      return makeUrl(blob);
    } catch (error) {
      // A denial/unknown response revokes earlier URLs and rejects their late writers.
      // Never retry communication or authorization failures using old bytes.
      // Preserve a pending-delete fence committed by another tab before its notice.
      if (current()) await this.deny(token.namespace, media);
      throw error;
    } finally {
      op.controller.abort();
      this.operations.delete(op);
    }
  }
  dispose() {
    this.notice({});
    this.unsubscribe();
    this.channel?.close();
    this.listeners.clear();
    this.store.close();
  }
}

export const syncedDerivativeCache = new SyncedDerivativeCache();
