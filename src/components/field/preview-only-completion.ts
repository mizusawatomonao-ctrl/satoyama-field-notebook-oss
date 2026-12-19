export function previewOnlyCompletion(mediaId?: string) {
  return mediaId
    ? "この操作では、対象の表示用画像だけを整理しました。観察本文・ほかの添付・来歴・受領記録は整理対象に含めていません。"
    : "対象の写真プレビュー・動画ポスターを整理し、観察を通常の一覧から外しました。本文・来歴・受領記録は残っています。";
}
