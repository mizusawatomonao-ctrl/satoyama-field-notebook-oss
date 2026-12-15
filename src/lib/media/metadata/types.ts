/**
 * Machine-extracted evidence from a media file. Mirrors media_metadata_extractions.
 * Raw strings are kept as found (no timezone interpretation happens here).
 */
export type FilenameTimeBasis = "local" | "utc" | "unknown";

export interface ExtractedMetadata {
  extractor: string;
  extractor_version: string;
  datetime_original_raw: string | null;
  offset_time_original_raw: string | null;
  subsec_time_original_raw: string | null;
  gps_latitude: number | null;
  gps_longitude: number | null;
  gps_altitude_m: number | null;
  gps_img_direction: number | null;
  make: string | null;
  model: string | null;
  focal_length_mm: number | null;
  f_number: number | null;
  exif_width: number | null;
  exif_height: number | null;
  orientation: number | null;
  file_last_modified: string | null;
  filename_datetime_raw: string | null;
  filename_pattern: string | null;
  filename_time_basis: FilenameTimeBasis | null;
  raw_tags: Record<string, string | number>;
  checksum_sha256: string | null;
}

/** Facts about the file that are not evidence of capture time but are stored on media_assets. */
export interface MediaFacts {
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  is_heic: boolean;
}

export const EXTRACTOR_NAME = "client/exifreader";
