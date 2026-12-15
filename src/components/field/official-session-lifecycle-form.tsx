"use client";

import {
  startTransition,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import {
  endOfficialSession,
  correctOfficialSessionFieldEnd,
} from "@/lib/field/official-session-lifecycle-actions";
import {
  lifecycleRequestSchema,
  lifecycleReceiptSchema,
  lifecycleStorageKey,
  lifecycleMatchesContext,
  receiptMatchesRequest,
  readSavedLifecycleOperation,
  uncertainLifecycleMessage,
  deniedLifecycleMessage,
  type LifecycleContext,
  type LifecycleKind,
  type LifecycleRequest,
  type LifecycleResult,
  type SavedLifecycleOperation,
} from "@/lib/field/official-session-lifecycle-contract";
import { instantToWallTime, wallTimeToInstant } from "@/lib/time/zoned";
import { Field, FormError, inputClass, buttonClass, secondaryButtonClass } from "@/components/ui";

type Props = { kind: LifecycleKind; context: LifecycleContext; children?: ReactNode };
const subscribe = () => () => {};
// A lost end response can leave an already-ended Session with a pending request.
// Keep recovery discoverable from context without offering a new end operation.
export function OfficialSessionLifecycleRecovery({ surveyId }: { surveyId: string }) {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const { namespace, loading } = useActiveNamespace();
  return mounted && !loading && namespace ? (
    <LifecycleRecovery
      key={`${namespace.auth_context_id}:${surveyId}`}
      surveyId={surveyId}
      storageKey={lifecycleStorageKey(namespace.auth_context_id, "end", surveyId)}
    />
  ) : null;
}
function LifecycleRecovery({ surveyId, storageKey }: { surveyId: string; storageKey: string }) {
  const [pending] = useState(() => {
    try {
      const saved = readSavedLifecycleOperation(sessionStorage.getItem(storageKey));
      return saved?.request.kind === "end" && saved.request.survey_id === surveyId;
    } catch {
      return false;
    }
  });
  return pending ? (
    <a className="block text-accent" href={`/management/sessions/${surveyId}/end`}>
      保存した終了操作の結果を確認・再試行
    </a>
  ) : null;
}
export function OfficialSessionLifecycleForm(props: Props) {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const { namespace, loading } = useActiveNamespace();
  const key = namespace
    ? lifecycleStorageKey(namespace.auth_context_id, props.kind, props.context.survey_id)
    : null;
  if (mounted && !loading && !namespace)
    return (
      <>
        {props.children}
        <p>操作の Account 区分を確認できません。再読み込みしてください。</p>
      </>
    );
  return mounted && !loading ? (
    <MountedLifecycleForm
      key={key ?? `${props.kind}:${props.context.survey_id}`}
      {...props}
      storageKey={key}
    />
  ) : (
    <>
      {props.children}
      <p>フォームを準備中…</p>
    </>
  );
}

function MountedLifecycleForm({
  kind,
  context,
  children,
  storageKey,
}: Props & { storageKey: string | null }) {
  const router = useRouter();
  const [initial] = useState(() => {
    try {
      if (!storageKey) return { saved: null, available: false, corrupt: false };
      const raw = sessionStorage.getItem(storageKey);
      const saved = readSavedLifecycleOperation(raw);
      const correctTarget =
        saved?.request.survey_id === context.survey_id && saved.request.kind === kind;
      return {
        saved: correctTarget ? saved : null,
        available: true,
        corrupt: raw !== null && !correctTarget,
      };
    } catch {
      return { saved: null, available: false, corrupt: false };
    }
  });
  const [operation, setOperation] = useState<SavedLifecycleOperation | null>(initial.saved);
  const [id, setId] = useState(() => initial.saved?.request.operation_id ?? crypto.randomUUID());
  const [mode, setMode] = useState(
    initial.saved?.request.kind === "end" ? initial.saved.request.field_end_mode : "known",
  );
  const [error, setError] = useState<string | undefined>(
    initial.saved ? uncertainLifecycleMessage : undefined,
  );
  const [blocked, setBlocked] = useState(false);
  const [corrupt, setCorrupt] = useState(initial.corrupt);
  const [storageAvailable, setStorageAvailable] = useState(initial.available);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const confirmed = !!operation?.receipt && lifecycleMatchesContext(operation.receipt, context);
  useEffect(() => {
    if (!confirmed || !operation || !storageKey) return;
    try {
      const current = readSavedLifecycleOperation(sessionStorage.getItem(storageKey));
      if (
        current?.receipt &&
        JSON.stringify(current) === JSON.stringify(operation) &&
        lifecycleMatchesContext(current.receipt, context)
      )
        sessionStorage.removeItem(storageKey);
    } catch {
      /* no other operation is removed; mounted confirmation stays valid */
    }
  }, [confirmed, operation, storageKey, context]);

  function newOperation() {
    // Deliberate abandonment, never automatic UUID rotation after uncertainty.
    try {
      if (storageKey) {
        const raw = sessionStorage.getItem(storageKey);
        const saved = readSavedLifecycleOperation(raw);
        if (
          (saved && saved.request.operation_id === operation?.request.operation_id) ||
          (corrupt && raw !== null)
        )
          sessionStorage.removeItem(storageKey);
      }
    } catch {
      setStorageAvailable(false);
    }
    setOperation(null);
    setCorrupt(false);
    setId(crypto.randomUUID());
    setError(undefined);
    router.refresh();
  }
  function persist(op: SavedLifecycleOperation) {
    try {
      if (storageKey) sessionStorage.setItem(storageKey, JSON.stringify(op));
    } catch {
      setStorageAvailable(false);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || blocked || corrupt || operation?.receipt) return;
    const data = new FormData(event.currentTarget);
    let request: LifecycleRequest;
    if (operation) request = operation.request;
    else {
      const time = wallTimeToInstant(String(data.get("field_ended_at") ?? ""), context.time_zone);
      const raw =
        kind === "end"
          ? {
              kind,
              survey_id: context.survey_id,
              operation_id: id,
              reason: data.get("reason"),
              field_end_mode: mode,
              field_ended_at: mode === "unknown" ? null : time?.toISOString(),
              field_end_unknown_reason:
                mode === "unknown" ? data.get("field_end_unknown_reason") : null,
            }
          : {
              kind,
              survey_id: context.survey_id,
              operation_id: id,
              reason: data.get("reason"),
              expected_field_end_version: context.field_end_version,
              field_ended_at: time?.toISOString(),
              source: data.get("source"),
            };
      const parsed = lifecycleRequestSchema.safeParse(raw);
      if (!parsed.success) {
        setError("現地終了時刻・理由・根拠を確認してください。");
        return;
      }
      request = parsed.data;
    }
    const attempt: SavedLifecycleOperation = { request };
    setOperation(attempt);
    persist(attempt); // fixed request BEFORE dispatch
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        new Promise<LifecycleResult>((resolve, reject) =>
          startTransition(() => {
            void (
              kind === "end" ? endOfficialSession(request) : correctOfficialSessionFieldEnd(request)
            ).then(resolve, reject);
          }),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), 30_000);
        }),
      ]);
      if (!alive.current) return;
      if ("receipt" in result) {
        const parsed = lifecycleReceiptSchema.safeParse(result.receipt);
        if (!parsed.success || !receiptMatchesRequest(parsed.data, request)) {
          setError(uncertainLifecycleMessage);
          return;
        }
        const completed = { request, receipt: parsed.data };
        persist(completed);
        setOperation(completed);
        router.refresh(); // success waits for this fresh authorized context
      } else {
        setError(result.error);
        if (result.kind === "denied") {
          setBlocked(true);
          router.refresh();
        }
      }
    } catch {
      if (alive.current) setError(uncertainLifecycleMessage);
    } finally {
      clearTimeout(timer);
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  if (blocked) return <FormError message={deniedLifecycleMessage} />;
  const request = operation?.request;
  const editable = kind === "end" ? context.state === "open" : context.ended_at !== null;
  const wall = request?.field_ended_at
    ? instantToWallTime(request.field_ended_at, context.time_zone, true)
    : "";
  return (
    <div className="space-y-5">
      {children}
      {confirmed ? (
        <p role="status">
          {kind === "end"
            ? "公式セッションの記録受付を終了しました。"
            : "根拠に基づき現地終了時刻を訂正しました。"}
        </p>
      ) : (
        <>
          <p className="text-sm">
            現地終了時刻は実際の調査終了です。記録受付終了はサーバーが決める書き込みの締切です。両者は別の時刻です。
          </p>
          {kind === "end" ? (
            <p className="text-sm">
              終了が確定するとサーバーへの記録受付が閉じます。端末に未送信の記録が残っている場合、後の同期は拒否されることがあります。この操作は未送信データをアップロード・受付・削除しません。オフライン再送や
              72 時間の受付例外は保証しません。
            </p>
          ) : (
            <p className="text-sm">
              根拠を伴う事実の訂正です。記録受付終了時刻を変えず、書き込みを再開しません。観察の無効化・科学的採用・受付期間の延長は行いません。
            </p>
          )}
          {!storageAvailable ? (
            <p className="text-sm">
              この端末では操作の保存を利用できません。同じページ内では再試行できますが、再読み込み後の復元はできません。
            </p>
          ) : null}
          {corrupt ? (
            <p role="alert">
              保存した操作を読み取れません。送信は停止しています。管理情報を確認し、以前の操作を破棄して新しい操作を始めてください。
            </p>
          ) : null}
          {operation?.receipt ? (
            <p role="alert">
              操作の応答は受け取りましたが、現在の管理情報との一致を確認できません。管理情報を更新して確認してください。
            </p>
          ) : editable || operation ? (
            <form onSubmit={submit} className="space-y-3">
              <input type="hidden" name="survey_id" value={context.survey_id} />
              <input type="hidden" name="operation_id" value={id} />
              {kind === "correct" ? (
                <input
                  type="hidden"
                  name="expected_field_end_version"
                  value={
                    request?.kind === "correct"
                      ? request.expected_field_end_version
                      : context.field_end_version
                  }
                />
              ) : null}
              <fieldset
                key={request ? `frozen-${id}` : id}
                disabled={!!request || busy || corrupt}
                className="space-y-3"
              >
                {kind === "end" ? (
                  <Field label="現地終了時刻の確認">
                    <select
                      name="field_end_mode"
                      value={mode}
                      onChange={(e) => setMode(e.target.value as "known" | "unknown")}
                      className={inputClass}
                    >
                      <option value="known">実際の現地終了時刻が判明している</option>
                      <option value="unknown">例外：現地終了時刻が不明</option>
                    </select>
                  </Field>
                ) : null}
                {kind === "correct" || mode === "known" ? (
                  <Field label="実際の現地終了日時">
                    <input
                      type="datetime-local"
                      name="field_ended_at"
                      required
                      step={1}
                      defaultValue={wall}
                      className={inputClass}
                    />
                    <span className="text-xs opacity-60">
                      {context.time_zone} — 現地調査責任者に確認した時刻を入力してください。
                    </span>
                  </Field>
                ) : (
                  <Field label="時刻が不明な理由・確認元">
                    <textarea
                      name="field_end_unknown_reason"
                      required
                      maxLength={4000}
                      defaultValue={
                        request?.kind === "end" ? (request.field_end_unknown_reason ?? "") : ""
                      }
                      className={inputClass}
                    />
                  </Field>
                )}
                {kind === "correct" ? (
                  <Field label="根拠・確認元">
                    <textarea
                      name="source"
                      required
                      maxLength={4000}
                      defaultValue={request?.kind === "correct" ? request.source : ""}
                      className={inputClass}
                    />
                  </Field>
                ) : null}
                <Field
                  label={kind === "end" ? "記録受付を終了する理由" : "現地終了時刻を訂正する理由"}
                >
                  <textarea
                    name="reason"
                    required
                    maxLength={4000}
                    defaultValue={request?.reason ?? ""}
                    className={inputClass}
                  />
                </Field>
              </fieldset>
              <FormError message={error} />
              <button type="submit" disabled={busy || corrupt} className={buttonClass}>
                {busy
                  ? "送信中…"
                  : operation
                    ? "同じ操作を再試行"
                    : kind === "end"
                      ? "公式セッションの記録受付を終了"
                      : "根拠を記録して現地終了時刻を訂正"}
              </button>
            </form>
          ) : (
            <p>この状態では新しい{kind === "end" ? "終了" : "訂正"}操作を開始できません。</p>
          )}
          {operation || corrupt ? (
            <div className="space-y-2 text-sm">
              <p>
                以前の操作は既に確定している可能性があります。変更する前に管理情報を確認してください。新しい操作では別の
                UUID を使います。
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={newOperation}
                className={secondaryButtonClass}
              >
                以前の操作を破棄して新しい操作を開始
              </button>
            </div>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => router.refresh()}
            className={secondaryButtonClass}
          >
            管理情報を更新して確認
          </button>
        </>
      )}
      <a className="block text-accent" href={`/management/sessions/${context.survey_id}`}>
        公式セッション管理情報に戻る
      </a>
      {confirmed && context.ended_at ? (
        <a
          className="block text-accent"
          href={`/management/sessions/${context.survey_id}/field-end`}
        >
          現地終了時刻を訂正
        </a>
      ) : null}
    </div>
  );
}
