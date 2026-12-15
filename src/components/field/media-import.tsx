"use client";

import { useCallback, useMemo, useState } from "react";
import {
  buildTimeCandidates,
  compareInstants,
  defaultCandidate,
  resolveCandidateInstant,
  type Agreement,
  type CandidateSource,
  type TimeCandidate,
} from "@/lib/media/metadata/candidates";
import { extractPhotoMetadata } from "@/lib/media/metadata/extract";
import {
  CAPTURE_TIME_SOURCE_LABELS,
  EVIDENCE_KINDS,
  STRENGTH_LABELS,
  captureSourceForCandidate,
} from "@/lib/media/metadata/labels";
import type { ExtractedMetadata, MediaFacts } from "@/lib/media/metadata/types";
import { formatBytes, validateMedia } from "@/lib/media/validate";
import { distanceMetres, formatDistance } from "@/lib/geo/distance";
import { formatInstant, instantToWallTime } from "@/lib/time/zoned";
import type { EnqueueMediaFile } from "@/lib/queue/sync";
import type { ObservedAtSource } from "@/lib/supabase/database.types";
import { Field, inputClass, secondaryButtonClass } from "@/components/ui";
import { WallTimeInput } from "@/components/form-bits";

export interface ReferencePoint {
  label: string;
  lat: number;
  lon: number;
}

interface ImportedOriginal {
  local_id: string;
  file: File;
  status: "extracting" | "ready";
  metadata: ExtractedMetadata | null;
  facts: MediaFacts | null;
  candidates: TimeCandidate[];
  chosen: CandidateSource | "none" | null;
  zone: string;
  rejected: string | null;
}

interface ImportedEvidence {
  local_id: string;
  file: File;
  kind: string;
  source_local_id: string | null;
  metadata: ExtractedMetadata | null;
  rejected: string | null;
}

type ObservedAtChoice =
  | { mode: "media"; local_id: string; auto: boolean }
  | { mode: "manual"; source: "manual" | "supporting_evidence" }
  | null;

export interface ObservedAtResult {
  /** "YYYY-MM-DDTHH:mm:ss" in the survey zone, or null when the manual input is used. */
  wall: string | null;
  source: ObservedAtSource;
}

const ZONE_OPTIONS = ["Asia/Tokyo", "UTC"];

export function useMediaImport(timeZone: string, maxBytes: number) {
  const [originals, setOriginals] = useState<ImportedOriginal[]>([]);
  const [evidence, setEvidence] = useState<ImportedEvidence[]>([]);
  const [choice, setChoice] = useState<ObservedAtChoice>(null);

  const addOriginals = useCallback(
    async (files: File[]) => {
      const fresh: ImportedOriginal[] = files.map((file) => {
        const v = validateMedia(file.type, file.size, maxBytes);
        return {
          local_id: crypto.randomUUID(),
          file,
          status: v.ok ? "extracting" : "ready",
          metadata: null,
          facts: null,
          candidates: [],
          chosen: null,
          zone: timeZone,
          rejected: v.ok ? null : v.message,
        };
      });
      setOriginals((prev) => [...prev, ...fresh]);
      for (const item of fresh) {
        if (item.rejected) continue;
        try {
          const { metadata, facts } = await extractPhotoMetadata(item.file);
          const candidates = buildTimeCandidates(metadata);
          const preset = defaultCandidate(candidates);
          setOriginals((prev) =>
            prev.map((o) =>
              o.local_id === item.local_id
                ? {
                    ...o,
                    status: "ready",
                    metadata,
                    facts,
                    candidates,
                    chosen: preset?.id ?? "none",
                  }
                : o,
            ),
          );
        } catch {
          setOriginals((prev) =>
            prev.map((o) =>
              o.local_id === item.local_id
                ? { ...o, status: "ready", rejected: "メタデータを読み取れませんでした" }
                : o,
            ),
          );
        }
      }
    },
    [maxBytes, timeZone],
  );

  const addEvidence = useCallback(
    async (files: File[]) => {
      const fresh: ImportedEvidence[] = files.map((file) => {
        const v = validateMedia(file.type, file.size, maxBytes);
        return {
          local_id: crypto.randomUUID(),
          file,
          kind: "google_photos_detail",
          source_local_id: originals[0]?.local_id ?? null,
          metadata: null,
          rejected: v.ok ? null : v.message,
        };
      });
      setEvidence((prev) => [...prev, ...fresh]);
      for (const item of fresh) {
        if (item.rejected) continue;
        try {
          const { metadata } = await extractPhotoMetadata(item.file);
          setEvidence((prev) =>
            prev.map((e) => (e.local_id === item.local_id ? { ...e, metadata } : e)),
          );
        } catch {
          /* evidence without metadata is fine */
        }
      }
    },
    [maxBytes, originals],
  );

  const resolved = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const o of originals) {
      if (o.rejected || o.chosen === null || o.chosen === "none") {
        map.set(o.local_id, null);
        continue;
      }
      const candidate = o.candidates.find((c) => c.id === o.chosen);
      map.set(o.local_id, candidate ? resolveCandidateInstant(candidate, o.zone) : null);
    }
    return map;
  }, [originals]);

  const usable = originals.filter((o) => !o.rejected);
  const agreement: Agreement = compareInstants(usable.map((o) => resolved.get(o.local_id) ?? null));

  // Propose a choice only when every original agrees within a minute; otherwise the
  // user must pick explicitly. The proposal is visible and changeable.
  const effectiveChoice: ObservedAtChoice = useMemo(() => {
    if (choice) return choice;
    if (usable.length === 0) return null;
    const first = usable[0];
    if ((agreement === "single" || agreement === "same_minute") && resolved.get(first.local_id)) {
      return { mode: "media", local_id: first.local_id, auto: true };
    }
    return null;
  }, [choice, usable, agreement, resolved]);

  const observedAt: ObservedAtResult | null = useMemo(() => {
    if (usable.length === 0) return null; // field-capture path: form's own datetime input
    if (!effectiveChoice) return null;
    if (effectiveChoice.mode === "manual") return { wall: null, source: effectiveChoice.source };
    const o = usable.find((x) => x.local_id === effectiveChoice.local_id);
    const instant = o ? resolved.get(o.local_id) : null;
    if (!o || !instant || o.chosen === null || o.chosen === "none") return null;
    return { wall: instantToWallTime(instant, timeZone, true), source: o.chosen };
  }, [usable, effectiveChoice, resolved, timeZone]);

  const buildEnqueueFiles = useCallback((): EnqueueMediaFile[] => {
    const out: EnqueueMediaFile[] = [];
    for (const o of originals) {
      if (o.rejected) continue;
      const instant = resolved.get(o.local_id) ?? null;
      const source = o.chosen && o.chosen !== "none" ? captureSourceForCandidate(o.chosen) : null;
      out.push({
        local_id: o.local_id,
        blob: o.file,
        mime: o.file.type,
        size: o.file.size,
        name: o.file.name || null,
        lastModified: o.file.lastModified || null,
        media_role: "original",
        captured_at: source && instant ? instant : null,
        captured_at_source: source && instant ? source : null,
        width: o.facts?.width ?? null,
        height: o.facts?.height ?? null,
        duration_ms: o.facts?.duration_ms ?? null,
        extraction: o.metadata,
      });
    }
    for (const e of evidence) {
      if (e.rejected) continue;
      out.push({
        local_id: e.local_id,
        blob: e.file,
        mime: e.file.type,
        size: e.file.size,
        name: e.file.name || null,
        lastModified: e.file.lastModified || null,
        media_role: "supporting_evidence",
        evidence_kind: e.kind,
        source_local_id: e.source_local_id,
        captured_at: null,
        captured_at_source: null,
        extraction: e.metadata,
      });
    }
    return out;
  }, [originals, evidence, resolved]);

  const reset = useCallback(() => {
    setOriginals([]);
    setEvidence([]);
    setChoice(null);
  }, []);

  return {
    originals,
    evidence,
    resolved,
    agreement,
    choice: effectiveChoice,
    setChoice,
    observedAt,
    addOriginals,
    addEvidence,
    setOriginals,
    setEvidence,
    buildEnqueueFiles,
    reset,
    ready: originals.every((o) => o.status === "ready"),
    /** true when originals exist but the observation time is still undecided. */
    blocked: usable.length > 0 && observedAt === null,
  };
}

export type MediaImport = ReturnType<typeof useMediaImport>;

const AGREEMENT_TEXT: Record<Agreement, string> = {
  single: "",
  same_minute:
    "すべての写真の時刻が同じ 1 分以内です。先頭の写真の時刻を自動選択しました（変更できます）。",
  within_hour:
    "写真の時刻が 1 時間以内でずれています。観察の時刻として採用する写真を選んでください。",
  same_day:
    "同じ日の別の時間帯の写真が混在しています。観察の時刻として採用する写真を選んでください。",
  different_days:
    "別の日に撮影された写真が混在しています。同じ観察として登録してよいか確認し、採用する時刻を明示的に選んでください。",
  mixed:
    "撮影時刻が確定していない写真があります。各写真の候補を確認してから採用する時刻を選んでください。",
};

export function MediaImportPanel({
  imp,
  timeZone,
  referencePoints,
  mode = "create",
}: {
  imp: MediaImport;
  timeZone: string;
  referencePoints: ReferencePoint[];
  mode?: "create" | "append";
}) {
  const zones = Array.from(
    new Set([timeZone, ...ZONE_OPTIONS, Intl.DateTimeFormat().resolvedOptions().timeZone]),
  );
  const usable = imp.originals.filter((o) => !o.rejected);

  return (
    <div className="flex flex-col gap-3" data-testid="media-import">
      <span className="text-sm">写真・動画（任意）</span>
      <div className="grid grid-cols-2 gap-2">
        <label className={secondaryButtonClass}>
          カメラで撮影
          <input
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            data-testid="input-camera"
            onChange={(e) => {
              void imp.addOriginals(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
        </label>
        <label className={secondaryButtonClass}>
          写真・動画を選ぶ
          <input
            type="file"
            accept="image/*,video/mp4,video/webm,video/*"
            multiple
            className="hidden"
            data-testid="input-originals"
            onChange={(e) => {
              void imp.addOriginals(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
        </label>
      </div>

      {imp.originals.map((o, index) => (
        <div
          key={o.local_id}
          className="rounded-md border border-current/15 p-3 text-sm"
          data-testid="imported-original"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="min-w-0">
              <span className="block truncate font-medium">
                {index + 1}. {o.file.name || "(無題)"}
              </span>
              <span className="block text-xs opacity-60">
                {formatBytes(o.file.size)}
                {o.facts?.width ? ` ・ ${o.facts.width}×${o.facts.height}` : ""}
                {o.metadata?.make || o.metadata?.model
                  ? ` ・ ${[o.metadata.make, o.metadata.model].filter(Boolean).join(" ")}`
                  : ""}
              </span>
            </span>
            <button
              type="button"
              className="shrink-0 text-xs underline"
              onClick={() =>
                imp.setOriginals((prev) => prev.filter((x) => x.local_id !== o.local_id))
              }
            >
              外す
            </button>
          </div>

          {o.rejected ? <p className="mt-1 text-xs text-red-700">{o.rejected}</p> : null}
          {o.facts?.is_heic ? (
            <p className="mt-1 text-xs text-amber-800">
              HEIC/HEIF
              形式です。原本はそのまま保存されますが、このブラウザではプレビューできません。
            </p>
          ) : null}
          {o.status === "extracting" ? (
            <p className="mt-1 text-xs opacity-70">メタデータを読み取り中…</p>
          ) : null}

          {o.status === "ready" && !o.rejected ? (
            <fieldset className="mt-2 flex flex-col gap-1">
              <legend className="text-xs opacity-70">撮影日時の候補（出所と強さ）</legend>
              {o.candidates.length === 0 ? (
                <p className="text-xs opacity-70">
                  この写真からは撮影日時を読み取れませんでした（EXIF
                  なし・認識できるファイル名なし）。
                </p>
              ) : null}
              {o.candidates.map((c) => (
                <label key={c.id} className="flex items-start gap-2 py-1">
                  <input
                    type="radio"
                    name={`candidate-${o.local_id}`}
                    checked={o.chosen === c.id}
                    onChange={() =>
                      imp.setOriginals((prev) =>
                        prev.map((x) => (x.local_id === o.local_id ? { ...x, chosen: c.id } : x)),
                      )
                    }
                    className="mt-1"
                  />
                  <span className={c.strength === "weak" ? "opacity-60" : ""}>
                    <span className="mr-1 rounded border border-current/30 px-1 text-xs">
                      {STRENGTH_LABELS[c.strength]}
                    </span>
                    {c.label}
                    <span className="block text-xs opacity-70">{c.detail}</span>
                    {c.instant ? (
                      <span className="block text-xs">
                        → {formatInstant(c.instant, o.zone, true, true)}
                      </span>
                    ) : c.wall && o.chosen === c.id ? (
                      <span className="block text-xs">
                        → {c.wall.replace("T", " ")} を {o.zone} として解釈
                      </span>
                    ) : null}
                  </span>
                </label>
              ))}
              <label className="flex items-start gap-2 py-1">
                <input
                  type="radio"
                  name={`candidate-${o.local_id}`}
                  checked={o.chosen === "none"}
                  onChange={() =>
                    imp.setOriginals((prev) =>
                      prev.map((x) => (x.local_id === o.local_id ? { ...x, chosen: "none" } : x)),
                    )
                  }
                  className="mt-1"
                />
                <span>採用しない（この写真の撮影時刻は不明のまま）</span>
              </label>
              {o.candidates.find((c) => c.id === o.chosen)?.needsZone ? (
                <Field label="タイムゾーンの解釈（必ず確認）">
                  <select
                    value={o.zone}
                    onChange={(e) =>
                      imp.setOriginals((prev) =>
                        prev.map((x) =>
                          x.local_id === o.local_id ? { ...x, zone: e.target.value } : x,
                        ),
                      )
                    }
                    className={inputClass}
                  >
                    {zones.map((z) => (
                      <option key={z} value={z}>
                        {z}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              {o.metadata?.gps_latitude !== null && o.metadata?.gps_latitude !== undefined ? (
                <p className="text-xs opacity-80">
                  EXIF の位置: {o.metadata.gps_latitude.toFixed(5)},{" "}
                  {o.metadata.gps_longitude?.toFixed(5)}
                  {referencePoints.length > 0
                    ? " ・ " +
                      referencePoints
                        .map((r) => ({
                          ...r,
                          d: distanceMetres(
                            { lat: o.metadata!.gps_latitude!, lon: o.metadata!.gps_longitude! },
                            r,
                          ),
                        }))
                        .sort((a, b) => a.d - b.d)
                        .slice(0, 3)
                        .map((r) => `${r.label} から ${formatDistance(r.d)}`)
                        .join("、")
                    : ""}
                  （位置は証拠として保存され、外部には送信されません）
                </p>
              ) : (
                <p className="text-xs opacity-60">
                  {mode === "append"
                    ? "EXIF に位置情報はありません。観察の地点は変更されません。"
                    : "EXIF に位置情報はありません。地点を選んでください。"}
                </p>
              )}
            </fieldset>
          ) : null}
        </div>
      ))}

      {mode === "create" && usable.length > 0 ? (
        <fieldset
          className="rounded-md border border-accent/40 p-3 text-sm"
          data-testid="observed-at-choice"
        >
          <legend className="text-xs opacity-70">観察の日時として採用する時刻</legend>
          {AGREEMENT_TEXT[imp.agreement] ? (
            <p
              className={
                imp.agreement === "different_days"
                  ? "mb-2 text-xs text-red-700"
                  : "mb-2 text-xs opacity-80"
              }
            >
              {AGREEMENT_TEXT[imp.agreement]}
            </p>
          ) : null}
          {usable.map((o, index) => {
            const instant = imp.resolved.get(o.local_id) ?? null;
            const selected = imp.choice?.mode === "media" && imp.choice.local_id === o.local_id;
            return (
              <label key={o.local_id} className="flex items-start gap-2 py-1">
                <input
                  type="radio"
                  name="observed-at-choice"
                  disabled={!instant}
                  checked={selected}
                  onChange={() =>
                    imp.setChoice({ mode: "media", local_id: o.local_id, auto: false })
                  }
                  className="mt-1"
                />
                <span>
                  写真 {index + 1} の時刻
                  {instant ? `: ${formatInstant(instant, timeZone, true, true)}` : "（未確定）"}
                  {o.chosen && o.chosen !== "none" ? (
                    <span className="block text-xs opacity-70">
                      出所:{" "}
                      {captureSourceForCandidate(o.chosen)
                        ? CAPTURE_TIME_SOURCE_LABELS[captureSourceForCandidate(o.chosen)!]
                        : "ファイルの更新時刻（弱い証拠）"}
                      {selected && imp.choice?.mode === "media" && imp.choice.auto
                        ? " ・ 自動選択"
                        : ""}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
          <label className="flex items-start gap-2 py-1">
            <input
              type="radio"
              name="observed-at-choice"
              checked={imp.choice?.mode === "manual"}
              onChange={() => imp.setChoice({ mode: "manual", source: "manual" })}
              className="mt-1"
            />
            <span>手入力する（下の日時欄に入力）</span>
          </label>
          {imp.choice?.mode === "manual" ? (
            <div className="mt-2 flex flex-col gap-2">
              <Field label="観察日時（手入力）">
                <WallTimeInput name="observed_at_manual" timeZone={timeZone} />
              </Field>
              {imp.evidence.length > 0 ? (
                <Field label="この日時の根拠">
                  <select
                    value={imp.choice.source}
                    onChange={(e) =>
                      imp.setChoice({
                        mode: "manual",
                        source: e.target.value as "manual" | "supporting_evidence",
                      })
                    }
                    className={inputClass}
                  >
                    <option value="manual">手入力（記憶・現地記録など）</option>
                    <option value="supporting_evidence">
                      補助証拠（スクリーンショット等）から転記
                    </option>
                  </select>
                </Field>
              ) : null}
            </div>
          ) : null}
        </fieldset>
      ) : null}

      {mode === "create" ? (
        <details className="text-sm" open={imp.evidence.length > 0}>
          <summary className="cursor-pointer py-2 opacity-70">
            補助証拠を追加（Google フォトや端末の詳細画面のスクリーンショット）
          </summary>
          <div className="flex flex-col gap-2 pt-2">
            <p className="text-xs opacity-70">
              補助証拠は原本とは別に保存され、撮影時刻の根拠としては自動採用されません。表示された値は人間が確認して手入力します。
            </p>
            <label className={secondaryButtonClass}>
              スクリーンショットを選ぶ
              <input
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                data-testid="input-evidence"
                disabled={usable.length === 0}
                onChange={(e) => {
                  void imp.addEvidence(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
            </label>
            {usable.length === 0 ? (
              <span className="text-xs opacity-60">先に原本の写真を追加してください。</span>
            ) : null}
            {imp.evidence.map((ev) => (
              <div key={ev.local_id} className="rounded-md border border-current/15 p-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate">補助証拠: {ev.file.name || "(無題)"}</span>
                  <button
                    type="button"
                    className="underline"
                    onClick={() =>
                      imp.setEvidence((prev) => prev.filter((x) => x.local_id !== ev.local_id))
                    }
                  >
                    外す
                  </button>
                </div>
                {ev.rejected ? <p className="text-red-700">{ev.rejected}</p> : null}
                <div className="mt-1 grid grid-cols-2 gap-2">
                  <select
                    value={ev.kind}
                    onChange={(e) =>
                      imp.setEvidence((prev) =>
                        prev.map((x) =>
                          x.local_id === ev.local_id ? { ...x, kind: e.target.value } : x,
                        ),
                      )
                    }
                    className={inputClass}
                  >
                    {EVIDENCE_KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                  <select
                    value={ev.source_local_id ?? ""}
                    onChange={(e) =>
                      imp.setEvidence((prev) =>
                        prev.map((x) =>
                          x.local_id === ev.local_id
                            ? { ...x, source_local_id: e.target.value || null }
                            : x,
                        ),
                      )
                    }
                    className={inputClass}
                  >
                    {usable.map((o, i) => (
                      <option key={o.local_id} value={o.local_id}>
                        写真 {i + 1} の補助
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
