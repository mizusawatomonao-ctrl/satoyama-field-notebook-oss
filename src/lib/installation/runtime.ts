"use client";

import { namespaceKey, sameNamespace, type ActiveNamespace } from "@/lib/queue/db";

type RuntimeMessage = {
  type: "freeze" | "unfreeze" | "context-invalidated";
  installationId: string;
  generation: number;
  // Optional for compatibility with tabs running PR4. Their unfreeze is never
  // authority to restore a context; it requests server revalidation instead.
  protocol?: 2;
  senderId?: string;
  sequence?: number;
  namespace?: ActiveNamespace;
  switchId?: string;
};

export function sameBinding(a: ActiveNamespace, b: ActiveNamespace): boolean {
  return (
    sameNamespace(a, b) &&
    a.binding_id === b.binding_id &&
    a.binding_epoch === b.binding_epoch &&
    a.auth_kind === b.auth_kind
  );
}

export function bindingKey(namespace: ActiveNamespace): string {
  return `${namespaceKey(namespace)}:${namespace.binding_id}:${namespace.binding_epoch}:${namespace.auth_kind}`;
}

export interface RevalidationTicket {
  sequence: number;
  generation: number;
}

export interface ContextToken {
  namespace: ActiveNamespace;
  generation: number;
}

/** Valid only inside its exclusive callback; never a reusable runtime token. */
export interface IdentitySwitchContext {
  assertCurrent(): void;
  revalidate(): Promise<void>;
}

export interface RuntimePrimitives {
  createChannel(name: string): {
    postMessage(message: RuntimeMessage): void;
    close(): void;
    onmessage: ((event: MessageEvent<RuntimeMessage>) => unknown) | null;
  };
  requestLock<T>(
    name: string,
    mode: "shared" | "exclusive",
    callback: () => Promise<T>,
  ): Promise<T>;
}

function browserPrimitives(): RuntimePrimitives | null {
  if (
    typeof window === "undefined" ||
    typeof BroadcastChannel === "undefined" ||
    !("locks" in navigator)
  ) {
    return null;
  }
  return {
    createChannel: (name) => new BroadcastChannel(name),
    requestLock: (name, mode, callback) =>
      navigator.locks.request(name, { mode }, () => callback()) as Promise<
        Awaited<ReturnType<typeof callback>>
      >,
  };
}

export class InstallationRuntime {
  private generation = 0;
  private validating = false;
  private localContinuation = false;
  private validationSequence = 0;
  private namespace: ActiveNamespace | null = null;
  private channel: ReturnType<RuntimePrimitives["createChannel"]> | null = null;
  private channelInstallationId: string | null = null;
  private readonly senderId = crypto.randomUUID();
  private bootstrapped = false;
  private messageSequence = 0;
  private readonly seen = new Map<string, number>();
  private readonly remoteSwitches = new Map<string, string>();
  private localSwitch: { id: string; released: boolean } | null = null;
  private legacyFrozen = false;
  private readonly aborters = new Set<() => void>();
  private readonly localAborters = new Set<() => void>();
  private readonly listeners = new Set<(event: "changed" | "revalidate") => void>();

  constructor(private primitives: RuntimePrimitives | null = browserPrimitives()) {}

  get runtimeSessionId(): string {
    return this.senderId;
  }

  /** At most once per document, after its first canonical online verification. */
  claimInitialBootstrap(): boolean {
    if (this.bootstrapped) return false;
    this.bootstrapped = true;
    return true;
  }

  retryInitialBootstrap(): void {
    this.bootstrapped = false;
  }

  subscribe(listener: (event: "changed" | "revalidate") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(event: "changed" | "revalidate" = "changed"): void {
    for (const listener of this.listeners) listener(event);
  }

  private abortOperations(networkOnly = false): void {
    const aborters = [...this.aborters, ...(networkOnly ? [] : this.localAborters)];
    this.aborters.clear();
    if (!networkOnly) this.localAborters.clear();
    for (const abort of aborters) {
      try {
        abort();
      } catch {
        /* One failed abort must not keep other work alive. */
      }
    }
  }

  private connect(namespace: ActiveNamespace): void {
    this.channel?.close();
    this.channelInstallationId = namespace.installation_id;
    this.channel = this.primitives?.createChannel(this.channelName(namespace)) ?? null;
    if (this.channel) this.channel.onmessage = (event) => this.receive(event.data);
  }

  setPrimitivesForTests(primitives: RuntimePrimitives): void {
    if (process.env.NODE_ENV !== "test") throw new Error("test_primitives_forbidden");
    this.primitives = primitives;
    if (this.namespace) this.connect(this.namespace);
  }

  activate(namespace: ActiveNamespace): void {
    if (this.namespace && sameBinding(this.namespace, namespace)) return;
    if (this.namespace) this.post("context-invalidated", this.namespace);
    this.generation++;
    this.abortOperations();
    this.validating = false;
    this.localContinuation = false;
    this.localSwitch = null;
    this.remoteSwitches.clear();
    this.legacyFrozen = false;
    this.namespace = Object.freeze({ ...namespace });
    this.connect(namespace);
    this.notify();
  }

  /** Suspend dispatch; optionally retain only the known document's local binding. */
  beginRevalidation(allowLocal = false): RevalidationTicket {
    this.localContinuation =
      allowLocal &&
      this.namespace?.auth_kind === "permanent" &&
      this.isLocalActiveBinding(this.namespace);
    this.validating = true;
    const ticket = { sequence: ++this.validationSequence, generation: this.generation };
    this.notify();
    return ticket;
  }

  isRevalidationCurrent(ticket: RevalidationTicket): boolean {
    return ticket.sequence === this.validationSequence && ticket.generation === this.generation;
  }

  async revalidate(
    ticket: RevalidationTicket,
    installationId: string,
    resolve: () => Promise<ActiveNamespace | null>,
  ): Promise<{ accepted: boolean; namespace: ActiveNamespace | null }> {
    const run = async () => {
      if (!this.isRevalidationCurrent(ticket)) return { accepted: false, namespace: null };
      const namespace = await resolve();
      if (!this.isRevalidationCurrent(ticket)) return { accepted: false, namespace: null };
      if (namespace && namespace.installation_id !== installationId)
        throw new Error("installation_context_changed");
      this.validating = false;
      if (namespace) this.activate(namespace);
      else if (this.namespace) this.invalidate(this.namespace);
      this.notify();
      return { accepted: true, namespace: this.namespace };
    };
    // Resolve AND accept under the same shared lock, so a response cannot cross
    // an exclusive sign-out/switch while waiting for the lock. No new fallback
    // for dispatch or switching is introduced on unsupported browsers.
    return this.primitives
      ? this.primitives.requestLock(`satoyama-installation-switch-${installationId}`, "shared", run)
      : run();
  }

  failRevalidation(ticket: RevalidationTicket, keepLocal = false): void {
    if (!this.isRevalidationCurrent(ticket)) return;
    this.validating = true;
    if (keepLocal && this.localContinuation && !this.isFrozen()) {
      this.abortOperations(true);
      this.notify();
      return;
    }
    this.localContinuation = false;
    this.generation++;
    this.abortOperations();
    this.notify();
  }

  capture(namespace: ActiveNamespace): ContextToken | null {
    if (!this.isActiveBinding(namespace)) return null;
    return { namespace: this.namespace!, generation: this.generation };
  }

  isActiveBinding(namespace: ActiveNamespace): boolean {
    return (
      !this.validating &&
      !this.isFrozen() &&
      this.namespace !== null &&
      sameBinding(namespace, this.namespace)
    );
  }

  isCurrent(token: ContextToken): boolean {
    return token.generation === this.generation && this.isActiveBinding(token.namespace);
  }

  /** Document-memory continuity only. Never grants dispatch, login or replay authority. */
  isLocalActiveBinding(namespace: ActiveNamespace): boolean {
    return (
      (!this.validating || this.localContinuation) &&
      !this.isFrozen() &&
      this.namespace !== null &&
      sameBinding(namespace, this.namespace)
    );
  }

  captureLocal(namespace: ActiveNamespace): ContextToken | null {
    return this.isLocalActiveBinding(namespace)
      ? { namespace: this.namespace!, generation: this.generation }
      : null;
  }

  isLocalCurrent(token: ContextToken): boolean {
    return token.generation === this.generation && this.isLocalActiveBinding(token.namespace);
  }

  registerLocalAbort(token: ContextToken, abort: () => void): () => void {
    if (!this.isLocalCurrent(token)) {
      abort();
      return () => undefined;
    }
    this.localAborters.add(abort);
    return () => this.localAborters.delete(abort);
  }

  async withLocalLock<T>(
    namespace: ActiveNamespace,
    callback: (token: ContextToken) => Promise<T>,
  ) {
    if (!this.primitives) return undefined;
    const token = this.captureLocal(namespace);
    if (!token) return undefined;
    return this.primitives.requestLock(this.lockName(namespace), "shared", async () => {
      if (!this.isLocalCurrent(token)) return undefined;
      return callback(token);
    });
  }

  /** Outside IDB transactions, a dispatch can await verification instead of
   * stranding a claimed row during a normal same-binding refresh. */
  async waitForCurrent(token: ContextToken): Promise<boolean> {
    if (
      token.generation !== this.generation ||
      !this.namespace ||
      !sameBinding(token.namespace, this.namespace) ||
      this.isFrozen()
    )
      return false;
    if (!this.validating) return this.isCurrent(token);
    return new Promise<boolean>((resolve) => {
      const unsubscribe = this.subscribe(() => {
        if (token.generation !== this.generation || this.isFrozen() || !this.validating) {
          unsubscribe();
          resolve(this.isCurrent(token));
        }
      });
    });
  }

  isFrozen(): boolean {
    return this.localSwitch !== null || this.hasRemoteFreeze();
  }

  private hasRemoteFreeze(): boolean {
    return this.legacyFrozen || this.remoteSwitches.size > 0;
  }

  registerAbort(token: ContextToken, abort: () => void): () => void {
    if (!this.isCurrent(token)) {
      abort();
      return () => undefined;
    }
    this.aborters.add(abort);
    return () => this.aborters.delete(abort);
  }

  async withDispatchLock<T>(
    namespace: ActiveNamespace,
    callback: (token: ContextToken) => Promise<T>,
  ): Promise<T | undefined> {
    if (!this.primitives) return undefined;
    const token = this.capture(namespace);
    if (!token) return undefined;
    return this.primitives.requestLock(this.lockName(namespace), "shared", async () => {
      if (!this.isCurrent(token)) return undefined;
      return callback(token);
    });
  }

  async withIdentitySwitchLock<T>(
    namespace: ActiveNamespace,
    callback: (context: IdentitySwitchContext) => Promise<T>,
    verifyBinding: (signal: AbortSignal) => Promise<ActiveNamespace | null>,
  ): Promise<T> {
    if (!this.primitives || !this.channel)
      throw new Error("identity_switch_coordination_unavailable");
    if (this.localSwitch || this.hasRemoteFreeze()) throw new Error("identity_switch_in_progress");
    if (this.validating || !this.namespace || !sameBinding(this.namespace, namespace))
      throw new Error("identity_switch_context_changed");
    const switching = { id: crypto.randomUUID(), released: false };
    this.localSwitch = switching;
    this.generation++;
    const generation = this.generation;
    const validationSequence = this.validationSequence;
    const canSwitch = () =>
      !this.validating &&
      !this.hasRemoteFreeze() &&
      this.namespace !== null &&
      sameBinding(this.namespace, namespace) &&
      this.localSwitch === switching &&
      this.generation === generation &&
      this.validationSequence === validationSequence;
    this.abortOperations();
    this.post("freeze", namespace, switching.id);
    this.notify();
    try {
      return await this.primitives.requestLock(this.lockName(namespace), "exclusive", async () => {
        if (!canSwitch()) throw new Error("identity_switch_context_changed");
        // Lock serialization is not authentication: another tab may have
        // finished signing out while every BroadcastChannel message is delayed.
        // Resolve directly here, never via revalidate()'s nested shared lock.
        const controller = new AbortController();
        const unsubscribe = this.subscribe(() => {
          if (!canSwitch()) controller.abort();
        });
        let verified: ActiveNamespace | null;
        try {
          verified = await verifyBinding(controller.signal);
        } catch {
          if (canSwitch()) {
            this.invalidate(namespace);
            this.notify("revalidate");
          }
          throw new Error("identity_switch_context_changed");
        } finally {
          unsubscribe();
        }
        if (!canSwitch()) throw new Error("identity_switch_context_changed");
        if (!verified || !sameBinding(verified, namespace)) {
          this.invalidate(namespace);
          this.notify("revalidate");
          throw new Error("identity_switch_context_changed");
        }
        let live = true;
        const assertCurrent = () => {
          if (!live || !canSwitch()) throw new Error("identity_switch_context_changed");
        };
        const revalidate = async () => {
          assertCurrent();
          const controller = new AbortController();
          const stop = this.subscribe(() => {
            if (!canSwitch()) controller.abort();
          });
          try {
            const current = await verifyBinding(controller.signal);
            assertCurrent();
            if (!current || !sameBinding(current, namespace)) throw new Error();
          } catch {
            if (canSwitch()) {
              this.invalidate(namespace);
              this.notify("revalidate");
            }
            throw new Error("identity_switch_context_changed");
          } finally {
            stop();
          }
        };
        try {
          return await callback({ assertCurrent, revalidate });
        } finally {
          live = false;
        }
      });
    } catch (error) {
      switching.released = true;
      if (this.localSwitch === switching) this.unfreeze(namespace);
      throw error;
    } finally {
      switching.released = true;
    }
  }

  unfreeze(namespace: ActiveNamespace): void {
    if (!this.namespace || !sameBinding(this.namespace, namespace) || !this.localSwitch?.released)
      return;
    const id = this.localSwitch.id;
    this.localSwitch = null;
    this.post("unfreeze", namespace, id);
    this.notify();
  }

  invalidate(namespace: ActiveNamespace): void {
    if (!this.namespace || !sameBinding(this.namespace, namespace)) return;
    this.generation++;
    this.abortOperations();
    this.post("context-invalidated", namespace);
    this.namespace = null;
    this.localSwitch = null;
    this.remoteSwitches.clear();
    this.validating = true;
    this.notify();
  }

  private post(type: RuntimeMessage["type"], namespace: ActiveNamespace, switchId?: string): void {
    this.channel?.postMessage({
      type,
      installationId: namespace.installation_id,
      generation: this.generation,
      protocol: 2,
      senderId: this.senderId,
      sequence: ++this.messageSequence,
      namespace,
      switchId,
    });
  }

  private receive(message: RuntimeMessage): void {
    if (
      !message ||
      message.installationId !== this.channelInstallationId ||
      !["freeze", "unfreeze", "context-invalidated"].includes(message.type)
    )
      return;
    if (message.protocol !== 2) {
      // Legacy generations are tab-local and cannot establish ordering/identity.
      // In particular, legacy unfreeze NEVER directly restores access.
      if (message.type === "unfreeze") {
        this.notify("revalidate");
        return;
      }
      this.generation++;
      this.abortOperations();
      this.namespace = null;
      this.validating = true;
      this.legacyFrozen = true;
      this.notify();
      return;
    }
    const { senderId, sequence, namespace, switchId } = message;
    if (
      !senderId ||
      senderId === this.senderId ||
      !Number.isSafeInteger(sequence) ||
      sequence! <= (this.seen.get(senderId) ?? 0) ||
      !namespace ||
      namespace.installation_id !== message.installationId
    )
      return;
    this.seen.set(senderId, sequence!);
    if (!this.namespace || !sameBinding(this.namespace, namespace)) return;
    if (message.type === "unfreeze") {
      if (!switchId || this.remoteSwitches.get(senderId) !== switchId || !this.primitives) return;
      // Even an authenticated-scope notification is a hint; release the hold
      // only after the exclusive transaction is no longer running.
      void this.primitives
        .requestLock(this.lockName(namespace), "shared", async () => {
          if (
            this.seen.get(senderId) !== sequence ||
            !this.namespace ||
            !sameBinding(this.namespace, namespace) ||
            this.remoteSwitches.get(senderId) !== switchId
          )
            return;
          this.remoteSwitches.delete(senderId);
          this.notify("revalidate");
        })
        .catch(() => undefined);
      return;
    }
    this.generation++;
    this.abortOperations();
    if (message.type === "freeze") {
      if (!switchId) {
        this.namespace = null;
        this.validating = true;
      } else this.remoteSwitches.set(senderId, switchId);
      this.notify();
    } else {
      this.namespace = null;
      this.validating = true;
      this.localSwitch = null;
      this.remoteSwitches.clear();
      this.notify("revalidate");
    }
  }

  private channelName(namespace: ActiveNamespace): string {
    return `satoyama-installation-${namespace.installation_id}`;
  }

  private lockName(namespace: ActiveNamespace): string {
    return `satoyama-installation-switch-${namespace.installation_id}`;
  }
}

export const installationRuntime = new InstallationRuntime();

export function contextProgressKey(namespace: ActiveNamespace, localId: string): string {
  return `${namespaceKey(namespace)}:${localId}`;
}
