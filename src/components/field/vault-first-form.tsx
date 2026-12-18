"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime, sameBinding } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";
import { V2Recorder } from "@/lib/local-drafts/v2-recorder";
import type { DraftContent, DraftFormValues } from "@/lib/local-drafts/types";
import { createObservationSchema, firstIssueMessage } from "@/lib/field/schemas";
import { hasSubstantiveObservationContent } from "@/lib/field/observation-content";
import { getLocalOriginal, verifyLocalOriginal } from "@/lib/original-vault/vault";
import { parseLocalOriginalId } from "@/lib/original-vault/vault";
import { journalPhotoExport } from "@/lib/local-drafts/store";
import { ALLOWED_MIME_TYPES, IMAGE_MIME_TYPES, VIDEO_MIME_TYPES } from "@/lib/media/validate";
import { buttonClass, secondaryButtonClass } from "@/components/ui";
import { OriginalFilePicker, type OriginalSelection } from "./original-file-picker";
import { intakeReasonMessage } from "@/lib/original-vault/v2-intake";
import { SplitSyncPanel } from "@/components/field/split-sync-panel";
import { VaultMediaPreview } from "./vault-media-preview";

interface Props {
  surveyId: string;
  children: ReactNode;
}
export function VaultFirstForm(props: Props) {
  const state = useActiveNamespace();
  const namespace = state.namespace ?? state.localNamespace ?? null;
  const [retained, setRetained] = useState(namespace);
  if (namespace && (!retained || !sameBinding(namespace, retained))) setRetained(namespace);
  const bound = namespace ?? retained;
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => (namespace ? (installationRuntime.captureLocal(namespace)?.generation ?? -1) : -1),
    () => -1,
  );
  const [retainedGeneration, setRetainedGeneration] = useState(generation);
  if (generation >= 0 && generation !== retainedGeneration) setRetainedGeneration(generation);
  if (!bound || bound.auth_kind !== "permanent") return <p>本人認証を確認できません。</p>;
  return (
    <Workspace
      key={`${bindingKey(bound)}:${retainedGeneration}:${props.surveyId}`}
      {...props}
      owner={bound}
      active={!!namespace && generation >= 0}
      localOnly={!state.namespace}
      allowLocalPreviews={!state.namespace && !state.loading}
    />
  );
}

function Workspace({
  owner,
  active,
  localOnly,
  allowLocalPreviews,
  surveyId,
  children,
}: Props & {
  owner: ActiveNamespace;
  active: boolean;
  localOnly: boolean;
  allowLocalPreviews: boolean;
}) {
  const [recorder] = useState(() => new V2Recorder(owner, surveyId));
  const view = useSyncExternalStore(
    (notify) => {
      const a = recorder.subscribe(notify);
      const b = installationRuntime.subscribe(notify);
      return () => {
        a();
        b();
      };
    },
    recorder.getSnapshot,
    recorder.getServerSnapshot,
  );
  const form = useRef<HTMLFormElement>(null);
  const retainedFields = useRef<DraftFormValues>({});
  const [formKey, setFormKey] = useState(0);
  const [confirmation, setConfirmation] = useState<"empty" | "count" | null>(null);
  const [error, setError] = useState("");
  const [mediaMessage, setMediaMessage] = useState("");
  const [preview, setPreview] = useState<{ url: string; mime: string } | null>(null);
  const previewUrl = useRef<string | null>(null);
  const [mediaBusy, setMediaBusy] = useState(false);
  const mediaLock = useRef(false);
  const selections = useRef(new Map<string, OriginalSelection>());
  const [externalChecks, setExternalChecks] = useState<Record<string, boolean>>({});
  const ready = active && view.available;
  const done = !!view.draft?.v2_capture?.commit;
  const blocked = !ready || view.busy || mediaBusy;
  const incompleteOriginals = !recorder.originalsReady();
  const rejected = view.rejections.some((r) => r.state === "unresolved");
  const close = () => {
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setPreview(null);
  };
  const clearSettledSelections = () => {
    for (const [id, selection] of selections.current) {
      if (recorder.selectionSettled(id)) {
        selection.clear();
        selections.current.delete(id);
      }
    }
  };
  useEffect(() => {
    recorder.start();
    void recorder.refresh();
    const unload = (event: BeforeUnloadEvent) => {
      if (recorder.hasPendingFile()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const navigate = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest("a[href]") &&
        recorder.hasPendingFile() &&
        !window.confirm(
          "保存を確認できない写真・動画があります。画面を離れると原本を取り出せない可能性があります。端末への保管を確認してから移動してください。移動しますか？",
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", navigate, true);
    return () => {
      recorder.dispose();
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", navigate, true);
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
  }, [recorder]);
  useEffect(
    () =>
      installationRuntime.subscribe(() => {
        if (!recorder.current() && previewUrl.current) {
          URL.revokeObjectURL(previewUrl.current);
          previewUrl.current = null;
          setPreview(null);
        }
      }),
    [recorder],
  );

  const content = (): DraftContent => {
    const values: DraftFormValues = {};
    if (form.current)
      for (const element of form.current.querySelectorAll<
        HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
      >("input[name]:not([type=file]),select[name],textarea[name]"))
        values[element.name as keyof DraftFormValues] = element.value;
    return { survey_id: surveyId, session_id: null, form_values: values };
  };
  const submit = (confirmed?: "empty" | "count") => {
    if (blocked || done) return;
    const input = content();
    const v = input.form_values;
    if (v.count_value?.trim() && v.count_basis === "not_counted") {
      setConfirmation("count");
      return;
    }
    if (confirmed !== "empty" && !hasSubstantiveObservationContent(v, view.entries.length > 0)) {
      setConfirmation("empty");
      return;
    }
    const parsed = createObservationSchema.safeParse({ ...v, survey_id: surveyId });
    if (!parsed.success) {
      setError(firstIssueMessage(parsed.error));
      return;
    }
    setConfirmation(null);
    setError("");
    void recorder.save(input);
  };
  const mediaAction = async (id: string, action: "open" | "export" | "verify") => {
    if (mediaLock.current || blocked) return;
    mediaLock.current = true;
    setMediaBusy(true);
    setMediaMessage("");
    const token = installationRuntime.captureLocal(owner);
    try {
      if (!token) throw new Error();
      const originalId = parseLocalOriginalId(id);
      if (action === "verify") {
        const result = await verifyLocalOriginal(owner, originalId);
        if (!installationRuntime.isLocalCurrent(token)) return;
        setMediaMessage(
          result?.verification_state === "verified"
            ? "原本のバイト照合を確認しました。"
            : "原本の読み取りを確認できません。保存失敗・要確認です。",
        );
        await recorder.refresh();
        clearSettledSelections();
        return;
      }
      const operationId = crypto.randomUUID();
      if (action === "export") await journalPhotoExport(owner, originalId, operationId, "prepare");
      const saved = await getLocalOriginal(owner, originalId);
      if (!saved) throw new Error("original_unavailable");
      if (!installationRuntime.isLocalCurrent(token)) return;
      close();
      const url = URL.createObjectURL(saved.blob);
      previewUrl.current = url;
      if (action === "open") setPreview({ url, mime: saved.original.mime_type });
      else {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = saved.original.original_filename || `original-${id}`;
        anchor.click();
        await journalPhotoExport(owner, originalId, operationId, "requested");
        if (installationRuntime.isLocalCurrent(token))
          setMediaMessage(
            "書出しを要求しました。保存先でファイルを開いて確認してください。端末外への保存完了は未確認です。",
          );
      }
    } catch {
      if (token && installationRuntime.isLocalCurrent(token))
        setMediaMessage("原本の読取・書出しを確認できません。保管済み原本は削除していません。");
    } finally {
      mediaLock.current = false;
      setMediaBusy(false);
    }
  };
  const exportRejected = async (id: string) => {
    if (blocked || mediaLock.current) return;
    mediaLock.current = true;
    setMediaBusy(true);
    setMediaMessage("");
    const token = installationRuntime.captureLocal(owner);
    try {
      const file = await recorder.rejectedFileForExport(id);
      if (!token || !installationRuntime.isLocalCurrent(token)) return;
      // Same individual Blob-URL download handoff as preserved originals. No
      // receipt/journal is fabricated for a File that never entered the Vault.
      close();
      const url = URL.createObjectURL(file);
      previewUrl.current = url;
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.name || "unpreserved-original";
      anchor.click();
      setMediaMessage(
        "元ファイルの書出しを要求しました。アプリ内は未保存です。保存先で原本を開いて確認してください。書出し要求だけでは保全完了になりません。",
      );
    } catch {
      if (token && installationRuntime.isLocalCurrent(token))
        setMediaMessage(
          "元ファイルの読取りを確認できません。元の撮影アプリ・写真アプリ・ファイルアプリで原本を探し、保存先で確認してください。確認できるまで除外せず、この画面を閉じないでください。",
        );
    } finally {
      mediaLock.current = false;
      setMediaBusy(false);
    }
  };
  const controls = (id: string) => (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={blocked}
        onClick={() => void mediaAction(id, "open")}
      >
        原本を表示
      </button>
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={blocked}
        onClick={() => void mediaAction(id, "export")}
      >
        原本を書き出す
      </button>
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={blocked}
        onClick={() => void mediaAction(id, "verify")}
      >
        保存状態を再確認
      </button>
    </div>
  );
  if (!ready) return <p>本人の保管状況を確認できるまで操作できません。</p>;
  return (
    <section data-testid="vault-first-workspace" className="flex flex-col gap-4">
      {active && localOnly ? (
        <p role="status">
          通信・本人認証の再確認待ちです。この画面では端末への記録を続けられます。サーバー同期は再確認後に行います。
        </p>
      ) : null}
      <p className="text-sm">
        観察本文は現在の権限を確認して自動同期します。写真・動画は本人が同期を開始するまで送信しません。
      </p>
      <form
        key={formKey}
        ref={(node) => {
          if (!node && form.current) retainedFields.current = content().form_values;
          form.current = node;
          if (node)
            for (const [key, value] of Object.entries(retainedFields.current)) {
              const element = node.elements.namedItem(key);
              if (
                element instanceof HTMLInputElement ||
                element instanceof HTMLSelectElement ||
                element instanceof HTMLTextAreaElement
              )
                element.value = value ?? "";
            }
        }}
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        data-testid="observation-form"
      >
        <fieldset disabled={blocked || done} className="grid gap-2">
          {(
            [
              ["写真を撮る", IMAGE_MIME_TYPES.join(","), "capture_input"],
              ["動画を撮る", VIDEO_MIME_TYPES.join(","), "capture_input"],
              ["端末から選ぶ", ALLOWED_MIME_TYPES.join(","), "file_picker"],
            ] as const
          ).map(([label, accept, route]) => (
            <OriginalFilePicker
              key={label}
              label={label}
              accept={accept}
              capture={route === "capture_input" ? "environment" : undefined}
              disabled={
                blocked ||
                done ||
                view.entries.some((e) => e.state === "failed" || e.state === "stored")
              }
              vaultFirst
              onError={setError}
              onFiles={async (files, selection) => {
                setError("");
                selections.current.set(selection.id, selection);
                await recorder.receive(files, route, content(), selection.id);
                const settled = recorder.selectionSettled(selection.id);
                if (settled) selections.current.delete(selection.id);
                return settled;
              }}
            />
          ))}
          <p className="text-xs">
            写真・動画とも1件32MiBまで、1件ずつ保管します。容量・端末性能によって失敗します。撮影だけではOS写真アプリへの保存を保証しません。
          </p>
        </fieldset>
        <ul className="space-y-3" data-testid="capture-entries">
          {view.entries.map((e) => (
            <li key={e.id} className="rounded border p-3">
              <p className="break-all">{e.name}</p>
              {e.original && e.state !== "purged" ? (
                <VaultMediaPreview
                  owner={owner}
                  original={e.original}
                  localContinuation={allowLocalPreviews}
                  enabled={
                    !view.busy &&
                    e.state !== "failed" &&
                    e.original.verification_state === "verified"
                  }
                />
              ) : null}
              <p>
                原本：
                {e.state === "purged"
                  ? "外部保全後にこの端末のコピーを整理済み"
                  : e.state === "saving"
                    ? "保存中"
                    : e.state !== "failed" && e.original?.verification_state === "verified"
                      ? "アプリ内に保管済み"
                      : e.original
                        ? "保存失敗・要確認（書込み記録あり・照合未完了）"
                        : "保存失敗・要確認（書込み結果未確認）"}
              </p>
              <p>
                観察：
                {done
                  ? "端末に保存済み"
                  : e.state === "linked"
                    ? "関連付け済み・観察は保存待ち"
                    : "関連付けは保存待ち・要確認"}
              </p>
              {e.original && e.state !== "purged" ? controls(e.id) : null}
            </li>
          ))}
        </ul>
        <ul className="space-y-3" data-testid="rejected-captures">
          {view.rejections.map((r) => (
            <li
              key={r.id}
              className="rounded border p-3"
              data-testid="rejected-capture"
              data-state={r.state}
            >
              <p className="break-all">{r.name}</p>
              <p role={r.state === "unresolved" ? "alert" : undefined}>
                受入れ・保存失敗：{intakeReasonMessage(r.reason)}
              </p>
              <p>
                形式：{r.mime || "不明"} ／ サイズ：
                {r.size === null ? "不明" : `${r.size.toLocaleString()} バイト`}
              </p>
              {r.state === "excluded" ? (
                <p>
                  今回の観察から除外済み（本人が保存先で原本を確認）。アプリ内に保存された原本ではありません。
                </p>
              ) : (
                <>
                  <p>
                    アプリ内には保存されていません。この画面の一時参照は、再読込・画面終了・OSの処理で失われる場合があります。iPhoneの撮影原本が写真アプリへ自動保存されたとは確認できません。
                  </p>
                  <p>
                    元の撮影アプリ・写真アプリ・ファイルアプリで原本を保存し、保存先で開いて確認してください。対応形式（写真JPEG等、動画MP4/WebM）・32MiB以下のFileは上のボタンから選び直せます。別のFileを追加しても、この未保存の選択は解決しません。原本を確認できなければ除外せず、保全方法を確認してください。
                  </p>
                  {r.access === "unavailable" ? (
                    <p role="alert">
                      元ファイルの読取りを確認できません。一時参照の保持成功とは扱っていません。
                    </p>
                  ) : null}
                  <button
                    type="button"
                    className={secondaryButtonClass}
                    disabled={blocked || r.access === "unavailable"}
                    onClick={() => void exportRejected(r.id)}
                  >
                    元ファイルを書き出す
                  </button>
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={!!externalChecks[r.id]}
                      disabled={blocked}
                      onChange={(e) =>
                        setExternalChecks((old) => ({ ...old, [r.id]: e.target.checked }))
                      }
                    />
                    アプリ外の保存先でこの原本を開き、保持されていることを自分で確認しました
                  </label>
                  <button
                    type="button"
                    className={secondaryButtonClass}
                    disabled={blocked || !externalChecks[r.id]}
                    onClick={() => {
                      try {
                        recorder.excludeRejected(r.id, externalChecks[r.id] === true);
                        clearSettledSelections();
                        close();
                        setMediaMessage("");
                        setError("");
                      } catch {
                        setError("本人情報と原本の保全を確認できるまで除外できません。");
                      }
                    }}
                  >
                    この選択を今回の観察から除外
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
        {view.entries.some((e) => e.state === "failed" || e.state === "stored") ? (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={blocked}
            onClick={() => void recorder.retry(content()).then(clearSettledSelections)}
          >
            同じ原本の保存・関連付けを再試行
          </button>
        ) : null}
        {confirmation ? (
          <section role="alertdialog" aria-label="観察内容の確認" className="rounded border p-3">
            <p>
              {confirmation === "empty"
                ? "名前・分類群・メモ・個体数・写真などの手掛かりがありません。内容がないまま保存しますか。"
                : "個体数に合う計数方法を選んでください。"}
            </p>
            {confirmation === "count" ? (
              <select aria-label="計数方法の確認" id="vlf-count-basis">
                <option value="exact">実数</option>
                <option value="estimate">推定</option>
                <option value="minimum">最低</option>
              </select>
            ) : null}
            <button
              type="button"
              className={buttonClass}
              disabled={blocked}
              onClick={() => {
                if (confirmation === "count" && form.current) {
                  const target = form.current.elements.namedItem("count_basis");
                  const selected =
                    form.current.querySelector<HTMLSelectElement>("#vlf-count-basis");
                  if (target instanceof HTMLSelectElement && selected)
                    target.value = selected.value;
                }
                submit(confirmation);
              }}
            >
              確認して保存
            </button>
            <button
              type="button"
              className={secondaryButtonClass}
              onClick={() => setConfirmation(null)}
            >
              入力に戻る
            </button>
          </section>
        ) : null}
        <fieldset disabled={blocked || done} className="grid gap-2">
          {children}
        </fieldset>
        {error || view.message ? <p role="alert">{error || view.message}</p> : null}
        <p role="status">
          {rejected ? "原本：保存失敗・未保存の選択あり ／ " : ""}
          観察：{done ? "端末に保存済み" : "保存待ち・要確認"} ／ サーバー：
          {done ? "観察ごとの同期状況で確認" : "正式未登録"}
        </p>
        {done ? (
          <button
            type="button"
            className={buttonClass}
            disabled={blocked || incompleteOriginals}
            onClick={() => {
              if (recorder.next()) {
                close();
                form.current = null;
                retainedFields.current = {};
                setFormKey((k) => k + 1);
                setError("");
                setMediaMessage("");
                setExternalChecks({});
                selections.current.clear();
                setConfirmation(null);
              }
            }}
          >
            次の観察を記録
          </button>
        ) : (
          <button
            type="submit"
            data-testid="save-observation"
            className={buttonClass}
            disabled={blocked || incompleteOriginals}
          >
            観察を保存
          </button>
        )}
      </form>
      {preview ? (
        <div>
          {preview.mime.startsWith("video/") ? (
            <video src={preview.url} controls playsInline className="w-full" />
          ) : (
            // The exact local original must bypass image optimization/re-encoding.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={preview.url} alt="端末に保管した原本" className="w-full" />
          )}
          <button type="button" className={secondaryButtonClass} onClick={close}>
            表示を閉じる
          </button>
        </div>
      ) : null}
      {mediaMessage ? <p role="status">{mediaMessage}</p> : null}
      {view.recovery?.drafts
        .filter(({ draft }) => draft.v2_capture?.commit && draft.survey_id === surveyId)
        .map(({ draft, links }) => (
          <article key={draft.id} className="rounded border p-3">
            <h3>{draft.form_values.current_vernacular_name || "名前未入力の観察"}の同期状況</h3>
            <p>
              {draft.form_values.observed_at} {draft.form_values.notes}
            </p>
            <SplitSyncPanel owner={owner} draftId={draft.draft_id} links={links} />
          </article>
        ))}
      <details>
        <summary className="min-h-11 py-3">この端末の保存済み記録・中断した記録</summary>
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={blocked}
          onClick={() => void recorder.refresh()}
        >
          保存状況を読み直す
        </button>
        <ul className="space-y-4">
          {view.recovery?.drafts
            .filter((r) => r.draft.v2_capture && r.draft.survey_id === surveyId)
            .map(({ draft, links }) => (
              <li key={draft.id} className="rounded border p-3">
                <p>
                  {draft.form_values.current_vernacular_name || "名前未入力の観察"}：
                  {draft.v2_capture?.commit ? "端末に保存済み" : "保存待ち・要確認"} ／
                  サーバー：観察ごとの同期状況で確認
                </p>
                <p className="whitespace-pre-wrap">{draft.form_values.notes}</p>
                {!view.draft && !view.entries.length ? (
                  <button
                    type="button"
                    disabled={blocked}
                    className={secondaryButtonClass}
                    onClick={async () => {
                      await recorder.resume(draft);
                      if (!recorder.current() || !form.current) return;
                      const restored = recorder.getSnapshot().draft;
                      if (!restored || restored.draft_id !== draft.draft_id) return;
                      for (const [key, value] of Object.entries(restored.form_values)) {
                        const element = form.current.elements.namedItem(key);
                        if (
                          element instanceof HTMLInputElement ||
                          element instanceof HTMLSelectElement ||
                          element instanceof HTMLTextAreaElement
                        )
                          element.value = value ?? "";
                      }
                    }}
                  >
                    この記録を開く
                  </button>
                ) : null}
                {links
                  .filter((l) => l.detached_at === null)
                  .sort((a, b) => a.display_order - b.display_order)
                  .map((l) => {
                    const original = view.recovery?.originals.find(
                      (o) => o.local_id === l.local_original_id,
                    );
                    return (
                      <div key={l.id} className="my-3">
                        <p className="break-all">
                          {l.display_order + 1}. {original?.original_filename || "原本"}
                        </p>
                        <p>
                          原本：
                          {original?.verification_state === "verified"
                            ? "アプリ内に保管済み"
                            : "保存失敗・要確認"}
                        </p>
                        {controls(l.local_original_id)}
                      </div>
                    );
                  })}
              </li>
            ))}
        </ul>
        <h3 className="mt-3 font-semibold">観察への関連付けが未完了の原本</h3>
        {view.recovery?.unlinked.map(({ original }) => (
          <div key={original.id} className="my-3 rounded border p-3">
            <p className="break-all">{original.original_filename || "原本"}</p>
            <p>
              原本：
              {original.verification_state === "verified"
                ? "アプリ内に保管済み"
                : "読み取り確認待ち・要確認"}
            </p>
            {controls(original.local_id)}
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={blocked || done}
              onClick={() => void recorder.selectRecovered(original, content())}
            >
              この観察に関連付ける
            </button>
          </div>
        ))}
      </details>
      <p className="text-xs">
        サイトデータ削除・OSの容量整理・端末故障では失われることがあります。必要な原本は個別に書き出し、保存先で確認してください。別ブラウザの保存領域とは共有しません。
      </p>
    </section>
  );
}
