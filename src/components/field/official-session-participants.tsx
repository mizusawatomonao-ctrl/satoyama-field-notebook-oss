"use client";
import {
  startTransition,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { useRouter } from "next/navigation";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import {
  Card,
  Field,
  FormError,
  inputClass,
  buttonClass,
  secondaryButtonClass,
} from "@/components/ui";
import { formatInstant, instantToWallTime, wallTimeToInstant } from "@/lib/time/zoned";
import {
  sessionRosterSchema,
  type SafeRosterEntry,
  type SessionRoster,
} from "@/lib/field/session-management-contract";
import {
  membershipRequestSchema,
  membershipSnapshotSchema,
  membershipPreparedSchema,
  membershipMutationResultSchema,
  membershipReconciliationResultSchema,
  participantCodeSchema,
  participantCodeMessage,
  membershipDeniedMessage,
  membershipInvalidMessage,
  membershipUncertainMessage,
  membershipStorageMessage,
  reconciliationMessages,
  effectiveMembershipLabels,
  type MembershipRequest,
} from "@/lib/field/official-session-membership-contract";
import {
  loadMembershipEvidence,
  persistMembershipEvidence,
  clearMembershipEvidence,
  type SavedMembershipEvidence,
} from "@/lib/field/official-session-membership-storage";
import {
  verifyOfficialSessionParticipant,
  prepareOfficialSessionMembership,
  mutateOfficialSessionMembership,
  reconcileOfficialSessionMembership,
  refreshOfficialSessionRoster,
} from "@/lib/field/official-session-membership-actions";

type Props = {
  surveyId: string;
  state: "open" | "ended" | "archived";
  timeZone: string;
  roster: SessionRoster | null;
};
const subscribe = () => () => {};
// A stalled action can also stall Next's action queue. Read timeouts keep the
// evidence unresolved and the reconciliation controls recoverable; never replay.
async function boundedRead<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Unavailable")), 15_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function instant(value: string, zone: string) {
  // Include numeric offset as well as the Session zone when DST makes wall times ambiguous.
  const offset =
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(new Date(value))
      .find((p) => p.type === "timeZoneName")?.value ?? "";
  return `${formatInstant(value, zone, true, true)} ${offset}`;
}
function Roster({
  roster,
  controls,
}: {
  roster: SessionRoster | null;
  controls?: (e: SafeRosterEntry) => React.ReactNode;
}) {
  if (!roster) return <p role="alert">現在このセッションの参加者一覧を確認できません。</p>;
  return (
    <div className="space-y-3">
      <p className="text-sm">状態の評価時刻: {instant(roster.evaluated_at, roster.time_zone)}</p>
      {roster.entries.length === 0 ? <p>参加者は登録されていません。</p> : null}
      {roster.entries.map((e) => (
        <article
          key={e.participant_code}
          data-participant-code={e.participant_code}
          className="space-y-2 rounded border p-3"
        >
          <p className="break-all">参加者コード: {e.participant_code}</p>
          <dl className="text-sm">
            <dt>役割</dt>
            <dd>{e.role}</dd>
            <dt>保存された状態</dt>
            <dd>{e.stored_status}</dd>
            <dt>現在の有効状態</dt>
            <dd>
              {effectiveMembershipLabels[e.effective_status]} ({e.effective_status})
            </dd>
            <dt>有効開始</dt>
            <dd>{instant(e.valid_from, roster.time_zone)}</dd>
            <dt>有効期限</dt>
            <dd>{e.valid_until ? instant(e.valid_until, roster.time_zone) : "無期限"}</dd>
            <dt>generation</dt>
            <dd>{e.generation}</dd>
          </dl>
          {controls?.(e)}
        </article>
      ))}
    </div>
  );
}
export function OfficialSessionParticipants(props: Props) {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const { namespace, loading } = useActiveNamespace();
  return (
    <Card title="参加者管理">
      <p className="text-sm">
        参加者コードは本人から受け取った UUID です。認証、招待、本人確認や権限の証明にはなりません。
      </p>
      {mounted && !loading && namespace ? (
        <ParticipantManager
          key={`${namespace.auth_context_id}:${props.surveyId}`}
          {...props}
          namespace={namespace.auth_context_id}
        />
      ) : (
        <>
          <Roster roster={props.roster} />
          {mounted && !loading ? (
            <p>操作の Account 区分を確認できません。再読み込みしてください。</p>
          ) : null}
        </>
      )}
    </Card>
  );
}
function ParticipantManager({
  surveyId,
  state: initialState,
  timeZone,
  roster: initialRoster,
  namespace,
}: Props & { namespace: string }) {
  const router = useRouter();
  const [initial] = useState(() => {
    try {
      return {
        saved: loadMembershipEvidence(sessionStorage, namespace, surveyId),
        available: true,
      };
    } catch {
      return { saved: [] as SavedMembershipEvidence[], available: false };
    }
  });
  const [saved, setSaved] = useState(initial.saved);
  const pending = useRef(initial.saved);
  const [available, setAvailable] = useState(initial.available);
  const [roster, setRoster] = useState(initialRoster);
  const [state, setState] = useState(initialState);
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const alive = useRef(true);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [editor, setEditor] = useState<{
    code: string;
    mutation: MembershipRequest["mutation"];
    entry: SafeRosterEntry | null;
  } | null>(null);
  const [confirmed, setConfirmed] = useState<MembershipRequest | null>(null);
  const [abandon, setAbandon] = useState<string | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // RSC refresh can update lifecycle/roster; local state is updated by safe read actions too.
  const manageable = state !== "archived" && initialState !== "archived";
  const viewerOnly = state === "ended" || initialState === "ended";
  const confirmationAllowed =
    confirmed &&
    (!viewerOnly || confirmed.mutation === "revoke" || confirmed.intent.role === "viewer");
  const blocked = busy || saved.length > 0 || !available || !roster;
  function replaceSaved(next: SavedMembershipEvidence[]) {
    pending.current = next;
    setSaved(next);
  }
  function begin() {
    if (flight.current) return false;
    flight.current = true;
    setBusy(true);
    setError(undefined);
    return true;
  }
  function finish() {
    flight.current = false;
    if (alive.current) setBusy(false);
  }
  async function refresh() {
    try {
      const result = await boundedRead(refreshOfficialSessionRoster({ survey_id: surveyId }));
      if (!alive.current) return;
      const parsed = sessionRosterSchema.safeParse(result?.roster);
      setRoster(parsed.success ? parsed.data : null);
      if (result) setState(result.state);
      router.refresh();
    } catch {
      // An acknowledged mutation/matching record stays acknowledged even if
      // the subsequent current-roster read fails. It is never reclassified.
      if (alive.current) setRoster(null);
    }
  }
  function clear(s: SavedMembershipEvidence) {
    try {
      if (!clearMembershipEvidence(sessionStorage, s)) return false;
      replaceSaved(pending.current.filter((p) => p.key !== s.key));
      return true;
    } catch {
      return false;
    }
  }
  async function reconcile(s: SavedMembershipEvidence) {
    if (!s.snapshot) return;
    try {
      const parsed = membershipReconciliationResultSchema.safeParse(
        await boundedRead(reconcileOfficialSessionMembership(s.snapshot)),
      );
      if (!alive.current) return;
      const result = parsed.success
        ? parsed.data
        : { kind: "access-unavailable" as const, roster: null };
      setRoster(result.roster);
      setMessage(reconciliationMessages[result.kind]);
      if (result.kind === "matching-recorded") {
        if (!clear(s))
          setError(
            "確認情報を消去できません。変更の再送は行いません。再読み込みして確認してください。",
          );
        await refresh();
      }
    } catch {
      if (alive.current) {
        setRoster(null);
        setMessage(reconciliationMessages["access-unavailable"]);
      }
    }
  }
  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || !manageable || !begin()) return;
    const code = participantCodeSchema.safeParse(
      new FormData(event.currentTarget).get("participant_code"),
    );
    try {
      if (
        !code.success ||
        (await boundedRead(
          verifyOfficialSessionParticipant({
            survey_id: surveyId,
            participant_code: code.data,
          }),
        )) !== true
      ) {
        if (alive.current) setError(participantCodeMessage);
        return;
      }
      if (!alive.current) return;
      const entry = roster?.entries.find((m) => m.participant_code === code.data) ?? null;
      setEditor({
        code: code.data,
        mutation: entry?.stored_status === "active" ? "change" : "grant",
        entry,
      });
      setConfirmed(null);
      setMessage(undefined);
    } catch {
      if (alive.current) setError(participantCodeMessage);
    } finally {
      finish();
    }
  }
  function requestConfirmation(request: MembershipRequest) {
    if (flight.current || pending.current.length || !manageable) return;
    if (viewerOnly && request.mutation !== "revoke" && request.intent.role !== "viewer") return;
    setConfirmed(request);
    setError(undefined);
  }
  async function submit() {
    if (
      !confirmed ||
      !confirmationAllowed ||
      blocked ||
      !manageable ||
      pending.current.length ||
      !begin()
    )
      return;
    let evidence: SavedMembershipEvidence | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fresh = membershipPreparedSchema.safeParse(
        await boundedRead(prepareOfficialSessionMembership(confirmed)),
      );
      if (!alive.current) return;
      if (!fresh.success) {
        setConfirmed(null);
        setError(membershipDeniedMessage);
        await refresh();
        return;
      }
      const snapshot = membershipSnapshotSchema.parse({
        ...confirmed,
        version: 1,
        pre: fresh.data.pre,
      });
      try {
        evidence = persistMembershipEvidence(sessionStorage, namespace, snapshot);
      } catch {
        setAvailable(false);
        setError(membershipStorageMessage);
        return;
      }
      replaceSaved([...pending.current, evidence]);
      // Synchronous guard already set before any await. Snapshot persisted before exactly ONE dispatch.
      const raw = await Promise.race([
        mutateOfficialSessionMembership(snapshot),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Uncertain")), 15_000);
        }),
      ]);
      if (!alive.current) return;
      const parsed = membershipMutationResultSchema.safeParse(raw);
      const result = parsed.success ? parsed.data : { kind: "uncertain" as const };
      setEditor(null);
      setConfirmed(null);
      if (result.kind === "success") {
        setMessage("参加権限の変更が正常に応答しました。");
        if (!clear(evidence))
          setError("確認情報を消去できません。再送せず再読み込みして確認してください。");
        await refresh();
      } else if (result.kind === "invalid" || result.kind === "denied") {
        // These outcomes only arise before RPC dispatch in the service.
        clear(evidence);
        setError(result.kind === "invalid" ? membershipInvalidMessage : membershipDeniedMessage);
        await refresh();
      } else {
        setMessage(membershipUncertainMessage);
        await reconcile(evidence);
      }
    } catch {
      if (alive.current) {
        setEditor(null);
        setConfirmed(null);
        if (evidence) {
          setMessage(membershipUncertainMessage);
          await reconcile(evidence);
        } else setError(membershipDeniedMessage);
      }
    } finally {
      if (timer) clearTimeout(timer);
      finish();
    }
  }
  async function abandonEvidence(s: SavedMembershipEvidence) {
    if (!begin()) return;
    try {
      if (!clear(s)) {
        setError("保存した確認情報を消去できません。再読み込みしてください。");
        return;
      }
      setAbandon(null);
      setEditor(null);
      setConfirmed(null);
      setMessage(undefined);
      await refresh(); // No old intent is reused; next operation must validate again.
    } catch {
      if (alive.current) {
        setRoster(null);
        setError(membershipDeniedMessage);
      }
    } finally {
      finish();
    }
  }
  return (
    <div className="space-y-4" data-testid="participant-management">
      <Roster
        roster={roster}
        controls={
          manageable
            ? (entry) => (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={blocked}
                    className={secondaryButtonClass}
                    onClick={() => {
                      setEditor({
                        code: entry.participant_code,
                        mutation: entry.stored_status === "active" ? "change" : "grant",
                        entry,
                      });
                      setConfirmed(null);
                      setMessage(undefined);
                    }}
                  >
                    {entry.stored_status === "active" ? "役割・期限を変更" : "参加権限を再付与"}
                  </button>
                  {entry.stored_status === "active" ? (
                    <button
                      type="button"
                      disabled={blocked}
                      className={secondaryButtonClass}
                      onClick={() => {
                        setEditor({ code: entry.participant_code, mutation: "revoke", entry });
                        setConfirmed(null);
                        setMessage(undefined);
                      }}
                    >
                      取消の内容を入力
                    </button>
                  ) : null}
                </div>
              )
            : undefined
        }
      />
      {!manageable ? <p>このセッションの参加者管理は読み取り専用です。</p> : null}
      {manageable && viewerOnly ? (
        <p>終了済みセッションには viewer の閲覧権限のみを付与できます。</p>
      ) : null}
      {!available ? <p role="alert">{membershipStorageMessage}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      <FormError message={error} />
      {saved.map((s) => (
        <div key={s.key} className="space-y-2 border p-3">
          <p role="alert">
            {s.snapshot
              ? `参加者コード ${s.snapshot.participant_code} の保存した不確定な操作があります。変更は再送しません。`
              : "保存した不確定な状態を読み取れません。送信は停止しています。"}
          </p>
          {s.snapshot ? (
            <button
              type="button"
              disabled={busy}
              className={secondaryButtonClass}
              onClick={() => {
                if (!begin()) return;
                startTransition(async () => {
                  try {
                    await reconcile(s);
                  } finally {
                    finish();
                  }
                });
              }}
            >
              現在の参加状態と変更記録を確認
            </button>
          ) : null}
          <p className="text-sm">
            以前の操作結果は特定できていません。確認情報の消去はサーバー変更の失敗を証明しません。新しい変更は別の
            generation・変更記録を作る可能性があります。
          </p>
          {abandon === s.key ? (
            <button
              type="button"
              disabled={busy}
              className={secondaryButtonClass}
              onClick={() => startTransition(() => abandonEvidence(s))}
            >
              警告を確認し、不確定な操作を終了
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              className={secondaryButtonClass}
              onClick={() => setAbandon(s.key)}
            >
              不確定な操作を終了し、現在状態から新しい操作を開始
            </button>
          )}
        </div>
      ))}
      {manageable && !editor ? (
        <form
          onSubmit={(e) => {
            void verify(e);
          }}
          className="space-y-2"
        >
          <Field label="本人から受け取った参加者コード">
            <input name="participant_code" required className={inputClass} disabled={blocked} />
          </Field>
          <button disabled={blocked} className={buttonClass}>
            参加者コードを確認
          </button>
        </form>
      ) : null}
      {manageable && editor && !confirmationAllowed ? (
        <MembershipEditor
          key={`${editor.code}:${editor.mutation}:${viewerOnly}`}
          {...editor}
          viewerOnly={viewerOnly}
          surveyId={surveyId}
          timeZone={timeZone}
          disabled={blocked}
          confirm={requestConfirmation}
          cancel={() => setEditor(null)}
        />
      ) : null}
      {manageable && confirmed && confirmationAllowed ? (
        <div className="space-y-3" data-testid="membership-confirmation">
          <p>変更内容を確認してください。</p>
          <p className="break-all">参加者コード: {confirmed.participant_code}</p>
          <p>
            操作:{" "}
            {confirmed.mutation === "revoke"
              ? "取消"
              : confirmed.mutation === "change"
                ? "役割・期限の変更"
                : "付与"}
          </p>
          {confirmed.mutation !== "revoke" ? (
            <>
              <p>役割: {confirmed.intent.role}</p>
              {viewerOnly ? (
                <p>
                  viewer は読み取り専用です。Observation
                  の編集、科学的なレビュー・採用、Program・Site
                  の管理権限、写真・メディアへのアクセスは付与されません。
                </p>
              ) : null}
              <p>開始: サーバーが変更を処理した時刻</p>
              <p>
                有効期限:{" "}
                {confirmed.intent.validity.mode === "until"
                  ? instant(confirmed.intent.validity.valid_until, timeZone)
                  : "無期限"}
              </p>
            </>
          ) : null}
          <p>入力した理由: {confirmed.intent.reason}</p>
          <p className="text-sm">
            端末の未送信データは残る場合があります。後の同期は現在のサーバー権限に従います。この操作はキューのアップロード・削除を行わず、72
            時間の受付例外は保証しません。
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              // Keep the busy update urgent through the post-save roster refresh.
              void submit();
            }}
          >
            <button disabled={blocked} className={buttonClass}>
              {busy
                ? "処理中…"
                : confirmed.mutation === "revoke"
                  ? "参加権限を取り消す"
                  : "確認した参加権限を保存"}
            </button>
          </form>
          <button
            type="button"
            disabled={blocked}
            className={secondaryButtonClass}
            onClick={() => setConfirmed(null)}
          >
            入力に戻る
          </button>
        </div>
      ) : null}
    </div>
  );
}
export function MembershipEditor({
  code,
  viewerOnly,
  mutation,
  entry,
  surveyId,
  timeZone,
  disabled,
  confirm,
  cancel,
}: {
  code: string;
  viewerOnly: boolean;
  mutation: MembershipRequest["mutation"];
  entry: SafeRosterEntry | null;
  surveyId: string;
  timeZone: string;
  disabled: boolean;
  confirm: (q: MembershipRequest) => void;
  cancel: () => void;
}) {
  const [mode, setMode] = useState("");
  const [error, setError] = useState<string>();
  const originalWall = entry?.valid_until
    ? instantToWallTime(entry.valid_until, timeZone, true)
    : "";
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (disabled) return;
    const data = new FormData(e.currentTarget);
    const submittedMode = data.get("validity_mode");
    const wall = data.get("valid_until")?.toString() ?? "";
    const at =
      wall && wall === originalWall
        ? entry!.valid_until
        : wallTimeToInstant(wall, timeZone)?.toISOString();
    const parsed = membershipRequestSchema.safeParse({
      survey_id: surveyId,
      participant_code: code,
      mutation,
      intent:
        mutation === "revoke"
          ? { role: null, start_mode: null, validity: null, reason: data.get("reason") }
          : {
              role: viewerOnly ? "viewer" : data.get("role"),
              start_mode: "server_time",
              reason: data.get("reason"),
              validity:
                submittedMode === "no_expiry"
                  ? { mode: submittedMode }
                  : { mode: submittedMode, valid_until: at },
            },
    });
    if (!parsed.success) {
      setError(membershipInvalidMessage);
      return;
    }
    setError(undefined);
    confirm(parsed.data);
  }
  return (
    <form onSubmit={submit} className="space-y-3" data-testid="membership-editor">
      <p className="break-all">確認対象の参加者コード: {code}</p>
      <fieldset disabled={disabled} className="space-y-3">
        {mutation !== "revoke" ? (
          <>
            <Field label="参加者の役割">
              <select
                name="role"
                defaultValue={viewerOnly ? "viewer" : (entry?.role ?? "viewer")}
                className={inputClass}
              >
                <option value="viewer">viewer</option>
                {!viewerOnly ? <option value="contributor">contributor</option> : null}
              </select>
            </Field>
            <p>有効開始はサーバーが変更を処理した時刻です。</p>
            <Field label="有効期限の指定">
              <select
                name="validity_mode"
                required
                value={mode}
                onChange={(e) => setMode(e.target.value)}
                className={inputClass}
              >
                <option value="">選択してください</option>
                <option value="until">期限を設定する</option>
                <option value="no_expiry">無期限</option>
              </select>
            </Field>
            {mode === "until" ? (
              <Field label={`有効期限の日時 (${timeZone})`}>
                <input
                  type="datetime-local"
                  name="valid_until"
                  required
                  step={1}
                  defaultValue={originalWall}
                  className={inputClass}
                />
              </Field>
            ) : null}
          </>
        ) : null}
        <Field label="参加権限を変更する理由">
          <textarea name="reason" required maxLength={4000} className={inputClass} />
        </Field>
      </fieldset>
      <FormError message={error} />
      <button disabled={disabled} className={buttonClass}>
        変更内容を確認
      </button>
      <button type="button" disabled={disabled} onClick={cancel} className={secondaryButtonClass}>
        入力を取り消す
      </button>
    </form>
  );
}
