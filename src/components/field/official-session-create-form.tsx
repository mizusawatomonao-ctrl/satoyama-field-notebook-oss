"use client";

import { startTransition, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { createOfficialSession } from "@/lib/field/official-session-create-actions";
import {
  officialCreateFields,
  officialCreateStorageKey,
  operationFormData,
  readSavedCreateOperation,
  uncertainCreateMessage,
  type SavedCreateOperation,
  type OfficialCreateResult,
} from "@/lib/field/official-session-create-contract";
import type { LeaderProgram } from "@/lib/field/session-management-contract";
import { Field, FormError, inputClass, buttonClass, secondaryButtonClass } from "@/components/ui";

type Props = {
  programs: LeaderProgram[];
  sites: { id: string; name: string }[];
  siteId: string;
  locations: { id: string; label: string }[] | null;
  programId: string;
};
const subscribe = () => () => {};
export function OfficialSessionCreateForm(props: Props) {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const { namespace, loading } = useActiveNamespace();
  // Existing installation bootstrap already owns identity partitioning. Its
  // context ID stays local: no new identity props, RPC, or authority is added.
  const storageKey = namespace ? `${officialCreateStorageKey}:${namespace.auth_context_id}` : null;
  return mounted && !loading ? (
    <MountedCreateForm key={storageKey ?? "mounted-only"} {...props} storageKey={storageKey} />
  ) : (
    <p>フォームを準備中…</p>
  );
}

function MountedCreateForm({
  programs,
  sites,
  siteId,
  locations,
  programId,
  storageKey,
}: Props & { storageKey: string | null }) {
  const [initial] = useState(() => {
    try {
      if (!storageKey) return { saved: null, available: false };
      return {
        saved: readSavedCreateOperation(sessionStorage.getItem(storageKey)),
        available: true,
      };
    } catch {
      return { saved: null, available: false };
    }
  });
  const [id, setId] = useState(() => initial.saved?.id ?? crypto.randomUUID());
  const [operation, setOperation] = useState<SavedCreateOperation | null>(initial.saved);
  const [mode, setMode] = useState(initial.saved?.values.start_mode ?? "server_time");
  const [error, setError] = useState<string | undefined>(
    initial.saved ? uncertainCreateMessage : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [storageAvailable, setStorageAvailable] = useState(initial.available);
  const inFlight = useRef(false);

  function newOperation() {
    // Explicit abandonment can leave a committed Session. Never rotate on an error.
    try {
      if (storageKey) sessionStorage.removeItem(storageKey);
    } catch {
      /* mounted retry still works */
    }
    setOperation(null);
    setId(crypto.randomUUID());
    setError(undefined);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!id || inFlight.current) return;
    const data = new FormData(event.currentTarget);
    const attempt = operation ?? {
      id,
      values: Object.fromEntries(
        officialCreateFields.map((key) => [key, String(data.get(key) ?? "")]),
      ) as SavedCreateOperation["values"],
    };
    // Freeze and persist BEFORE dispatch. A reload while waiting restores the
    // exact request, even if the server committed and the HTTP response was lost.
    setOperation(attempt);
    try {
      if (storageKey) sessionStorage.setItem(storageKey, JSON.stringify(attempt));
    } catch {
      setStorageAvailable(false);
    }
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        new Promise<OfficialCreateResult>((resolve, reject) => {
          startTransition(() => {
            void createOfficialSession(operationFormData(attempt)).then(resolve, reject);
          });
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), 30_000);
        }),
      ]);
      if ("redirectTo" in result) {
        // Keep the snapshot until the fresh authoritative destination mounts.
        try {
          if (storageKey)
            sessionStorage.setItem(
              storageKey,
              JSON.stringify({ ...attempt, surveyId: result.surveyId }),
            );
        } catch {
          /* mounted success still works */
        }
        window.location.assign(result.redirectTo);
      } else {
        if (result.kind === "disposed") {
          setOperation(null);
          try {
            if (storageKey) sessionStorage.removeItem(storageKey);
          } catch {
            // The durable terminal still prevents the original operation from replaying.
          }
        }
        setError(result.error);
      }
    } catch {
      setError(uncertainCreateMessage);
    } finally {
      clearTimeout(timer);
      inFlight.current = false;
      setBusy(false);
    }
  }

  const values = operation?.values;
  const effectiveSite = values?.site_id ?? siteId;
  const canRender = locations !== null && siteId !== "" && effectiveSite === siteId;
  return (
    <div className="space-y-5">
      <form action="/management/sessions/new" method="get" className="space-y-3">
        <fieldset disabled={!!operation || busy} className="space-y-3">
          <Field label="Program を選択">
            <select name="program" defaultValue={programId} className={inputClass}>
              {programs.map((p) => (
                <option key={p.program_id} value={p.program_id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="サイトを選択">
            <select name="site" required defaultValue={siteId} className={inputClass}>
              <option value="">選択してください</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <button className={secondaryButtonClass} type="submit">
            このサイトの地点を確認
          </button>
        </fieldset>
      </form>
      {operation && !canRender ? (
        <p className="text-sm">
          送信済みの操作があります。入力を変更せず再試行できます。
          {sites.some((s) => s.id === effectiveSite) ? (
            <a
              className="block text-accent"
              href={`/management/sessions/new?site=${effectiveSite}`}
            >
              送信済みのサイトを開く
            </a>
          ) : null}
        </p>
      ) : null}
      {canRender || operation ? (
        <form onSubmit={submit} className="space-y-3">
          <input type="hidden" name="site_id" value={effectiveSite} />
          <input type="hidden" name="client_sync_id" value={id} />
          <fieldset
            key={operation ? `submitted-${id}` : id}
            disabled={!!operation || busy || !id}
            className="space-y-3"
          >
            <Field label="公式セッションの Program">
              <select
                name="program_id"
                defaultValue={values?.program_id ?? programId}
                className={inputClass}
              >
                {programs.map((p) => (
                  <option key={p.program_id} value={p.program_id}>
                    {p.name}
                  </option>
                ))}
                {values?.program_id && !programs.some((p) => p.program_id === values.program_id) ? (
                  <option value={values.program_id}>送信済みの Program</option>
                ) : null}
              </select>
            </Field>
            <Field label="設定地点（任意）">
              <select
                name="location_id"
                defaultValue={values?.location_id ?? ""}
                className={inputClass}
              >
                <option value="">サイト全体（設定なし）</option>
                {(locations ?? []).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.label}
                  </option>
                ))}
                {values?.location_id && !locations?.some((l) => l.id === values.location_id) ? (
                  <option value={values.location_id}>送信済みの地点</option>
                ) : null}
              </select>
            </Field>
            <Field label="開始方法">
              <select
                name="start_mode"
                value={mode}
                onChange={(e) => setMode(e.target.value)}
                className={inputClass}
              >
                <option value="server_time">今、公式セッションを開始する</option>
                <option value="explicit">既に開始した実際の時刻を指定する</option>
              </select>
            </Field>
            <Field label="タイムゾーン">
              <input
                name="time_zone"
                required
                maxLength={64}
                defaultValue={values?.time_zone ?? "Asia/Tokyo"}
                className={inputClass}
              />
            </Field>
            {mode === "explicit" ? (
              <Field label="実際の開始日時">
                <input
                  name="started_at"
                  type="datetime-local"
                  step="1"
                  required
                  defaultValue={values?.started_at ?? ""}
                  className={inputClass}
                />
              </Field>
            ) : (
              <input name="started_at" type="hidden" value="" />
            )}
            <Field label="天候（任意）">
              <input
                name="weather"
                maxLength={200}
                defaultValue={values?.weather ?? ""}
                className={inputClass}
              />
            </Field>
            <Field label="気温 (℃)（任意）">
              <input
                name="air_temperature_c"
                type="number"
                step="0.01"
                min={-60}
                max={70}
                defaultValue={values?.air_temperature_c ?? ""}
                className={inputClass}
              />
            </Field>
            <Field label="メモ（任意）">
              <textarea
                name="notes"
                maxLength={4000}
                defaultValue={values?.notes ?? ""}
                className={inputClass}
              />
            </Field>
          </fieldset>
          <FormError message={error} />
          {operation ? (
            <p className="text-sm">
              送信内容を固定しています。結果が不明な場合、新しい操作を始めると別のセッションが作成される可能性があります。
            </p>
          ) : null}
          {!storageAvailable ? (
            <p className="text-sm">
              このブラウザでは再読み込み後の復元ができません。同じ画面で再試行してください。
            </p>
          ) : null}
          <button type="submit" disabled={busy || !id} className={buttonClass}>
            {busy ? "作成結果を確認中…" : operation ? "同じ操作を再試行" : "公式セッションを開始"}
          </button>
          {operation ? (
            <button
              type="button"
              disabled={busy}
              onClick={newOperation}
              className={secondaryButtonClass}
            >
              新しい操作として入力を変更
            </button>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
