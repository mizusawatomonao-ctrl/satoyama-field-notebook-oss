"use client";

import { useEffect } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { installationRuntime } from "@/lib/installation/runtime";
import { vlfSyncAvailable } from "@/lib/field/vlf-sync-actions";
import { SplitSync } from "@/lib/local-drafts/split-sync";

/** Foreground body-only worker, survives route changes via the root layout. */
export function BodySyncRunner() {
  const { namespace } = useActiveNamespace();
  useEffect(() => {
    if (!namespace || namespace.auth_kind !== "permanent") return;
    const token = installationRuntime.capture(namespace);
    if (!token) return;
    let stopped = false,
      busy = false,
      service: SplitSync | undefined;
    let enabled: boolean | undefined;
    const kick = async (force = false) => {
      if (stopped || busy || !navigator.onLine || document.visibilityState !== "visible") return;
      busy = true;
      try {
        if (!service) {
          enabled ??= await vlfSyncAvailable();
          if (!enabled || stopped || !installationRuntime.isCurrent(token)) return;
          service = new SplitSync(namespace);
        }
        await service.syncPendingBodies(force);
      } catch {
        /* Durable local records remain available; never dispatch Media here. */
      } finally {
        busy = false;
      }
    };
    const connected = () => void kick(true);
    const visible = () => {
      if (document.visibilityState === "visible") void kick();
    };
    void kick(true);
    const timer = window.setInterval(() => void kick(), 30_000);
    window.addEventListener("online", connected);
    document.addEventListener("visibilitychange", visible);
    return () => {
      stopped = true;
      service?.dispose();
      clearInterval(timer);
      window.removeEventListener("online", connected);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [namespace]);
  return null;
}
