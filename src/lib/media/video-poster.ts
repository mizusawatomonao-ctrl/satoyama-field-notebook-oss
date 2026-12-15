"use client";

import { renderLocalThumbnail } from "./image-derivatives";

export async function generateVideoPoster(blob: Blob): Promise<Blob> {
  const video = document.createElement("video");
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 8000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        video.onloadedmetadata = null;
        video.onloadeddata = null;
        video.onseeked = null;
        video.onerror = null;
        if (ok) resolve();
        else reject(new Error("video_poster_unavailable"));
      }
      const frameReady = () => {
        if (!video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) finish(true);
      };
      video.onloadedmetadata = () => {
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
        // Some mobile browsers preload only metadata. Request a frame near the start.
        if (Number.isFinite(video.duration) && video.duration > 0)
          video.currentTime = Math.min(0.05, video.duration / 2);
      };
      video.onloadeddata = frameReady;
      video.onseeked = frameReady;
      video.onerror = () => finish(false);
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      video.src = url;
    });
    return await renderLocalThumbnail(video, {
      width: video.videoWidth,
      height: video.videoHeight,
    });
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
