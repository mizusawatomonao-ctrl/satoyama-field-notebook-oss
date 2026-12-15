"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ActiveNamespace } from "@/lib/queue/db";
import { installationRuntime, type ContextToken } from "@/lib/installation/runtime";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { NativeMediaThumbnail } from "./native-media-summary";

type Mode = "thumbnail" | "original";
type Props = {
  namespace: ActiveNamespace;
  observationId: string;
  mediaId: string;
  generateThumbnail: boolean;
  onVerified(token: ContextToken | null): Promise<boolean>;
};
const button = "min-h-11 rounded-md border border-current/30 px-4 py-3";

/** Each target, retry and source has a fresh image/proof lifetime. */
export function PhotoDeletePreview(props: Props) {
  const [attempt, setAttempt] = useState({ mode: "thumbnail" as Mode, revision: 0 });
  return (
    <ConfirmationImage
      key={`${attempt.mode}:${attempt.revision}`}
      {...props}
      mode={attempt.mode}
      restart={(mode) => {
        props.onVerified(null);
        setAttempt((previous) => ({ mode, revision: previous.revision + 1 }));
      }}
    />
  );
}

function ConfirmationImage({
  namespace,
  observationId,
  mediaId,
  generateThumbnail,
  onVerified,
  mode,
  restart,
}: Props & { mode: Mode; restart(mode: Mode): void }) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [url, setUrl] = useState<string>();
  const lifetime = useRef<{
    token: ContextToken;
    controller: AbortController;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const fail = useCallback(() => {
    const live = lifetime.current;
    if (!live || live.controller.signal.aborted) return;
    live.controller.abort();
    clearTimeout(live.timer);
    onVerified(null);
    setState("failed");
    setUrl(undefined);
  }, [onVerified]);
  const ready = useCallback(() => {
    const live = lifetime.current;
    if (!live || live.controller.signal.aborted || !installationRuntime.isCurrent(live.token))
      return;
    clearTimeout(live.timer);
    void onVerified(live.token)
      .then((accepted) => {
        if (lifetime.current !== live || live.controller.signal.aborted) return;
        if (accepted) setState("ready");
        else fail();
      })
      .catch(fail);
  }, [onVerified, fail]);
  useEffect(() => {
    onVerified(null);
    const token = installationRuntime.capture(namespace);
    if (!token) {
      const timer = setTimeout(() => setState("failed"), 0);
      return () => clearTimeout(timer);
    }
    const controller = new AbortController();
    const live = {
      token,
      controller,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    lifetime.current = live;
    let objectUrl: string | undefined;
    const unsubscribe = installationRuntime.subscribe(() => {
      if (!installationRuntime.isCurrent(token)) fail();
    });
    // Native thumbnail generation/decoding must not leave confirmation spinning.
    live.timer = setTimeout(fail, mode === "thumbnail" ? 45_000 : 245_000);
    if (mode === "original")
      void withNativeMediaContext(namespace, controller.signal, async (context) => {
        const headers = await context.headers();
        const response = await fetch(`/api/media/${mediaId}/delivery?class=original`, {
          headers,
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(245_000)]),
        });
        context.assertCurrent();
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error("original_unavailable");
        }
        const blob = await response.blob();
        context.assertCurrent();
        if (!blob.size || blob.size > 47185920 || !blob.type.startsWith("image/"))
          throw new Error("invalid_image");
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      }).catch(fail);
    return () => {
      unsubscribe();
      controller.abort();
      clearTimeout(live.timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      lifetime.current = null;
      onVerified(null);
    };
  }, [namespace, observationId, mediaId, mode, onVerified, fail]);
  return (
    <div className="space-y-2">
      {state !== "failed" && mode === "thumbnail" ? (
        <NativeMediaThumbnail
          observationId={observationId}
          mediaAssetId={mediaId}
          generateThumbnail={generateThumbnail}
          onReady={ready}
          onUnavailable={fail}
        />
      ) : state !== "failed" && url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt="削除対象の写真原本"
          className="max-h-80 max-w-full object-contain"
          onLoad={ready}
          onError={fail}
        />
      ) : null}
      <p role="status">
        {state === "failed"
          ? mode === "original"
            ? "原本を表示できません。本人認証・閲覧資格を確認して再試行するか、キャンセルしてください。画像を確認するまで削除は確定できません。"
            : "確認用の縮小画像を取得できません。再試行するか、原本を表示して確認してください。"
          : state === "loading"
            ? "対象写真を読み込んでいます。表示を確認してから確定してください。"
            : "表示した対象写真を確認してから確定してください。"}
      </p>
      {state === "failed" ? (
        <>
          <button className={button} onClick={() => restart(mode)}>
            画像の取得を再試行
          </button>
          {mode === "thumbnail" ? (
            <button className={button} onClick={() => restart("original")}>
              原本を表示して確認
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
