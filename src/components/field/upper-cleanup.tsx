"use client";

import Link from "next/link";
import { useRef, useState, useSyncExternalStore } from "react";
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { bindingKey, installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { withNativeMediaContext, type NativeMediaContext } from "@/lib/media/native-v2/browser";
import {
  upperOutput,
  upperInput,
  upperKinds,
  type UpperInput,
  type UpperKind,
  type UpperOutput,
} from "@/lib/test-delete/upper-contract";
import { secondaryButtonClass } from "@/components/ui";

const labels: Record<UpperKind, string> = {
  survey: "公式セッション",
  site: "サイト",
  location: "地点",
  program: "Program",
};
const storagePrefix = "satoyama.upper-cleanup.v1:";
const pendingChanged = "satoyama-upper-cleanup-pending";
type Inspection = Extract<UpperInput, { action: "inspect" }>;

function pendingKeys() {
  return Object.keys(localStorage).filter((key) => key.startsWith(storagePrefix));
}

function subscribePending(change: () => void) {
  window.addEventListener("storage", change);
  window.addEventListener(pendingChanged, change);
  return () => {
    window.removeEventListener("storage", change);
    window.removeEventListener(pendingChanged, change);
  };
}

function subscribeContext(change: () => void) {
  return installationRuntime.subscribe(change);
}

function removePending(key: string, requestId: string) {
  if (localStorage.getItem(key) === requestId) {
    localStorage.removeItem(key);
    window.dispatchEvent(new Event(pendingChanged));
  }
}

async function call(context: NativeMediaContext, input: UpperInput) {
  const headers = await context.headers();
  const response = await fetch("/api/test-delete", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: context.signal,
  });
  context.assertCurrent();
  return upperOutput.parse(await response.json());
}

async function withUpperContext<T>(work: (context: NativeMediaContext) => Promise<T>) {
  const signal = AbortSignal.timeout(12_000);
  const namespace = await resolveActiveNamespace(signal);
  if (!namespace || namespace.auth_kind !== "permanent") throw new Error("upper_unavailable");
  return withNativeMediaContext(namespace, signal, work);
}

export function UpperCleanupControl({
  kind,
  targetId,
  targetLabel,
}: {
  kind: UpperKind;
  targetId: string;
  targetLabel: string;
}) {
  const [state, setState] = useState<UpperOutput | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const preview = useRef<{ key: string; id: string; proof: string } | null>(null);
  const [token, setToken] = useState<ContextToken | null>(null);
  const isCurrent = useSyncExternalStore(
    subscribeContext,
    () => token !== null && installationRuntime.isCurrent(token),
    () => false,
  );
  const visible =
    isCurrent || state?.status === "unavailable" || state?.status === "needs_check" ? state : null;
  const listHref = kind === "site" || kind === "location" ? "/sites" : "/management/sessions";

  async function run(action: "preview" | "confirm" | "inspect") {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setState(null);
    try {
      const result = await withUpperContext(async (context) => {
        setToken(context.token);
        const key = `${storagePrefix}${bindingKey(context.token.namespace)}:${kind}:${targetId}`;
        return navigator.locks.request(key, { signal: context.signal }, async () => {
          context.assertCurrent();
          const saved = localStorage.getItem(key);
          const prior = preview.current;
          const requestId = saved ?? (prior?.key === key ? prior.id : crypto.randomUUID());
          const target = { scope: "upper" as const, kind, targetId, requestId };
          preview.current = null;

          if (action === "confirm") {
            if (prior?.key !== key || prior.id !== requestId)
              return { status: "review_again" } as const;
            localStorage.setItem(key, requestId);
            window.dispatchEvent(new Event(pendingChanged));
            const result = await call(context, {
              ...target,
              action,
              proof: prior.proof,
              confirmedUnused: true,
            });
            if (result.status === "done") removePending(key, requestId);
            return result;
          }
          if (action === "inspect" || (saved && visible?.status !== "needs_check")) {
            if (!saved) return { status: "review_again" } as const;
            const result = await call(context, { ...target, action: "inspect" });
            if (result.status === "done") removePending(key, requestId);
            return result;
          }
          const result = await call(context, { ...target, action: "preview" });
          if (result.status === "preview")
            preview.current = { key, id: requestId, proof: result.proof };
          return result;
        });
      });
      setState(result);
    } catch {
      setState({ status: action === "confirm" ? "needs_check" : "unavailable" });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <details className="my-2 space-y-2 text-sm">
      <summary>{labels[kind]}を整理</summary>
      {visible?.status === "done" ? (
        <>
          <p role="status">整理済み</p>
          <Link href={listHref} prefetch={false} className="block text-accent">
            一覧に戻る
          </Link>
        </>
      ) : visible?.status === "preview" ? (
        <div>
          <p>
            対象は「{visible.label}」です。この{labels[kind]}だけを削除します。
          </p>
          {kind === "survey" && <p>{targetLabel}</p>}
          {kind !== "survey" && <p className="break-all text-xs">対象ID {targetId}</p>}
          <p>保護された資料、別の項目、原本は保持されます。</p>
          <p>実地調査、他の利用者、研究、外部共有に使っていないことを確認してください。</p>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy}
            onClick={() => void run("confirm")}
          >
            この{labels[kind]}が未使用であることを確認して削除
          </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy}
            onClick={() => void run("preview")}
          >
            {visible?.status === "needs_check" || visible?.status === "review_again"
              ? "同じ依頼の対象を再確認"
              : "整理できるか確認"}
          </button>
          {visible?.status === "needs_check" && (
            <div className="space-y-2">
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={busy}
                onClick={() => void run("inspect")}
              >
                同じ依頼の結果を照会
              </button>
              <Link className="block text-accent" href={listHref} prefetch={false}>
                一覧から整理結果を確認
              </Link>
            </div>
          )}
          {visible && (
            <p role="status">
              {visible.status === "needs_check"
                ? "結果は未確認です。"
                : visible.status === "review_again"
                  ? "確認内容が変わったか期限が切れました。対象を再確認してください。"
                  : "現在この項目は整理できません。"}
            </p>
          )}
        </>
      )}
    </details>
  );
}

export function UpperCleanupRecovery({ group }: { group: "place" | "management" }) {
  const kinds: readonly UpperKind[] =
    group === "place" ? ["site", "location"] : ["survey", "program"];
  const hasPending = useSyncExternalStore(
    subscribePending,
    () => {
      try {
        return pendingKeys().some((key) => kinds.some((kind) => key.split(":").at(-2) === kind));
      } catch {
        return false;
      }
    },
    () => false,
  );
  const [result, setResult] = useState<"idle" | "none" | "unavailable">("idle");
  const [checked, setChecked] = useState<{ input: Inspection; outcome: UpperOutput }[]>([]);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<ContextToken | null>(null);
  const isCurrent = useSyncExternalStore(
    subscribeContext,
    () => token !== null && installationRuntime.isCurrent(token),
    () => false,
  );
  const visible = isCurrent ? checked : [];

  async function inspect() {
    setBusy(true);
    setChecked([]);
    try {
      const results = await withUpperContext(async (context) => {
        setToken(context.token);
        const prefix = `${storagePrefix}${bindingKey(context.token.namespace)}:`;
        const checks = [];
        for (const key of pendingKeys()) {
          if (!key.startsWith(prefix)) continue;
          const [kind, targetId] = key.slice(prefix.length).split(":");
          if (!upperKinds.some((type) => type === kind && kinds.includes(type))) continue;
          const parsed = upperInput.safeParse({
            scope: "upper",
            action: "inspect",
            kind,
            targetId,
            requestId: localStorage.getItem(key),
          });
          if (!parsed.success || parsed.data.action !== "inspect") continue;
          const outcome = await call(context, parsed.data).catch(
            () => ({ status: "unavailable" }) as const,
          );
          checks.push({ input: parsed.data, outcome });
        }
        for (const { input, outcome } of checks) {
          if (outcome.status === "done")
            removePending(`${prefix}${input.kind}:${input.targetId}`, input.requestId);
        }
        return checks;
      });
      setChecked(results);
      setResult(results.length ? "idle" : "none");
    } catch {
      setResult("unavailable");
    } finally {
      setBusy(false);
    }
  }

  if (!hasPending && visible.length === 0) return null;
  return (
    <section className="space-y-2 text-sm">
      {hasPending && (
        <button
          className={secondaryButtonClass}
          type="button"
          disabled={busy}
          onClick={() => void inspect()}
        >
          同じ依頼の整理結果を照会
        </button>
      )}
      {visible.map(({ input, outcome }) => (
        <p key={input.requestId} role="status">
          {labels[input.kind]} {input.targetId}{" "}
          {outcome.status === "done" ? "整理済み" : "結果は未確認です。"}
        </p>
      ))}
      {result !== "idle" && (
        <p role="status">
          {result === "none"
            ? "このログインで照会できる依頼はありません。"
            : "現在、整理結果を照会できません。"}
        </p>
      )}
    </section>
  );
}

export function UpperProgramCleanup() {
  const [result, setResult] = useState<UpperOutput | null>(null);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<ContextToken | null>(null);
  const isCurrent = useSyncExternalStore(
    subscribeContext,
    () => token !== null && installationRuntime.isCurrent(token),
    () => false,
  );
  async function load() {
    setBusy(true);
    setResult(null);
    try {
      setResult(
        await withUpperContext((context) => {
          setToken(context.token);
          return call(context, { scope: "upper", action: "programs" });
        }),
      );
    } catch {
      setResult({ status: "unavailable" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-2">
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={busy}
        onClick={() => void load()}
      >
        Programの整理候補を確認
      </button>
      {isCurrent && result?.status === "programs" ? (
        result.programs.length ? (
          <ul>
            {result.programs.map((program) => (
              <li key={program.id}>
                {program.name}
                <UpperCleanupControl
                  kind="program"
                  targetId={program.id}
                  targetLabel={program.name}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p role="status">整理候補はありません。</p>
        )
      ) : result?.status === "unavailable" ? (
        <p role="status">管理情報を利用できません。</p>
      ) : null}
    </section>
  );
}
