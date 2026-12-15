import type { CaptureTimeSource } from "@/lib/supabase/database.types";
import type { CandidateSource, CandidateStrength } from "./candidates";

export const CAPTURE_TIME_SOURCE_LABELS: Record<CaptureTimeSource, string> = {
  device_file_time: "端末ファイル時刻（旧方式）",
  exif: "EXIF（タイムゾーン付き）",
  exif_assumed_zone: "EXIF（タイムゾーンを解釈）",
  container_metadata: "動画コンテナのメタデータ",
  overlay: "映像内の焼き込み時刻",
  filename: "ファイル名の日時",
  supporting_evidence: "補助証拠から転記",
  manual: "手入力",
};

export const STRENGTH_LABELS: Record<CandidateStrength, string> = {
  strong: "強",
  moderate: "中",
  weak: "弱",
};

/** Candidate id → what the media row records as captured_at_source (null = not recorded). */
export function captureSourceForCandidate(id: CandidateSource): CaptureTimeSource | null {
  switch (id) {
    case "exif":
      return "exif";
    case "exif_assumed_zone":
      return "exif_assumed_zone";
    case "filename":
      return "filename";
    case "file_time":
      return null; // weak evidence: never stored as a confirmed capture time
  }
}

export const EVIDENCE_KINDS = [
  { value: "google_photos_detail", label: "Google フォトの詳細画面" },
  { value: "device_photo_detail", label: "端末の写真詳細画面" },
  { value: "other", label: "その他の補助資料" },
] as const;

export function evidenceKindLabel(kind: string | null): string {
  return EVIDENCE_KINDS.find((k) => k.value === kind)?.label ?? kind ?? "補助資料";
}
