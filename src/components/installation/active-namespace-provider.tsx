"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { getOrCreateInstallationId, resolveActiveNamespace } from "@/lib/installation/namespace";
import { NamespaceRevalidator, type NamespaceState } from "@/lib/installation/namespace-refresh";
import { installationRuntime } from "@/lib/installation/runtime";
import { bootstrapCustodyRuntime } from "@/lib/custody/protocol";
import { syncedDerivativeCache } from "@/lib/media/synced-derivative-cache";

type NamespaceContextValue = NamespaceState & { retry?: () => void };

const NamespaceContext = createContext<NamespaceContextValue>({
  namespace: null,
  loading: true,
  error: false,
});

export function ActiveNamespaceProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [resolved, setResolved] = useState<{
    pathname: string | null;
    state: NamespaceContextValue;
  }>({
    pathname: null,
    state: { namespace: null, loading: true, error: false },
  });

  useEffect(() => {
    let disposed = false;
    let revalidator: NamespaceRevalidator | undefined;
    let authUserId: string | null | undefined;
    const fromAuth = () =>
      (revalidator ??= new NamespaceRevalidator(
        installationRuntime,
        getOrCreateInstallationId,
        resolveActiveNamespace,
        (state) => {
          if (state.namespace && !state.loading && !state.error)
            void syncedDerivativeCache.activate(state.namespace);
          setResolved({
            pathname,
            state: { ...state, retry: authUserId === null ? undefined : retry },
          });
        },
        (namespace) => bootstrapCustodyRuntime(namespace, resolveActiveNamespace),
      ));
    const retry = () => {
      if (authUserId !== null) void revalidator?.refresh(!!authUserId);
    };
    const refresh = () => {
      if (authUserId) retry();
    };
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    // Keep callbacks synchronous; refresh suspends dispatch immediately and defers
    // Supabase calls until after the Auth callback releases its internal lock.
    const {
      data: { subscription },
    } = createClient().auth.onAuthStateChange((event, session) => {
      if (disposed) return;
      const revalidator = fromAuth();
      const nextUser = session?.user.id ?? null;
      if (event === "SIGNED_OUT") {
        void syncedDerivativeCache.clearAll();
        authUserId = null;
        revalidator.signedOut();
      } else {
        if (authUserId && nextUser && nextUser !== authUserId)
          void syncedDerivativeCache.clearAll();
        // The SDK also emits INITIAL_SESSION(null) after a transport error.
        // Absence is not a new identity or a SIGNED_OUT assertion. Canonical
        // resolution still closes access if the actual session is absent.
        const sameAccount = nextUser ? nextUser === authUserId : !!authUserId;
        if (nextUser) authUserId = nextUser;
        void revalidator.refresh(sameAccount);
      }
    });
    // INITIAL_SESSION starts the first canonical check. A separate startup
    // request could enable an input before that identity event then hide it.
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      subscription.unsubscribe();
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", visible);
      revalidator?.dispose();
    };
  }, [pathname]);

  const value = useMemo(
    () =>
      resolved.pathname === pathname
        ? resolved.state
        : { namespace: null, loading: true, error: false },
    [resolved, pathname],
  );
  return <NamespaceContext.Provider value={value}>{children}</NamespaceContext.Provider>;
}

export function useActiveNamespace(): NamespaceContextValue {
  return useContext(NamespaceContext);
}
