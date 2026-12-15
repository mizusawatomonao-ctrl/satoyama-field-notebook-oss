"use client";

import { useActionState, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import { getQueueDb, namespacedRecordId, type ActiveNamespace } from "@/lib/queue/db";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { ObservationMediaSave, type DraftOriginal } from "@/lib/media/native-v2/observation-save";
import {
  ObservationSaveStore,
  type HeldObservationSave,
} from "@/lib/media/native-v2/observation-save-store";
import {
  ALLOWED_MIME_TYPES,
  IMAGE_MIME_TYPES,
  VIDEO_MIME_TYPES,
  validateMedia,
} from "@/lib/media/validate";
import { NATIVE_MAX_BYTES } from "@/lib/media/native-v2/contract";
import { finalizedDisplayCache } from "@/lib/media/finalized-display-cache";
import { extractFromBuffer } from "@/lib/media/metadata/extract";
import {
  buildTimeCandidates,
  resolveCandidateInstant,
  type TimeCandidate,
} from "@/lib/media/metadata/candidates";
import { instantToWallTime } from "@/lib/time/zoned";
import { updateObservation } from "@/lib/field/actions";
import {
  COUNT_BASIS_LABELS,
  COUNT_BASIS_VALUES,
  IDENTIFICATION_STATUS_LABELS,
  IDENTIFICATION_STATUS_VALUES,
  LOCATION_VISIBILITY_LABELS,
  LOCATION_VISIBILITY_VALUES,
  PRESENCE_LABELS,
  PRESENCE_VALUES,
  TAXONOMIC_GROUP_SUGGESTIONS,
  createObservationSchema,
  firstIssueMessage,
  type FormState,
} from "@/lib/field/schemas";
import { enqueueObservation, runSync } from "@/lib/queue/sync";
import { resolveMediaMaxBytes } from "@/lib/media/validate";
import { MediaImportPanel, useMediaImport, type ReferencePoint } from "./media-import";
import type { ObservationRow } from "@/lib/supabase/database.types";
import { Field, FormError, inputClass, buttonClass, secondaryButtonClass } from "@/components/ui";
import { OriginalFilePicker } from "./original-file-picker";
import { VaultFirstForm } from "./vault-first-form";
import { SubmitButton, WallTimeInput } from "@/components/form-bits";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { hasSubstantiveObservationContent } from "@/lib/field/observation-content";
import { useObservationMediaQueueState } from "./use-observation-media-queue-state";

const MEDIA_MAX_BYTES = resolveMediaMaxBytes(process.env.NEXT_PUBLIC_MEDIA_MAX_BYTES);

export function ObservationForm(props: {
  surveyId: string;
  authzVersion?: 1 | 2;
  timeZone: string;
  defaultLocationId: string | null;
  options: { id: string; label: string; depth: number }[];
  referencePoints?: ReferencePoint[];
  allowMedia?: boolean;
  nativeMediaGuide?: boolean;
  vaultFirstCapture?: boolean;
  recoverOriginalOperations?: boolean;
  existing?: ObservationRow;
  hasExistingAttachment?: boolean;
}) {
  return props.existing ? (
    <EditForm {...props} existing={props.existing} />
  ) : props.authzVersion === 2 && props.vaultFirstCapture ? (
    <>
      <VaultFirstForm surveyId={props.surveyId}>
        <ObservationFields {...props} />
      </VaultFirstForm>
      {props.recoverOriginalOperations && <NativeCreateForm {...props} recoveryOnly />}
    </>
  ) : props.authzVersion === 2 && props.nativeMediaGuide ? (
    <NativeCreateForm {...props} />
  ) : (
    <CreateForm {...props} />
  );
}

type CommonProps = {
  recoveryOnly?: boolean;
  surveyId: string;
  authzVersion?: 1 | 2;
  timeZone: string;
  defaultLocationId: string | null;
  options: { id: string; label: string; depth: number }[];
  referencePoints?: ReferencePoint[];
  allowMedia?: boolean;
  nativeMediaGuide?: boolean;
  existing?: ObservationRow;
  hasExistingAttachment?: boolean;
};

type CountedBasis = "exact" | "estimate" | "minimum";
type SaveConfirmation = { kind: "count_basis"; selected: CountedBasis } | { kind: "empty" } | null;

function stringFormValues(form: HTMLFormElement): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const [key, value] of new FormData(form).entries()) {
    if (typeof value === "string") raw[key] = value;
  }
  return raw;
}

function needsCountBasis(raw: Record<string, string>): boolean {
  return raw.count_value?.trim() !== "" && raw.count_basis === "not_counted";
}

function hasDraftContent(raw: Record<string, string>, hasAttachment: boolean): boolean {
  return hasSubstantiveObservationContent(
    {
      current_vernacular_name: raw.current_vernacular_name,
      current_scientific_name: raw.current_scientific_name,
      taxonomic_group: raw.taxonomic_group,
      abundance_text: raw.abundance_text,
      notes: raw.notes,
      count_value: raw.count_value,
      presence: raw.presence,
    },
    hasAttachment,
  );
}

function SaveConfirmationPanel({
  confirmation,
  onCountBasisChange,
  onConfirmCount,
  onConfirmEmpty,
  onCancel,
}: {
  confirmation: Exclude<SaveConfirmation, null>;
  onCountBasisChange: (basis: CountedBasis) => void;
  onConfirmCount: () => void;
  onConfirmEmpty: () => void;
  onCancel: () => void;
}) {
  if (confirmation.kind === "count_basis") {
    return (
      <section
        role="alertdialog"
        aria-labelledby="count-basis-confirmation-title"
        className="rounded-lg border-2 border-amber-500 bg-amber-500/10 p-4"
        data-testid="count-basis-confirmation"
      >
        <h3 id="count-basis-confirmation-title" className="font-semibold">
          個体数の数え方を確認
        </h3>
        <p className="mt-1 text-sm">入力した個体数に合う計数方法を選んでください。</p>
        <div className="mt-3 grid gap-2">
          {(
            [
              ["exact", "実数（実際に数えた）"],
              ["estimate", "推定数"],
              ["minimum", "最低数"],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex min-h-11 items-center gap-2 rounded border p-2">
              <input
                type="radio"
                name="count_basis_confirmation"
                value={value}
                checked={confirmation.selected === value}
                onChange={() => onCountBasisChange(value)}
              />
              {label}
            </label>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={onConfirmCount}
            className="rounded-md bg-accent px-4 py-3 text-sm font-medium text-white"
            data-testid="confirm-count-basis"
          >
            この計数方法で保存
          </button>
          <button type="button" onClick={onCancel} className="rounded-md border px-4 py-3 text-sm">
            入力に戻る
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      role="alertdialog"
      aria-labelledby="empty-observation-confirmation-title"
      className="rounded-lg border-2 border-amber-500 bg-amber-500/10 p-4"
      data-testid="empty-observation-confirmation"
    >
      <h3 id="empty-observation-confirmation-title" className="font-semibold">
        観察内容を確認してください
      </h3>
      <p className="mt-1 text-sm">
        名前・分類群・メモ・個体数・写真などの手掛かりがありません。日時、初期値の「確認した」、初期地点だけでは内容ありとみなしません。
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onConfirmEmpty}
          className="rounded-md bg-amber-700 px-4 py-3 text-sm font-medium text-white"
          data-testid="confirm-empty-observation"
        >
          内容がないまま保存
        </button>
        <button type="button" onClick={onCancel} className="rounded-md border px-4 py-3 text-sm">
          入力に戻る
        </button>
      </div>
    </section>
  );
}

/** Edit path: online, via server action (RLS-protected). */
function EditForm(props: CommonProps & { existing: ObservationRow }) {
  const [state, action] = useActionState<FormState, FormData>(updateObservation, {});
  const formRef = useRef<HTMLFormElement>(null);
  const bypassEmptyConfirmation = useRef(false);
  const [confirmation, setConfirmation] = useState<SaveConfirmation>(null);
  const queuedMedia = useObservationMediaQueueState(props.existing.id);

  const submitWithCountBasis = () => {
    if (confirmation?.kind !== "count_basis" || !formRef.current) return;
    const select = formRef.current.elements.namedItem("count_basis");
    if (select instanceof HTMLSelectElement) select.value = confirmation.selected;
    setConfirmation(null);
    formRef.current.requestSubmit();
  };

  return (
    <form
      ref={formRef}
      action={action}
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        if (bypassEmptyConfirmation.current) {
          bypassEmptyConfirmation.current = false;
          return;
        }
        const raw = stringFormValues(event.currentTarget);
        if (needsCountBasis(raw)) {
          event.preventDefault();
          setConfirmation({ kind: "count_basis", selected: "estimate" });
          return;
        }
        if (
          !hasDraftContent(raw, Boolean(props.hasExistingAttachment) || queuedMedia.hasQueuedMedia)
        ) {
          event.preventDefault();
          setConfirmation({ kind: "empty" });
        }
      }}
    >
      <input type="hidden" name="observation_id" value={props.existing.id} />
      <ObservationFields {...props} />
      {confirmation ? (
        <SaveConfirmationPanel
          confirmation={confirmation}
          onCountBasisChange={(selected) => setConfirmation({ kind: "count_basis", selected })}
          onConfirmCount={submitWithCountBasis}
          onConfirmEmpty={() => {
            if (!formRef.current) return;
            bypassEmptyConfirmation.current = true;
            setConfirmation(null);
            formRef.current.requestSubmit();
          }}
          onCancel={() => setConfirmation(null)}
        />
      ) : null}
      <FormError message={state.error} />
      <SubmitButton disabled={!props.hasExistingAttachment && queuedMedia.loading}>
        変更を保存
      </SubmitButton>
    </form>
  );
}

/**
 * Create path: ALWAYS through the Field Queue (IndexedDB), then an immediate
 * sync attempt. Works offline; nothing is lost if the upload fails.
 * With imported photos, the observation time comes from the confirmed
 * candidate (never decided silently across several photos); without photos it
 * comes from the datetime input (device clock).
 */
function CreateForm(props: CommonProps) {
  const { namespace, loading: namespaceLoading } = useActiveNamespace();
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<SaveConfirmation>(null);
  const saveLock = useRef(false);
  const imp = useMediaImport(props.timeZone, MEDIA_MAX_BYTES);
  const mediaEnabled = props.allowMedia ?? true;
  const hasOriginals = mediaEnabled && imp.originals.some((o) => !o.rejected);

  const attemptSave = async (
    form: HTMLFormElement,
    options: { countBasis?: CountedBasis; allowEmpty?: boolean } = {},
  ) => {
    if (saveLock.current) return;
    const raw = stringFormValues(form);
    if (options.countBasis) raw.count_basis = options.countBasis;
    if (needsCountBasis(raw)) {
      setConfirmation({ kind: "count_basis", selected: "estimate" });
      return;
    }
    if (!options.allowEmpty && !hasDraftContent(raw, hasOriginals)) {
      setConfirmation({ kind: "empty" });
      return;
    }
    saveLock.current = true;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      if (!namespace) {
        setError("端末の利用者情報を確認できません。オンラインで再読み込みしてください。");
        return;
      }
      raw.survey_id = props.surveyId;
      if (hasOriginals) {
        if (!imp.observedAt) {
          setError("観察の日時として採用する時刻を選んでください。");
          return;
        }
        if (imp.observedAt.wall) {
          raw.observed_at = imp.observedAt.wall;
        } else {
          raw.observed_at = raw.observed_at_manual ?? "";
        }
        raw.observed_at_source = imp.observedAt.source;
      } else {
        raw.observed_at_source = "device_clock";
      }
      delete raw.observed_at_manual;
      const parsed = createObservationSchema.safeParse(raw);
      if (!parsed.success) {
        setError(firstIssueMessage(parsed.error));
        return;
      }
      const result = await enqueueObservation(
        namespace,
        parsed.data,
        mediaEnabled ? imp.buildEnqueueFiles() : [],
        MEDIA_MAX_BYTES,
        props.authzVersion === 2 ? 2 : undefined,
      );
      formRef.current?.reset();
      imp.reset();
      setConfirmation(null);
      const parts = ["端末に保存しました。"];
      if (result.mediaLocalIds.length) parts.push(`添付 ${result.mediaLocalIds.length} 件`);
      if (result.rejected.length) {
        parts.push(
          `添付できなかったファイル: ${result.rejected.map((r) => r.message).join(" / ")}`,
        );
      }
      setNotice(parts.join(" "));
      void runSync(namespace);
    } catch {
      setError("端末への保存に失敗しました。空き容量を確認してください。");
    } finally {
      saveLock.current = false;
      setBusy(false);
    }
  };

  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void attemptSave(event.currentTarget);
  };

  return (
    <form
      ref={formRef}
      onSubmit={onSubmit}
      className="flex flex-col gap-3"
      data-testid="observation-form"
    >
      {mediaEnabled ? (
        <MediaImportPanel
          imp={imp}
          timeZone={props.timeZone}
          referencePoints={props.referencePoints ?? []}
        />
      ) : null}
      {props.nativeMediaGuide ? (
        <p className="text-sm">
          写真・動画は、観察がサーバーに保存された後、下の観察一覧からこの観察を開いて追加できます。
          未送信の観察には追加できません。
        </p>
      ) : null}
      <ObservationFields {...props} hideObservedAt={hasOriginals} />
      {confirmation ? (
        <SaveConfirmationPanel
          confirmation={confirmation}
          onCountBasisChange={(selected) => setConfirmation({ kind: "count_basis", selected })}
          onConfirmCount={() => {
            if (confirmation.kind !== "count_basis" || !formRef.current) return;
            const select = formRef.current.elements.namedItem("count_basis");
            if (select instanceof HTMLSelectElement) select.value = confirmation.selected;
            void attemptSave(formRef.current, { countBasis: confirmation.selected });
          }}
          onConfirmEmpty={() => {
            if (formRef.current) void attemptSave(formRef.current, { allowEmpty: true });
          }}
          onCancel={() => setConfirmation(null)}
        />
      ) : null}
      <FormError message={error} />
      {notice ? (
        <p className="text-sm text-accent" data-testid="save-notice">
          {notice}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={
          busy || namespaceLoading || !namespace || (mediaEnabled && (!imp.ready || imp.blocked))
        }
        className="inline-flex min-h-11 items-center justify-center rounded-md bg-accent px-4 py-3 text-base font-medium text-white disabled:opacity-60"
        data-testid="save-observation"
      >
        {busy
          ? "保存中…"
          : mediaEnabled && imp.blocked
            ? "採用する時刻を選んでください"
            : "観察を保存"}
      </button>
    </form>
  );
}

function NativeCreateForm(props: CommonProps) {
  const { namespace, loading, error } = useActiveNamespace();
  const [retained, setRetained] = useState(namespace);
  if (namespace && (!retained || !sameBinding(namespace, retained))) setRetained(namespace);
  const generation = useSyncExternalStore(
    (listener) => installationRuntime.subscribe(listener),
    () => (namespace ? (installationRuntime.capture(namespace)?.generation ?? -1) : -1),
    () => -1,
  );
  const bound = namespace ?? retained;
  if (!bound || bound.auth_kind !== "permanent") return <p>本人認証を確認できません。</p>;
  return (
    <NativeSaveWorkspace
      key={`${bindingKey(bound)}:${props.surveyId}`}
      {...props}
      namespace={bound}
      active={!!namespace && !loading && !error && generation !== -1}
    />
  );
}

function DraftTimeCandidates({
  file,
  timeZone,
  disabled,
  onChoose,
}: {
  file: File;
  timeZone: string;
  disabled: boolean;
  onChoose: (candidate: TimeCandidate) => void;
}) {
  const [candidates, setCandidates] = useState<TimeCandidate[]>();
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return (
    <div className="text-sm">
      <button
        type="button"
        disabled={disabled || busy}
        onClick={async () => {
          setBusy(true);
          try {
            const metadata = await extractFromBuffer({
              buffer: await file.arrayBuffer(),
              filename: file.name,
              lastModified: file.lastModified,
            });
            if (live.current) setCandidates(buildTimeCandidates(metadata));
          } catch {
            if (live.current) setCandidates([]);
          } finally {
            if (live.current) setBusy(false);
          }
        }}
      >
        {busy ? "日時候補を確認中…" : "この原本の日時候補を確認"}
      </button>
      {candidates?.length === 0 ? (
        <p>日時候補を取得できません。手入力の観察日時を確認してください。</p>
      ) : null}
      {candidates?.map((candidate) => (
        <div key={candidate.id}>
          <p>
            {candidate.label}：{candidate.detail}
          </p>
          {candidate.needsZone ? (
            <p>撮影地のタイムゾーンが {timeZone} であることを確認してください。</p>
          ) : null}
          {candidate.strength === "weak" ? <p>更新時刻は撮影日時の証明ではありません。</p> : null}
          <button
            type="button"
            disabled={disabled || !resolveCandidateInstant(candidate, timeZone)}
            onClick={() => onChoose(candidate)}
          >
            この候補を確認して観察日時に採用
          </button>
        </div>
      ))}
    </div>
  );
}

function DraftPreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const value = URL.createObjectURL(file);
    let live = true;
    queueMicrotask(() => {
      if (live) setUrl(value);
    });
    return () => {
      live = false;
      URL.revokeObjectURL(value);
    };
  }, [file]);
  if (!url) return null;
  return file.type.startsWith("video/") ? (
    <video src={url} controls playsInline preload="none" className="h-28 w-36 object-contain" />
  ) : (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={url} alt={`${file.name} の保存前プレビュー`} className="h-28 w-36 object-contain" />
  );
}

type NativeSaveProps = CommonProps & { namespace: ActiveNamespace; active: boolean };

function NativeSaveWorkspace(props: NativeSaveProps) {
  const [store] = useState(
    () =>
      new ObservationSaveStore(
        {
          getItem: (key) => sessionStorage.getItem(key),
          setItem: (key, value) => sessionStorage.setItem(key, value),
          removeItem: (key) => sessionStorage.removeItem(key),
        },
        bindingKey(props.namespace),
        props.surveyId,
        () => {
          if (!installationRuntime.isActiveBinding(props.namespace))
            throw new Error("binding unavailable");
        },
      ),
  );
  const [revision, setRevision] = useState(0);
  const [held, setHeld] = useState<HeldObservationSave[]>([]);
  const [error, setError] = useState<string>();
  const [everActive, setEverActive] = useState(props.active);
  if (props.active && !everActive) setEverActive(true);
  useEffect(() => {
    if (!props.active) return;
    try {
      const records = store.list();
      queueMicrotask(() => {
        setHeld(records);
        setError(undefined);
      });
    } catch {
      queueMicrotask(() =>
        setError("保留記録を確認できません。元の写真・動画を保管してください。"),
      );
    }
  }, [store, props.active, revision]);
  if (!everActive) return <p role="status">本人認証の確認・切替中は操作できません。</p>;
  return (
    <div className="space-y-4">
      <BoundNativeCreate
        {...props}
        key={revision}
        store={store}
        onStartNew={() => setRevision((value) => value + 1)}
      />
      <div>
        <FormError message={props.active ? error : undefined} />
        <details hidden={!props.active || !held.length} className="rounded border p-3 text-sm">
          <summary>
            {props.active && held.length
              ? `保留中の保存操作を確認する（${held.length}件）`
              : "保存操作の確認"}
          </summary>
          <p>
            ここに残るのは記録と確認情報です。元の写真・動画の端末保管や正式保存の完了を意味しません。
          </p>
          {held.map((record, index) => (
            <BoundNativeCreate
              key={record.id}
              {...props}
              store={store}
              heldId={record.id}
              heldLabel={`保留した観察 ${index + 1} — ${new Date(record.heldAt).toLocaleString("ja-JP")}`}
            />
          ))}
        </details>
      </div>
    </div>
  );
}

function BoundNativeCreate(
  props: NativeSaveProps & {
    store: ObservationSaveStore;
    heldId?: string;
    heldLabel?: string;
    onStartNew?: () => void;
  },
) {
  const [namespace] = useState(props.namespace);
  const form = useRef<HTMLFormElement>(null);
  const save = useRef<ObservationMediaSave | null>(null);
  const [batch, setBatch] = useState<ObservationMediaSave | null>(null);
  const abort = useRef<AbortController | null>(null);
  const filesRef = useRef<DraftOriginal[]>([]);
  const [files, setFiles] = useState<DraftOriginal[]>([]);
  const [, render] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmation, setConfirmation] = useState<SaveConfirmation>(null);
  const lock = useRef(false);
  const reading = useRef(false);
  const [readingFile, setReadingFile] = useState(false);
  const intakeToken = installationRuntime.capture(namespace);
  const assertIntake = () => {
    if (!intakeToken || !installationRuntime.isCurrent(intakeToken))
      throw new Error("本人認証の確認後に、原本を選び直してください。");
  };
  const pickerActivity = (active: boolean) => {
    reading.current = active;
    setReadingFile(active);
  };
  const selectedTime = useRef<{ wall: string; source: string } | null>(null);
  const manualTime = useRef(false);
  useEffect(() => {
    let live = true;
    try {
      save.current = new ObservationMediaSave(() => {
        if (live) render((n) => n + 1);
      }, props.store.journal(props.heldId));
      const coordinator = save.current;
      queueMicrotask(() => {
        if (live) {
          setBatch(coordinator);
          setReady(true);
        }
      });
    } catch {
      queueMicrotask(() => {
        if (live) setError("保存操作の復旧記録を読み書きできません。原本を保管してください。");
      });
    }
    const unsubscribe = installationRuntime.subscribe(() => {
      if (!installationRuntime.isActiveBinding(namespace)) {
        abort.current?.abort();
        save.current?.suspend();
      }
    });
    const hasPending = () =>
      (!props.heldId && !!save.current?.unresolved) ||
      filesRef.current.some((f) => !save.current?.entryFinalized(f.id));
    const unload = (event: BeforeUnloadEvent) => {
      if (hasPending()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const navigate = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest("a[href]") &&
        hasPending() &&
        !window.confirm(
          "未確定の保存操作があります。この画面にしかない写真・動画は移動後に取り出せない可能性があります。元のファイルを保管してから移動してください。移動しますか？",
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", navigate, true);
    return () => {
      live = false;
      unsubscribe();
      abort.current?.abort();
      save.current?.dispose();
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", navigate, true);
    };
  }, [namespace, props.surveyId, props.store, props.heldId]);
  const updateFiles = (next: DraftOriginal[]) => {
    filesRef.current = next;
    setFiles(next);
  };
  const add = (selected: File[]) => {
    assertIntake();
    if (lock.current) return;
    const accepted: DraftOriginal[] = [];
    const messages: string[] = [];
    for (const file of Array.from(selected)) {
      const result = validateMedia(file.type, file.size, NATIVE_MAX_BYTES);
      if (result.ok) accepted.push({ id: crypto.randomUUID(), file });
      else messages.push(`${file.name}: ${result.message}`);
    }
    updateFiles([...filesRef.current, ...accepted]);
    setError(messages.join(" / ") || undefined);
  };
  async function submit(allowEmpty = false) {
    const batch = save.current;
    if (
      !batch ||
      !form.current ||
      lock.current ||
      reading.current ||
      !props.active ||
      (props.recoveryOnly && !batch.recovered)
    )
      return;
    const raw = stringFormValues(form.current);
    if (!batch.batch && needsCountBasis(raw)) {
      setConfirmation({ kind: "count_basis", selected: "estimate" });
      return;
    }
    if (!batch.batch && !allowEmpty && !hasDraftContent(raw, files.length > 0)) {
      setConfirmation({ kind: "empty" });
      return;
    }
    raw.survey_id = props.surveyId;
    const chosenTime = selectedTime.current;
    raw.observed_at_source =
      chosenTime && chosenTime.wall === raw.observed_at
        ? chosenTime.source
        : manualTime.current
          ? "manual"
          : "device_clock";
    const parsed = createObservationSchema.safeParse(raw);
    if (!batch.batch && !parsed.success) {
      setError(firstIssueMessage(parsed.error));
      return;
    }
    lock.current = true;
    setError(undefined);
    setConfirmation(null);
    abort.current = new AbortController();
    const assertCurrent = () => {
      if (abort.current?.signal.aborted || !installationRuntime.isActiveBinding(namespace))
        throw new Error("binding unavailable");
    };
    try {
      await batch.run(filesRef.current, {
        assertCurrent,
        ensureObservation: async (localId) => {
          assertCurrent();
          const row = await getQueueDb(namespace).queue_items.get(
            namespacedRecordId(namespace, localId),
          );
          assertCurrent();
          if (!row) {
            if (batch.recovered)
              throw new Error("recovered observation must already exist in Queue");
            if (!parsed.success) throw new Error("observation unavailable");
            await enqueueObservation(namespace, parsed.data, [], NATIVE_MAX_BYTES, 2, localId);
          }
        },
        syncObservation: async (localId) => {
          await runSync(namespace);
          assertCurrent();
          const row = await getQueueDb(namespace).queue_items.get(
            namespacedRecordId(namespace, localId),
          );
          assertCurrent();
          return row?.kind === "observation" &&
            row.state === "synced" &&
            row.disposition === "active" &&
            row.survey_id === props.surveyId
            ? row.server_id
            : null;
        },
        withMedia: (work) =>
          withNativeMediaContext(namespace, abort.current!.signal, async (context) => {
            await context.headers();
            context.assertCurrent();
            await work({
              assertCurrent: () => context.assertCurrent(),
              call: (input) => context.call(input),
              storage: context.storage,
            });
          }),
        onFinalized: (operation, source) => {
          const token = installationRuntime.capture(namespace);
          if (token && operation.state.receipt && operation.intent)
            void finalizedDisplayCache.generateFinalized(
              token,
              operation.observationId,
              source,
              operation.state.receipt,
              operation.intent,
            );
        },
      });
      assertCurrent();
      // Only verified receipt permits releasing a selected original.
      updateFiles(
        filesRef.current.filter((f) => batch.operations.get(f.id)?.state.phase !== "finalized"),
      );
    } catch {
      if (installationRuntime.isActiveBinding(namespace))
        setError(
          "保存結果を確認できません。同じ操作を再確認してください。原本を保管してください。",
        );
    } finally {
      lock.current = false;
      render((n) => n + 1);
    }
  }
  if (!props.active)
    return props.heldId ? null : <p role="status">本人認証の確認・切替中は操作できません。</p>;
  const started = !!batch?.batch;
  if (props.recoveryOnly && !started) return null;
  const done = started && batch.observationSaved && !batch.unresolved;
  const hold = () => {
    if (!batch || lock.current || reading.current || batch.busy) return;
    assertIntake();
    const memoryOnly = filesRef.current.some((file) => !batch.entryFinalized(file.id));
    if (
      memoryOnly &&
      !window.confirm(
        "未確定の写真・動画は、この画面のメモリにしか保持していません。切り替えると、この画面から元のファイルを取り出せなくなる可能性があります。保留するのは記録と確認情報だけです。元の写真・動画をご自身で保管したうえで、新しい観察を始めますか？",
      )
    )
      return;
    try {
      batch.hold((snapshot) => props.store.hold(snapshot), assertIntake);
      props.onStartNew?.();
    } catch {
      setError(
        "保留記録の保存を確認できないため、切り替えませんでした。元の操作と写真・動画を保管してください。",
      );
    }
  };
  const content = (
    <form
      ref={form}
      onChange={(event) => {
        if (event.target instanceof HTMLInputElement && event.target.name === "observed_at")
          manualTime.current = true;
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="space-y-4"
      data-testid={props.heldId ? "held-observation-form" : "observation-form"}
    >
      {!props.heldId && batch?.unresolved && !batch.busy ? (
        <section className="space-y-3 rounded border border-amber-500 p-4">
          <h3 className="font-semibold">前の観察に未確認の写真・動画があります</h3>
          <p>
            保存結果を確認できていない操作があります。記録と確認情報を残したまま、新しい観察を始めることができます。元の写真・動画は保管してください。
          </p>
          <button type="button" className={buttonClass} disabled={readingFile} onClick={hold}>
            新しい観察を記録
          </button>
          <button
            type="button"
            className={secondaryButtonClass}
            onClick={() =>
              form.current
                ?.querySelector('[data-testid="save-notice"]')
                ?.scrollIntoView({ block: "center" })
            }
          >
            前の保存操作を確認する
          </button>
        </section>
      ) : null}
      {props.heldId && batch?.batch ? (
        <details className="break-all text-sm">
          <summary>対象の観察と保存操作</summary>
          <p>
            保留中の観察：
            {batch.batch.observationId ?? "サーバー保存未確認（端末の記録を確認します）"}
          </p>
          <p>観察の端末ID：{batch.batch.localId}。元の観察と同じ保存操作だけを再確認します。</p>
        </details>
      ) : null}
      {!props.heldId ? (
        <>
          <fieldset
            disabled={!ready || batch?.busy || started || readingFile}
            className="space-y-4"
          >
            <section className="space-y-3" aria-label="写真・動画（任意）">
              <h3>写真・動画（任意）</h3>
              <div className="grid gap-3 sm:grid-cols-3">
                <OriginalFilePicker
                  label="写真を撮る"
                  accept={IMAGE_MIME_TYPES.join(",")}
                  capture="environment"
                  onFiles={add}
                  onError={setError}
                  onActivity={pickerActivity}
                />
                <OriginalFilePicker
                  label="動画を撮る"
                  accept={VIDEO_MIME_TYPES.join(",")}
                  capture="environment"
                  onFiles={add}
                  onError={setError}
                  onActivity={pickerActivity}
                />
                <OriginalFilePicker
                  label="端末から選ぶ"
                  accept={ALLOWED_MIME_TYPES.join(",")}
                  multiple
                  onFiles={add}
                  onError={setError}
                  onActivity={pickerActivity}
                />
              </div>
              <p className="text-sm">
                撮影画面・動画撮影への対応は端末によって異なります。読み取れない場合は標準カメラで撮影・保管し、端末から選んでください。
              </p>
              <p className="text-sm">
                原本は正式確定まで保管してください。未確定ファイルは画面のメモリだけにあり、画面終了で失われます。オンライン専用・1件45MiBまで。撮影日時・EXIFで観察日時を自動変更しません。
              </p>
            </section>
            <ObservationFields {...props} withObservedSeconds />
          </fieldset>
        </>
      ) : null}
      <ul className="space-y-3">
        {files.map(({ id, file }) => (
          <li key={id} className="flex flex-wrap items-center gap-3">
            <DraftPreview file={file} />
            {!started ? (
              <DraftTimeCandidates
                file={file}
                timeZone={props.timeZone}
                disabled={!!batch?.busy}
                onChoose={(candidate) => {
                  if (lock.current || !installationRuntime.isActiveBinding(namespace)) return;
                  const instant = resolveCandidateInstant(candidate, props.timeZone);
                  const input = form.current?.elements.namedItem("observed_at");
                  if (!instant || !(input instanceof HTMLInputElement)) return;
                  const wall = instantToWallTime(instant, props.timeZone, true);
                  input.value = wall;
                  selectedTime.current = { wall, source: candidate.id };
                }}
              />
            ) : null}
            <span className="break-all">{file.name}</span>
            {!started ? (
              <button type="button" onClick={() => updateFiles(files.filter((f) => f.id !== id))}>
                この選択を除外
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {started ? (
        <div role="status" data-testid="save-notice">
          {batch.busy
            ? "観察・写真を保存しています"
            : done
              ? batch.completed
                ? `観察と写真・動画${batch.completed}件を保存しました`
                : "観察を保存しました（写真・動画なし）"
              : !batch.observationSaved
                ? "観察のサーバー保存を確認中です。写真はまだ保存されていません"
                : batch.completed
                  ? `観察は保存済みです。写真・動画${batch.completed}件は正式確定、残り${batch.batch!.entries.length - batch.completed}件は未確定です`
                  : batch.outcome === "refused"
                    ? "観察は保存済みです。写真・動画は保存できません。原本を保管してください"
                    : "観察は保存済みです。写真・動画の保存結果を確認中です。同じ保存操作を再確認できます"}
          {batch.batch!.entries.map((entry) => {
            const op = batch.operations.get(entry.id);
            return (
              <div key={entry.id} className="mt-2 break-all">
                <p>
                  {entry.name}
                  {entry.original
                    ? `（${entry.original.mime.startsWith("video/") ? "動画" : "写真"}）`
                    : ""}
                  ：
                  {batch.entryFinalized(entry.id)
                    ? "正式保存済み"
                    : op?.state.phase === "finalized"
                      ? "Mediaの正式receiptは確認済み・選択原本との対応は未確認"
                      : op?.state.phase === "uncertain"
                        ? "結果不明・同じ操作を再照合できます"
                        : op?.state.phase === "unavailable"
                          ? "保存できません。原本を保管してください"
                          : "未確定"}
                </p>
                {op?.state.message ? <p>{op.state.message}</p> : null}
                {op?.state.phase === "finalized" && !batch.entryFinalized(entry.id) ? (
                  <p>
                    旧操作記録の名前と原本の対応を証明できません。既存Mediaは変更せず、原本を保管してください。
                  </p>
                ) : null}
                {op && op.state.phase !== "finalized" ? (
                  <OriginalFilePicker
                    label="同じ原本を再選択"
                    accept={ALLOWED_MIME_TYPES.join(",")}
                    disabled={readingFile || batch.busy}
                    onError={setError}
                    onActivity={pickerActivity}
                    onFiles={async ([file]) => {
                      assertIntake();
                      if (!file || lock.current) return;
                      if (await batch.reselect(entry.id, file, assertIntake)) {
                        assertIntake();
                        updateFiles([
                          ...filesRef.current.filter((f) => f.id !== entry.id),
                          { id: entry.id, file },
                        ]);
                        setError(undefined);
                      }
                    }}
                  />
                ) : null}
                {op?.state.receipt ? (
                  <details>
                    <summary>保存の詳細</summary>
                    <p>Media ID: {op.state.receipt.media_asset_id}</p>
                    <p>操作ID: {op.state.receipt.operation_id}</p>
                    <p>検証済み形式: {op.state.receipt.verified_mime_type}</p>
                    <p>検証済み容量: {op.state.receipt.verified_size_bytes} bytes</p>
                  </details>
                ) : entry.receipt ? (
                  <details>
                    <summary>記録済みの保存確認情報（現在の結果は再確認が必要）</summary>
                    <p>Media ID: {entry.receipt.media_asset_id}</p>
                    <p>検証済み形式: {entry.receipt.verified_mime_type}</p>
                    <p>
                      原本との対応：
                      {batch.recordedCorrespondenceVerified(entry.id)
                        ? "記録時点で確認済み・現在の結果は再確認が必要"
                        : "未検証"}
                    </p>
                  </details>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {confirmation ? (
        <SaveConfirmationPanel
          confirmation={confirmation}
          onCountBasisChange={(selected) => setConfirmation({ kind: "count_basis", selected })}
          onConfirmCount={() => {
            if (confirmation.kind !== "count_basis") return;
            const input = form.current?.elements.namedItem("count_basis");
            if (input instanceof HTMLSelectElement) input.value = confirmation.selected;
            void submit();
          }}
          onConfirmEmpty={() => void submit(true)}
          onCancel={() => setConfirmation(null)}
        />
      ) : null}
      <FormError message={error} />
      {batch?.observationSaved && !done && !batch.busy ? (
        <div className="space-y-2">
          <Link
            href={`/observations/${batch.batch!.observationId}/edit`}
            prefetch={false}
            className={secondaryButtonClass}
          >
            保存した観察を見る・別の写真や動画を追加
          </Link>
          <p className="text-sm">
            未確定の元原本は保管してください。別原本は観察画面の「写真・動画を追加」から新しい操作で添付します。
          </p>
        </div>
      ) : null}
      {done && props.heldId ? (
        <p role="status">この観察の保存結果を確認しました。保留記録は残しています。</p>
      ) : done ? (
        <div className="flex flex-col gap-3">
          <button
            type="button"
            className={`${buttonClass} w-full font-semibold`}
            onClick={() => {
              if (lock.current || reading.current || batch.busy || batch.unresolved) return;
              batch.reset();
              props.onStartNew?.();
            }}
          >
            次の観察を記録
          </button>
          <Link
            href={`/observations/${batch.batch!.observationId}/edit`}
            prefetch={false}
            className={secondaryButtonClass}
          >
            保存した観察を見る
          </Link>
        </div>
      ) : (
        <button
          type="submit"
          disabled={!ready || batch?.busy || readingFile}
          className="min-h-11 rounded-md bg-accent px-4 py-3 text-white disabled:opacity-60"
          data-testid="save-observation"
        >
          {batch?.busy ? "保存中…" : started ? "同じ保存操作を再確認" : "観察を保存"}
        </button>
      )}
    </form>
  );
  return props.heldId ? (
    <details className="mt-3 border-t pt-3">
      <summary>{props.heldLabel}</summary>
      {content}
    </details>
  ) : (
    content
  );
}

function ObservationFields({
  timeZone,
  defaultLocationId,
  options,
  existing,
  hideObservedAt = false,
  withObservedSeconds = false,
}: CommonProps & { hideObservedAt?: boolean; withObservedSeconds?: boolean }) {
  return (
    <>
      <Field label="名前（和名など、不明なら空欄可）">
        <input
          name="current_vernacular_name"
          maxLength={200}
          defaultValue={existing?.current_vernacular_name ?? ""}
          className={inputClass}
          autoComplete="off"
          enterKeyHint="next"
        />
      </Field>

      <div className="grid grid-cols-2 gap-2">
        <Field label="分類群">
          <input
            name="taxonomic_group"
            list="taxonomic-groups"
            maxLength={100}
            defaultValue={existing?.taxonomic_group ?? ""}
            className={inputClass}
            autoComplete="off"
          />
          <datalist id="taxonomic-groups">
            {TAXONOMIC_GROUP_SUGGESTIONS.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </Field>
        <Field label="確認状況">
          <select
            name="presence"
            defaultValue={existing?.presence ?? "present"}
            className={inputClass}
          >
            {PRESENCE_VALUES.map((v) => (
              <option key={v} value={v}>
                {PRESENCE_LABELS[v]}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <Field label="個体数" hint="空欄＝数えていない（0 とは区別）">
          <input
            name="count_value"
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            defaultValue={existing?.count_value ?? ""}
            className={inputClass}
          />
        </Field>
        <Field label="計数方法">
          <select
            name="count_basis"
            defaultValue={existing?.count_basis ?? "not_counted"}
            className={inputClass}
          >
            {COUNT_BASIS_VALUES.map((v) => (
              <option key={v} value={v}>
                {COUNT_BASIS_LABELS[v]}
              </option>
            ))}
          </select>
        </Field>
      </div>

      {existing ? null : (
        <Field label="地点">
          <select name="location_id" defaultValue={defaultLocationId ?? ""} className={inputClass}>
            <option value="">（調査の地点／サイト全体）</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {"　".repeat(o.depth)}
                {o.label}
              </option>
            ))}
          </select>
        </Field>
      )}

      {existing ? null : hideObservedAt ? (
        <p className="text-xs opacity-70">観察日時は上の「採用する時刻」から決まります。</p>
      ) : (
        <Field label="観察日時">
          <WallTimeInput name="observed_at" timeZone={timeZone} withSeconds={withObservedSeconds} />
        </Field>
      )}

      <details className="text-sm" open={Boolean(existing)}>
        <summary className="cursor-pointer py-2 opacity-70">詳細（任意）</summary>
        <div className="flex flex-col gap-3 pt-2">
          <Field label="学名">
            <input
              name="current_scientific_name"
              maxLength={200}
              defaultValue={existing?.current_scientific_name ?? ""}
              className={inputClass}
              autoComplete="off"
            />
          </Field>
          <Field label="多さ（自由記述）">
            <input
              name="abundance_text"
              maxLength={200}
              placeholder="例: 多数、鳴き声のみ"
              defaultValue={existing?.abundance_text ?? ""}
              className={inputClass}
            />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="同定状況">
              <select
                name="identification_status"
                defaultValue={existing?.identification_status ?? "unidentified"}
                className={inputClass}
              >
                {IDENTIFICATION_STATUS_VALUES.map((v) => (
                  <option key={v} value={v}>
                    {IDENTIFICATION_STATUS_LABELS[v]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="位置の公開精度">
              <select
                name="location_visibility"
                defaultValue={existing?.location_visibility ?? "exact"}
                className={inputClass}
              >
                {LOCATION_VISIBILITY_VALUES.map((v) => (
                  <option key={v} value={v}>
                    {LOCATION_VISIBILITY_LABELS[v]}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="メモ">
            <textarea
              name="notes"
              rows={3}
              maxLength={4000}
              defaultValue={existing?.notes ?? ""}
              className={inputClass}
            />
          </Field>
        </div>
      </details>
    </>
  );
}
