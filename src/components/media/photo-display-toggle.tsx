"use client";

import {
  PHOTO_DISPLAY_COOKIE,
  photoDisplayCookie,
  type PhotoDisplayMode,
} from "@/lib/media/photo-display-preference";
import { inputClass } from "@/components/ui";

export function PhotoDisplayToggle({ mode }: { mode: PhotoDisplayMode }) {
  return (
    <label className="flex items-center gap-3 text-sm">
      <span className="shrink-0 font-medium">写真表示</span>
      <select
        aria-label="写真表示モード"
        className={`${inputClass} py-2`}
        value={mode}
        onChange={(event) => {
          document.cookie = photoDisplayCookie(event.target.value as PhotoDisplayMode);
          const url = new URL(window.location.href);
          url.searchParams.delete("photo");
          url.searchParams.delete("photos");
          window.location.replace(`${url.pathname}${url.search}`);
        }}
        data-testid="photo-display-mode"
        data-photo-display-cookie={PHOTO_DISPLAY_COOKIE}
      >
        <option value="off">写真を表示しない</option>
        <option value="representative">代表写真のみ</option>
        <option value="all">すべての写真</option>
      </select>
    </label>
  );
}
