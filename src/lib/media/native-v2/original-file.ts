import { validateMedia } from "../validate";
import { NATIVE_MAX_BYTES } from "./contract";

export const ORIGINAL_READ_MESSAGE =
  "写真・動画を読み取れません。このファイルの正式保存は開始していません。標準カメラで撮影して原本を保管し、「端末から選ぶ」で添付してください。";
export const ORIGINAL_MISMATCH_MESSAGE =
  "最初に選んだ原本との同一性を確認できません。同じ原本を選んでください。別の原本は、保存した観察を開いて別の追加操作で添付してください。";

export async function readOriginalBytes(file: Blob): Promise<ArrayBuffer> {
  const valid = validateMedia(file.type, file.size, NATIVE_MAX_BYTES);
  if (!valid.ok) throw new Error(valid.message);
  try {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size) throw new Error("original_size_changed");
    return bytes;
  } catch {
    throw new Error(ORIGINAL_READ_MESSAGE);
  }
}

/** Byte-for-byte page memory only; no transformation, persistence or upload. */
export async function copyOriginalForPage(file: File): Promise<File> {
  return new File([await readOriginalBytes(file)], file.name, {
    type: file.type,
    lastModified: file.lastModified,
  });
}
