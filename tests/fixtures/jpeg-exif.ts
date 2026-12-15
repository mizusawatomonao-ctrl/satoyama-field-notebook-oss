import piexif from "piexifjs";

/** Smallest valid baseline JPEG (1×1). exifreader only needs the segment structure. */
const MINIMAL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

export interface FixtureExif {
  dateTimeOriginal?: string; // "2026:08:23 10:00:39"
  offsetTimeOriginal?: string; // "+09:00"
  gps?: { lat: number; lon: number; alt?: number };
  gpsProcessingMethod?: string;
  make?: string;
  model?: string;
  focalLengthMm?: number;
  fNumber?: number;
  width?: number;
  height?: number;
}

function toDms(deg: number): [number, number][] {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const mFloat = (abs - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60 * 100);
  return [
    [d, 1],
    [m, 1],
    [s, 100],
  ];
}

// piexifjs (2022) predates OffsetTime*; register the tags so dump() can write them.
const OFFSET_TAGS: Record<number, { name: string; type: string }> = {
  0x9010: { name: "OffsetTime", type: "Ascii" },
  0x9011: { name: "OffsetTimeOriginal", type: "Ascii" },
  0x9012: { name: "OffsetTimeDigitized", type: "Ascii" },
};
for (const [code, def] of Object.entries(OFFSET_TAGS)) {
  piexif.TAGS.Exif[Number(code)] = def;
}

/** Build a JPEG buffer carrying the given EXIF (or none when `exif` is null). */
export function buildJpeg(exif: FixtureExif | null): Buffer {
  const base = Buffer.from(MINIMAL_JPEG_BASE64, "base64").toString("binary");
  if (!exif) return Buffer.from(base, "binary");
  const zeroth: Record<number, unknown> = {};
  const exifIfd: Record<number, unknown> = {};
  const gpsIfd: Record<number, unknown> = {};
  if (exif.gpsProcessingMethod !== undefined)
    gpsIfd[piexif.GPSIFD.GPSProcessingMethod] =
      "ASCII\u0000\u0000\u0000" + exif.gpsProcessingMethod;
  if (exif.make) zeroth[piexif.ImageIFD.Make] = exif.make;
  if (exif.model) zeroth[piexif.ImageIFD.Model] = exif.model;
  if (exif.dateTimeOriginal) exifIfd[piexif.ExifIFD.DateTimeOriginal] = exif.dateTimeOriginal;
  if (exif.offsetTimeOriginal) exifIfd[0x9011] = exif.offsetTimeOriginal; // OffsetTimeOriginal
  if (exif.focalLengthMm)
    exifIfd[piexif.ExifIFD.FocalLength] = [Math.round(exif.focalLengthMm * 100), 100];
  if (exif.fNumber) exifIfd[piexif.ExifIFD.FNumber] = [Math.round(exif.fNumber * 10), 10];
  if (exif.width !== undefined) exifIfd[piexif.ExifIFD.PixelXDimension] = exif.width;
  if (exif.height !== undefined) exifIfd[piexif.ExifIFD.PixelYDimension] = exif.height;
  if (exif.gps) {
    gpsIfd[piexif.GPSIFD.GPSVersionID] = [2, 3, 0, 0];
    gpsIfd[piexif.GPSIFD.GPSLatitudeRef] = exif.gps.lat >= 0 ? "N" : "S";
    gpsIfd[piexif.GPSIFD.GPSLatitude] = toDms(exif.gps.lat);
    gpsIfd[piexif.GPSIFD.GPSLongitudeRef] = exif.gps.lon >= 0 ? "E" : "W";
    gpsIfd[piexif.GPSIFD.GPSLongitude] = toDms(exif.gps.lon);
    if (exif.gps.alt !== undefined) {
      gpsIfd[piexif.GPSIFD.GPSAltitudeRef] = 0;
      gpsIfd[piexif.GPSIFD.GPSAltitude] = [Math.round(exif.gps.alt * 100), 100];
    }
  }
  const exifBytes = piexif.dump({ "0th": zeroth, Exif: exifIfd, GPS: gpsIfd });
  return Buffer.from(piexif.insert(exifBytes, base), "binary");
}
