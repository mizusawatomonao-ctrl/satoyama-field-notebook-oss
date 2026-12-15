"use client";

import type { ActiveNamespace } from "@/lib/queue/db";
import { InstallationRuntime, type RevalidationTicket } from "./runtime";
import { NamespaceTransportError } from "@/lib/auth/availability";

export interface NamespaceState {
  namespace: ActiveNamespace | null;
  loading: boolean;
  error: boolean;
  /** Only the already-open verified screen may use this for local recording. */
  localNamespace?: ActiveNamespace;
}

/** Owns one provider effect's requests; neither Auth callbacks nor old responses
 * can publish an unverified context. Scheduling avoids the Supabase Auth lock. */
export class NamespaceRevalidator {
  private sequence = 0;
  private disposed = false;
  private controller: AbortController | null = null;
  private ticket: RevalidationTicket | null = null;
  private state: NamespaceState = { namespace: null, loading: true, error: false };
  private readonly unsubscribe: () => void;

  constructor(
    private readonly runtime: InstallationRuntime,
    private readonly installationId: () => string,
    private readonly resolve: (signal: AbortSignal) => Promise<ActiveNamespace | null>,
    private readonly publish: (state: NamespaceState) => void,
    private readonly afterInitialVerification?: (namespace: ActiveNamespace) => Promise<void>,
  ) {
    this.unsubscribe = runtime.subscribe((event) => {
      // A remote freeze must release a pending RPC's shared lock promptly so
      // the exclusive switch is not held up by an obsolete network request.
      if (this.ticket && !runtime.isRevalidationCurrent(this.ticket)) this.controller?.abort();
      if (event === "revalidate") void this.refresh();
      else this.emit();
    });
  }

  private emit(): void {
    if (this.disposed) return;
    const namespace = this.state.namespace;
    this.publish({
      ...this.state,
      namespace: namespace && this.runtime.isActiveBinding(namespace) ? namespace : null,
      ...(namespace &&
      this.runtime.isLocalActiveBinding(namespace) &&
      !this.runtime.isActiveBinding(namespace)
        ? { localNamespace: namespace }
        : {}),
    });
  }

  refresh(allowLocal = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const sequence = ++this.sequence;
    this.controller?.abort();
    this.ticket = null;
    const controller = new AbortController();
    this.controller = controller;
    this.state = { ...this.state, loading: true, error: false };
    const ticket = this.runtime.beginRevalidation(allowLocal && !!this.state.namespace);
    this.ticket = ticket;
    this.emit();
    return new Promise((done) => {
      setTimeout(() => {
        void (async () => {
          if (this.disposed || sequence !== this.sequence) return;
          try {
            const result = await this.runtime.revalidate(ticket, this.installationId(), () =>
              this.resolve(controller.signal),
            );
            if (this.disposed || sequence !== this.sequence) return;
            if (result.accepted && result.namespace && this.afterInitialVerification)
              await this.afterInitialVerification(result.namespace);
            if (this.disposed || sequence !== this.sequence) return;
            this.state = result.accepted
              ? { namespace: result.namespace, loading: false, error: false }
              : { namespace: null, loading: false, error: true };
          } catch (error) {
            if (this.disposed || sequence !== this.sequence) return;
            const keepLocal = allowLocal && error instanceof NamespaceTransportError;
            this.runtime.failRevalidation(ticket, keepLocal);
            this.state = {
              namespace: keepLocal ? this.state.namespace : null,
              loading: false,
              error: true,
            };
          }
          this.emit();
        })().finally(done);
      }, 0);
    });
  }

  signedOut(): void {
    ++this.sequence;
    this.controller?.abort();
    this.ticket = null;
    if (this.state.namespace) this.runtime.invalidate(this.state.namespace);
    // Also cancel an initial resolve that has no published namespace yet.
    const ticket = this.runtime.beginRevalidation();
    this.runtime.failRevalidation(ticket);
    this.state = { namespace: null, loading: false, error: false };
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    ++this.sequence;
    this.unsubscribe();
    this.controller?.abort();
    this.runtime.beginRevalidation();
  }
}
