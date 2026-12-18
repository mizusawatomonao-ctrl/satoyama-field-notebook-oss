"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { inputClass, secondaryButtonClass } from "@/components/ui";
import { formatInstant } from "@/lib/time/zoned";
import {
  targetAssociation,
  targetAvailable,
  targetKey,
  targetName,
  targetSize,
  targetSurveys,
  type CanonicalObservation,
  type CustodySurvey,
  type CustodyTarget,
} from "@/lib/media/original-custody/workspace";
import { formatCustodySize } from "./external-custody-files";
import { NativeMediaThumbnail } from "./native-media-summary";

export const surveyName = (survey: CustodySurvey) => survey.name || "調査";
export const surveyDate = (survey: CustodySurvey) =>
  formatInstant(survey.started_at, survey.time_zone, false).slice(0, 10);
export const exactSize = (size: number) => size.toLocaleString("ja-JP") + " B";

export function observationInfo(
  target: CustodyTarget,
  observations: Map<string, CanonicalObservation>,
) {
  const association = targetAssociation(target);
  const item = association && observations.get(association.observation);
  const row = item?.survey_id === association?.survey ? item : undefined;
  const identityMatches =
    target.source === "server" ||
    row?.client_sync_id === target.row.original?.associations[0]?.observationClientId;
  const timestamp =
    identityMatches && row?.observed_at && row.observed_at_source !== "unknown"
      ? row.observed_at
      : null;
  return {
    label:
      (identityMatches && (row?.current_vernacular_name || row?.current_scientific_name)) ||
      (target.source === "server" && target.row.label) ||
      "名前未登録の観察",
    timestamp: timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : null,
    authorized: !!row && identityMatches,
  };
}

export function availabilityNotice(target: CustodyTarget) {
  if (target.source === "server") {
    if (targetAvailable(target)) return "";
    return {
      absent: "サーバー原本が見つかりません",
      not_received: "サーバーに原本がありません",
      unverified: "原本を取得できるか未確認です",
      catalog_present: "原本の一致・来歴を確認できません",
      retirement_pending: "サーバー原本の退役処理中です",
      retirement_uncertain: "サーバー原本の退役結果を確認中です",
      server_original_retired: "サーバー原本は退役済みです。原本は外部保管先をご確認ください",
    }[target.row.availability];
  }
  if (target.row.availability === "purged")
    return "この端末のコピーは整理済みです。原本は外部保管先を確認してください。";
  if (target.row.availability === "missing") return "端末原本が見つかりません";
  if (target.row.availability === "inconsistent") return "端末原本と記録が一致しません";
  return {
    finalized: "",
    unsent: "未送信です。原本救済から保存できます",
    uncertain: "同期結果が不明です。原本救済を確認してください",
    hold: "原本と観察の対応を確認してください",
  }[target.row.state];
}

const backupFilter = {
  all: "すべて",
  checked: "確認済み",
  unchecked: "未確認",
  attention: "要確認・不一致",
  purged: "端末コピー整理済み",
};
export type BackupStatus = Exclude<keyof typeof backupFilter, "all">;

export function CustodyTargetList({
  targets,
  surveys,
  observations,
  selected,
  disabled,
  onSelection,
  status,
  statusText,
  transferText,
  onRetry,
  canRetry,
  onSaveFolder,
}: {
  targets: CustodyTarget[];
  surveys: CustodySurvey[];
  observations: Map<string, CanonicalObservation>;
  selected: Map<string, CustodyTarget>;
  disabled: boolean;
  onSelection: (selected: Map<string, CustodyTarget>) => void;
  status: (target: CustodyTarget) => BackupStatus;
  statusText: (target: CustodyTarget) => string;
  transferText: (target: CustodyTarget) => string | undefined;
  onRetry?: (target: CustodyTarget) => void;
  canRetry: (target: CustodyTarget) => boolean;
  onSaveFolder?: (target: CustodyTarget) => void;
}) {
  const [query, setQuery] = useState("");
  const [surveyId, setSurveyId] = useState("");
  const [date, setDate] = useState("");
  const [filter, setFilter] = useState<keyof typeof backupFilter>("all");
  const surveyControl = useId();
  const statusControl = useId();
  const surveyById = new Map(surveys.map((survey) => [survey.id, survey]));
  const visible = targets
    .map((target) => ({ target, ...observationInfo(target, observations) }))
    .filter(
      ({ target, label }) =>
        (!surveyId || targetSurveys(target).includes(surveyId)) &&
        (!date ||
          targetSurveys(target).some((id) => {
            const survey = surveyById.get(id);
            return survey && surveyDate(survey) === date;
          })) &&
        (filter === "all" || status(target) === filter) &&
        label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
    )
    .sort(
      (a, b) =>
        (b.timestamp ? Date.parse(b.timestamp) : -Infinity) -
        (a.timestamp ? Date.parse(a.timestamp) : -Infinity),
    );
  const selectable = visible.filter(({ target }) => targetAvailable(target));
  return (
    <section aria-label="原本一覧" className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label>
          観察名で検索
          <input
            type="search"
            className={inputClass}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label>
          調査日
          <input
            type="date"
            className={inputClass}
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </label>
        <div>
          <label htmlFor={surveyControl}>調査</label>
          <select
            id={surveyControl}
            className={inputClass}
            value={surveyId}
            onChange={(event) => setSurveyId(event.target.value)}
          >
            <option value="">すべての調査</option>
            {surveys.map((survey) => (
              <option key={survey.id} value={survey.id}>
                {surveyName(survey)} ／ {surveyDate(survey)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={statusControl}>バックアップ状況</label>
          <select
            id={statusControl}
            className={inputClass}
            value={filter}
            onChange={(event) => {
              const value = event.target.value as keyof typeof backupFilter;
              setFilter(value);
            }}
          >
            {Object.entries(backupFilter).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={disabled || !selectable.length}
          onClick={() => {
            const next = new Map(selected);
            for (const { target } of selectable) {
              const key = targetKey(target);
              if (!next.has(key)) next.set(key, target);
            }
            if (next.size > selected.size) onSelection(next);
          }}
        >
          表示中の全件を選択
        </button>
        {!!selected.size && (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={disabled}
            onClick={() => onSelection(new Map())}
          >
            選択を解除
          </button>
        )}
      </div>
      {!visible.length && <p>条件に一致する原本はありません。</p>}
      <ul className="divide-y divide-current/15">
        {visible.map(({ target, label, timestamp, authorized }) => {
          const key = targetKey(target);
          const survey = surveyById.get(targetSurveys(target)[0]);
          const observed = timestamp
            ? formatInstant(timestamp, survey?.time_zone ?? "UTC")
            : "不明";
          const association = targetAssociation(target);
          const mime = target.source === "server" ? target.row.mime : target.row.original?.mime;
          const video = mime?.startsWith("video/");
          const ownerPreview =
            target.source === "device" &&
            target.row.original?.associations[0]?.receipt.kind === "preview";
          const derivative =
            target.source === "server"
              ? target.row.derivatives.includes(video ? "poster" : "thumbnail")
              : !!association && authorized;
          const registeredPreview =
            target.source === "server" &&
            !video &&
            !derivative &&
            target.row.derivatives.includes("preview");
          const missing = availabilityNotice(target);
          const transfer = transferText(target);
          return (
            <li key={key} className="space-y-1 py-3">
              <div className="flex gap-3">
                {association && (derivative || registeredPreview) && (
                  <NativeMediaThumbnail
                    mediaAssetId={association.media}
                    observationId={association.observation}
                    video={video}
                    ownerPreview={ownerPreview}
                    registeredPreview={registeredPreview}
                  />
                )}
                <div className="min-w-0 flex-1">
                  <label className="flex min-h-9 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={selected.has(key)}
                      disabled={disabled || !targetAvailable(target)}
                      onChange={(event) => {
                        const next = new Map(selected);
                        if (event.target.checked) next.set(key, target);
                        else next.delete(key);
                        onSelection(next);
                      }}
                    />
                    <span className="break-words font-semibold">{label}</span>
                  </label>
                  <p className="text-sm">観察日時 {observed}</p>
                  <p className="text-sm">
                    {survey ? `${surveyName(survey)} ／ ${surveyDate(survey)}` : "調査不明"} ／{" "}
                    {targetSize(target) ? formatCustodySize(targetSize(target)) : "容量不明"}
                  </p>
                  <p className="text-sm">{statusText(target)}</p>
                </div>
              </div>
              {missing && <p className="text-sm font-medium">{missing}</p>}
              {transfer && <p className="text-sm font-medium">{transfer}</p>}
              {onRetry && canRetry(target) && selected.has(key) && (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={disabled}
                  onClick={() => onRetry(target)}
                >
                  このファイルの保存を再試行
                </button>
              )}
              <details className="text-sm">
                <summary className="cursor-pointer">写真・動画の詳細</summary>
                <p>観察日時 {observed}</p>
                <p>{survey ? `${surveyName(survey)} ／ ${surveyDate(survey)}` : "調査不明"}</p>
                <p className="break-all">
                  {targetName(target) ?? "ファイル名不明"} ／{" "}
                  {targetSize(target) ? exactSize(targetSize(target)) : "容量不明"}
                </p>
                <p>保管場所 {target.source === "server" ? "サーバー" : "この端末"}</p>
                {association && (target.source === "server" || authorized) && (
                  <Link
                    className="text-accent underline"
                    href={`/observations/${association.observation}/edit`}
                    prefetch={false}
                  >
                    観察を開く
                  </Link>
                )}
                {onSaveFolder && selected.has(key) && targetAvailable(target) && (
                  <p>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      disabled={disabled}
                      onClick={() => onSaveFolder(target)}
                    >
                      このファイルの保存先フォルダーを選ぶ
                    </button>
                  </p>
                )}
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
