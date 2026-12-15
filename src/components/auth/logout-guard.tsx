"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { completeGuardedSignOut } from "@/app/login/actions";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { installationRuntime } from "@/lib/installation/runtime";
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { syncedDerivativeCache } from "@/lib/media/synced-derivative-cache";
import {
  discardNamespaceUnresolved,
  exportAndIsolateNamespace,
  unresolvedNamespaceState,
} from "@/lib/installation/switch-state";
import { runSync } from "@/lib/queue/sync";
import {
  assertLegacyCustodySafe,
  completeCustodySwitch,
  inventoryCustody,
  sealCustodySwitch,
} from "@/lib/custody/protocol";

type GuardStep = "idle" | "choices" | "discard-confirm";

type PhotoCustodyAdapter = {
  blocked: boolean;
  onActivity: (busy: boolean) => void;
  onResolve: () => void;
};

export function LogoutGuard({ localPhotoCustody }: { localPhotoCustody?: PhotoCustodyAdapter }) {
  // The protected photo screen supplies this adapter. Its server route owns
  // trial enablement; this prop grants no identity or custody authority.
  if (localPhotoCustody) return <PhotoCustodyLogout adapter={localPhotoCustody} />;
  return <LegacyLogoutGuard />;
}

function PhotoCustodyLogout({ adapter }: { adapter: PhotoCustodyAdapter }) {
  const { namespace, loading, error } = useActiveNamespace();
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => (namespace ? (installationRuntime.capture(namespace)?.generation ?? null) : null),
    () => null,
  );
  const [review, setReview] = useState<{
    generation: number;
    inventory: Awaited<ReturnType<typeof inventoryCustody>>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const running = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (running.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      mounted.current = false;
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, []);
  const run = async (finish: boolean) => {
    if (running.current || adapter.blocked || !namespace || loading || error) return;
    const token = installationRuntime.capture(namespace);
    if (!token) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    setReview(null);
    adapter.onActivity(true);
    try {
      if (finish) {
        await completeCustodySwitch(namespace, token, resolveActiveNamespace, async () => {
          // D alone authorizes this callback, after fresh inventory and durable seal.
          if (!mounted.current) throw new Error("logout_view_closed");
          await syncedDerivativeCache.clearAll();
          const result = await completeGuardedSignOut();
          if (!result.ok) throw new Error("sign_out_result_unknown");
        });
        // Do not invalidate the runtime or navigate from inside D's callback:
        // its completion transaction must finish first. Any rejection stays unknown.
        if (mounted.current) window.location.replace("/login");
      } else {
        const inventory = await inventoryCustody(namespace, token, resolveActiveNamespace);
        const current = installationRuntime.capture(namespace);
        if (mounted.current && current) setReview({ generation: current.generation, inventory });
      }
    } catch {
      if (mounted.current)
        setMessage(
          "ログアウトの完了は確認できません。原本と保全記録を保持しています。元の本人情報で再確認し、保全状況を読み直してください。結果不明の処理は自動再試行しません。",
        );
    } finally {
      running.current = false;
      adapter.onActivity(false);
      if (mounted.current) setBusy(false);
    }
  };
  const visible = !loading && !error && generation !== null && generation === review?.generation;
  const disabled = busy || adapter.blocked || loading || error || generation === null;
  return (
    <section aria-label="写真保全と安全なログアウト" className="space-y-3 rounded border p-3">
      <button type="button" disabled={disabled} onClick={() => void run(false)}>
        {busy ? "安全確認中…" : "ログアウト"}
      </button>
      {visible ? (
        <div role="dialog" aria-label="保全とログアウトの解決" className="space-y-3">
          <p>
            {review.inventory.total > 0
              ? "未解決の写真・draft・Queueまたは中断記録があります。安全な退避・保全状況を確認してください。"
              : "保全状況を確認しました。ログアウト時にもう一度、本人情報と保管状況を確認します。"}
          </p>
          {review.inventory.switch_completion_unknown ? (
            <p>
              前回のログアウト結果は不明です。永続保護を維持し、下の別操作でのみ再確認・再試行します。
            </p>
          ) : null}
          <p>
            この写真保全画面には同期経路がありません。写真の送信は行いません。安全な退避または中止を選んでください。
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setReview(null);
              adapter.onResolve();
            }}
          >
            安全な退避・保全状況の確認へ進む
          </button>
          <p>
            全必要ファイルの保存先確認と隔離は退避画面で行います。個別写真の確認・外部manifest照合は代用になりません。retention-only原本は保持を続けます。
          </p>
          <button type="button" disabled={disabled} onClick={() => void run(true)}>
            保管状況を再確認してログアウト
          </button>
          <button type="button" disabled={disabled} onClick={() => setReview(null)}>
            ログアウトを中止する
          </button>
        </div>
      ) : null}
      {message ? <p role="alert">{message}</p> : null}
    </section>
  );
}

function LegacyLogoutGuard() {
  const { namespace, loading, error: namespaceError } = useActiveNamespace();
  const [step, setStep] = useState<GuardStep>("idle");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  const finishSignOut = async () => {
    await syncedDerivativeCache.clearAll();
    const result = await completeGuardedSignOut();
    if (!result.ok) throw new Error("sign_out_failed");
    if (namespace) installationRuntime.invalidate(namespace);
    // A full document replacement is intentional: no provider, Supabase client, or
    // obsolete auth-context generation may survive the identity boundary.
    window.location.replace("/login");
  };

  const requestLogout = async () => {
    if (!namespace) {
      setMessage(
        loading
          ? "端末内データを確認しています。しばらくお待ちください。"
          : "端末内データの安全確認ができないため、ログアウトできません。",
      );
      return;
    }
    setBusy(true);
    setMessage(undefined);
    try {
      let unresolved = 0;
      await installationRuntime.withIdentitySwitchLock(
        namespace,
        async (context) => {
          await assertLegacyCustodySafe(namespace, context);
          const state = await unresolvedNamespaceState(namespace);
          unresolved = state.total;
          if (state.total === 0) {
            await context.revalidate();
            await assertLegacyCustodySafe(namespace, context);
            context.assertCurrent();
            await sealCustodySwitch(namespace, context);
            await finishSignOut();
          }
        },
        resolveActiveNamespace,
      );
      if (unresolved > 0) {
        installationRuntime.unfreeze(namespace);
        setStep("choices");
      }
    } catch {
      installationRuntime.unfreeze(namespace);
      setMessage("安全にログアウトできませんでした。未送信データを確認してください。");
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async () => {
    if (!namespace) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await runSync(namespace);
      const state = await unresolvedNamespaceState(namespace);
      if (state.total > 0) {
        setMessage("未送信データをすべて送信できませんでした。ログイン状態を維持します。");
        return;
      }
      await requestLogout();
    } catch {
      setMessage("同期を完了できませんでした。ログイン状態を維持します。");
    } finally {
      setBusy(false);
    }
  };

  const exportNow = async () => {
    if (!namespace) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await installationRuntime.withIdentitySwitchLock(
        namespace,
        async (context) => {
          await assertLegacyCustodySafe(namespace, context);
          await context.revalidate();
          const { artifact, filename } = await exportAndIsolateNamespace(namespace);
          const url = URL.createObjectURL(artifact);
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = filename;
          anchor.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
          await context.revalidate();
          await assertLegacyCustodySafe(namespace, context);
          context.assertCurrent();
          await sealCustodySwitch(namespace, context);
          await finishSignOut();
        },
        resolveActiveNamespace,
      );
    } catch {
      installationRuntime.unfreeze(namespace);
      setMessage("書き出しを完了できませんでした。ログイン状態を維持します。");
    } finally {
      setBusy(false);
    }
  };

  const discardNow = async () => {
    if (!namespace) return;
    setBusy(true);
    setMessage(undefined);
    try {
      await installationRuntime.withIdentitySwitchLock(
        namespace,
        async (context) => {
          await assertLegacyCustodySafe(namespace, context);
          await context.revalidate();
          await discardNamespaceUnresolved(namespace);
          await context.revalidate();
          await assertLegacyCustodySafe(namespace, context);
          context.assertCurrent();
          await sealCustodySwitch(namespace, context);
          await finishSignOut();
        },
        resolveActiveNamespace,
      );
    } catch {
      installationRuntime.unfreeze(namespace);
      setMessage("破棄を完了できませんでした。ログイン状態を維持します。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={() => void requestLogout()}
        disabled={busy || loading || namespaceError}
        className="rounded-md border border-current/30 px-3 py-2 text-sm disabled:opacity-60"
      >
        {busy ? "確認中…" : "ログアウト"}
      </button>
      {step === "choices" ? (
        <div
          role="dialog"
          aria-label="未送信データの解決"
          className="fixed inset-x-3 top-20 z-50 mx-auto max-w-md rounded-lg border border-amber-500 bg-white p-4 text-slate-900 shadow-xl"
        >
          <h2 className="font-semibold">未送信データがあります</h2>
          <p className="mt-2 text-sm">
            ログアウト前に、送信・書き出し・破棄のいずれかを完了してください。
          </p>
          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void syncNow()}
              className="rounded-md bg-accent px-3 py-2 text-white"
            >
              今すぐ送信
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void exportNow()}
              className="rounded-md border px-3 py-2"
            >
              書き出して隔離
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setStep("discard-confirm")}
              className="rounded-md border border-red-500 px-3 py-2 text-red-700"
            >
              端末内データを破棄
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setStep("idle")}
              className="px-3 py-2 text-sm"
            >
              キャンセル
            </button>
          </div>
        </div>
      ) : null}
      {step === "discard-confirm" ? (
        <div
          role="alertdialog"
          aria-label="未送信データの破棄確認"
          className="fixed inset-x-3 top-20 z-50 mx-auto max-w-md rounded-lg border border-red-500 bg-white p-4 text-slate-900 shadow-xl"
        >
          <h2 className="font-semibold text-red-700">未送信データを破棄しますか？</h2>
          <p className="mt-2 text-sm">
            この端末の現在の利用者に属する未送信データだけを削除します。元に戻せません。
          </p>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void discardNow()}
              className="rounded-md bg-red-700 px-3 py-2 text-white"
            >
              破棄してログアウト
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setStep("choices")}
              className="rounded-md border px-3 py-2"
            >
              戻る
            </button>
          </div>
        </div>
      ) : null}
      {message ? (
        <p role="alert" className="max-w-xs text-right text-xs text-red-700">
          {message}
        </p>
      ) : null}
    </div>
  );
}
