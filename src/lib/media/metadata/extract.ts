import { parseFilenameDatetime } from "./filename-patterns";
import { sha256Hex } from "./checksum";
import { EXTRACTOR_NAME, type ExtractedMetadata, type MediaFacts } from "./types";
import { dimensionFromTag } from "./dimensions";
import { version as exifreaderVersion } from "exifreader/package.json";

/**
 * Client-side metadata extraction. No network, no external service: the
 * original bytes the user picked are parsed in the browser. exifreader is
 * loaded lazily (only when importing photos) and wrapped here so it can be
 * swapped; the extractor name/version is stored with every extraction row.
 *
 * Only allow-listed tags are kept in raw_tags (no MakerNote, thumbnails or
 * free-text comments). GPS is evidence and stays private (RLS); it is never
 * logged.
 */

const RAW_TAG_ALLOWLIST = [
  "DateTimeOriginal",
  "DateTimeDigitized",
  "DateTime",
  "OffsetTimeOriginal",
  "OffsetTimeDigitized",
  "OffsetTime",
  "SubSecTimeOriginal",
  "Make",
  "Model",
  "Software",
  "Orientation",
  "PixelXDimension",
  "PixelYDimension",
  "ImageWidth",
  "ImageHeight",
  "FocalLength",
  "FocalLengthIn35mmFilm",
  "FNumber",
  "ExposureTime",
  "ISOSpeedRatings",
  "Flash",
  "WhiteBalance",
  "LensModel",
  "GPSLatitude",
  "GPSLatitudeRef",
  "GPSLongitude",
  "GPSLongitudeRef",
  "GPSAltitude",
  "GPSAltitudeRef",
  "GPSImgDirection",
  "GPSImgDirectionRef",
  "GPSDateStamp",
  "GPSTimeStamp",
  "GPSProcessingMethod",
] as const;

const RAW_TAGS_MAX_BYTES = 24 * 1024;

type TagValue = { description?: unknown; value?: unknown } | undefined;
type TagGroup = Record<string, TagValue> | undefined;

function desc(tag: TagValue): string | null {
  const d = tag?.description;
  if (d === undefined || d === null) return null;
  const s = String(d).trim();
  return s === "" ? null : s.slice(0, 200);
}

function rational(tag: TagValue): number | null {
  const v = tag?.value;
  if (Array.isArray(v) && v.length >= 1) {
    const first = Array.isArray(v[0]) ? v[0] : v;
    if (Array.isArray(first) && first.length === 2 && Number(first[1]) !== 0) {
      return Number(first[0]) / Number(first[1]);
    }
  }
  if (typeof v === "number") return v;
  const d = desc(tag);
  const n = d ? Number.parseFloat(d) : NaN;
  return Number.isFinite(n) ? n : null;
}

function integer(tag: TagValue): number | null {
  const v = tag?.value;
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (Array.isArray(v) && typeof v[0] === "number") return Math.trunc(v[0]);
  const d = desc(tag);
  const n = d ? Number.parseInt(d, 10) : NaN;
  return Number.isFinite(n) ? n : null;
}

function number(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export interface ExtractInput {
  buffer: ArrayBuffer;
  filename: string | null;
  lastModified: number | null;
  strict?: boolean;
}

/** Core extractor (pure w.r.t. DOM): usable in Node tests and the browser. */
export async function extractFromBuffer(input: ExtractInput): Promise<ExtractedMetadata> {
  const tags = await extractMetadataTags(input);
  return { ...tags, checksum_sha256: await sha256Hex(input.buffer) };
}

/** Parse tags from bytes whose identity the caller has already established. */
export async function extractMetadataTags(
  input: ExtractInput,
): Promise<Omit<ExtractedMetadata, "checksum_sha256">> {
  const ExifReader = await import("exifreader");
  // Node exposes the CommonJS parser on the default export.
  const load = ExifReader.load ?? ExifReader.default.load;
  let tags: {
    exif?: TagGroup;
    gps?: Record<string, unknown>;
    file?: TagGroup;
    pngFile?: TagGroup;
  } = {};
  try {
    tags = load(input.buffer, { expanded: true, includeUnknown: false }) as typeof tags;
  } catch (error) {
    // Not an EXIF-bearing file (PNG screenshot, stripped JPEG, …): evidence is simply absent.
    if (input.strict) throw error;
  }
  const exif = tags.exif ?? {};
  const gps = tags.gps ?? {};
  const file = tags.file ?? {};
  const pngFile = tags.pngFile ?? {};

  const raw: Record<string, string | number> = {};
  let bytes = 0;
  for (const key of RAW_TAG_ALLOWLIST) {
    const d = desc(exif[key]);
    if (d === null) continue;
    bytes += key.length + d.length + 6;
    if (bytes > RAW_TAGS_MAX_BYTES) break;
    raw[key] = d;
  }

  const filename = parseFilenameDatetime(input.filename);

  return {
    extractor: EXTRACTOR_NAME,
    extractor_version: exifreaderVersion,
    datetime_original_raw: desc(exif.DateTimeOriginal),
    offset_time_original_raw: desc(exif.OffsetTimeOriginal),
    subsec_time_original_raw: desc(exif.SubSecTimeOriginal),
    gps_latitude: number(gps.Latitude),
    gps_longitude: number(gps.Longitude),
    gps_altitude_m: number(gps.Altitude),
    gps_img_direction: rational(exif.GPSImgDirection),
    make: desc(exif.Make),
    model: desc(exif.Model),
    focal_length_mm: rational(exif.FocalLength),
    f_number: rational(exif.FNumber),
    exif_width:
      dimensionFromTag(exif.PixelXDimension) ??
      dimensionFromTag(file["Image Width"]) ??
      dimensionFromTag(pngFile["Image Width"]),
    exif_height:
      dimensionFromTag(exif.PixelYDimension) ??
      dimensionFromTag(file["Image Height"]) ??
      dimensionFromTag(pngFile["Image Height"]),
    orientation: integer(exif.Orientation),
    file_last_modified:
      input.lastModified && input.lastModified > 0
        ? new Date(input.lastModified).toISOString()
        : null,
    filename_datetime_raw: filename?.raw ?? null,
    filename_pattern: filename?.pattern ?? null,
    filename_time_basis: filename?.basis ?? null,
    raw_tags: raw,
  };
}

export function isHeic(file: { type: string; name: string }): boolean {
  return (
    file.type === "image/heic" ||
    file.type === "image/heif" ||
    /\.(heic|heif)$/i.test(file.name ?? "")
  );
}

/** Browser wrapper: reads the File, extracts evidence and basic facts (dimensions / duration). */
export async function extractPhotoMetadata(
  file: File,
): Promise<{ metadata: ExtractedMetadata; facts: MediaFacts }> {
  const buffer = await file.arrayBuffer();
  const metadata = await extractFromBuffer({
    buffer,
    filename: file.name || null,
    lastModified: file.lastModified || null,
  });
  const facts: MediaFacts = { width: null, height: null, duration_ms: null, is_heic: isHeic(file) };
  if (file.type.startsWith("image/") && !facts.is_heic && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      facts.width = bitmap.width;
      facts.height = bitmap.height;
      bitmap.close();
    } catch {
      // undecodable in this browser (e.g. HEIC): dimensions stay unknown
    }
  }
  if (file.type.startsWith("video/") && typeof document !== "undefined") {
    Object.assign(facts, await probeVideo(file));
  }
  return { metadata, facts };
}

export function probeVideo(file: File): Promise<Partial<MediaFacts>> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    const done = (facts: Partial<MediaFacts>) => {
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(facts);
    };
    const timer = setTimeout(() => done({}), 10_000);
    video.onloadedmetadata = () =>
      done({
        width: video.videoWidth || null,
        height: video.videoHeight || null,
        duration_ms: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : null,
      });
    video.onerror = () => done({});
    video.src = url;
  });
}
