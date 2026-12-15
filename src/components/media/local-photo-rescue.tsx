"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { LogoutGuard } from "@/components/auth/logout-guard";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { PhotoRescue } from "@/lib/original-vault/photo-rescue";
import type { ActiveNamespace } from "@/lib/queue/db";
import { resolveActiveNamespace } from "@/lib/installation/namespace";
import { LocalPhotoCustody } from "./local-photo-custody";

/** Private LF-E0 surface. No Observation/Media/Queue or sign-out controls. */
export function LocalPhotoRescue({
  namespace,
  suspended = false,
  readOnly = false,
  onActivity,
}: {
  namespace: ActiveNamespace;
  suspended?: boolean;
  readOnly?: boolean;
  onActivity?: (active: boolean) => void;
}) {
  const [rescue] = useState(() => new PhotoRescue(namespace));
  const view = useSyncExternalStore(rescue.subscribe, rescue.getSnapshot, rescue.getServerSnapshot);
  useEffect(() => {
    rescue.start();
    return () => rescue.dispose();
  }, [rescue]);
  useEffect(() => {
    onActivity?.(view.busy || view.pending !== null);
  }, [onActivity, view.busy, view.pending]);
  if (suspended) return <p role="status">本人の保管状況を安全に確認できるまで操作できません。</p>;
  if (!view.available) return <p role="status">{view.message}</p>;
  return (
    <section aria-label="写真のローカル保全" className="space-y-4">
      <p>写真だけをこのブラウザ内に保管します。観察登録・サーバー送信は行いません。</p>
      <p>
        アプリ内保存は永久保証ではありません。OSの容量整理、ブラウザデータ消去、端末故障などで失われることがあります。
      </p>
      <label className="block">
        写真を撮影
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
          capture="environment"
          disabled={readOnly || view.busy || view.pending !== null}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void rescue.receive(file);
          }}
        />
      </label>
      {readOnly ? (
        <p>
          保全状況が未確認・保全中・隔離済みの間は、新規保存・整理・個別書出しを停止しています。原本の閲覧と保全セットの確認は続けられます。
        </p>
      ) : null}
      <p className="text-sm">
        カメラ入力で受け取った写真が対象です。OSによって選択画面が異なります。受領時刻は撮影時刻の証明ではありません。
      </p>
      {view.pending ? (
        <div role="status">
          <p>
            {view.pending === "saving"
              ? "File受領済み・原本保存中（まだ保存完了ではありません）"
              : "原本未保存：この画面を閉じると受け取ったFileを失う場合があります。"}
          </p>
          <button type="button" disabled={view.busy} onClick={() => void rescue.retry()}>
            同じ写真の保存を再試行
          </button>
        </div>
      ) : null}
      <button type="button" disabled={view.busy} onClick={() => void rescue.refresh()}>
        保存状況を読み直す
      </button>
      {view.message ? <p role="status">{view.message}</p> : null}
      <p>未関連付け写真：{view.photos.length} 件</p>
      <ul className="space-y-4">
        {view.photos.map((photo) => (
          <li key={photo.original.local_id} className="space-y-2 rounded border p-3">
            <p>{photo.original.original_filename || "名前のない写真"}</p>
            <p>アプリ内保存済み · {photo.original.size_bytes} バイト</p>
            <p>
              {photo.state.intent === "photo_only" ? "写真のみ保管" : "未整理・未関連付け"} ·
              原本バイト照合
              {photo.original.verification_state === "verified"
                ? "済み"
                : photo.original.verification_state === "failed"
                  ? "失敗"
                  : "未実施"}
            </p>
            <button
              type="button"
              disabled={view.busy}
              onClick={() => void rescue.open(photo.original.local_id)}
            >
              写真を拡大
            </button>
            <button
              type="button"
              disabled={readOnly || view.busy || photo.state.intent === "photo_only"}
              onClick={() => void rescue.keepPhotoOnly(photo)}
            >
              写真だけ残す
            </button>
            <p className="text-sm">
              外部書出しにはGPS・EXIFが含まれる場合があります。保存先の公開範囲を確認してください。
            </p>
            <button
              type="button"
              disabled={readOnly || view.busy}
              onClick={() => {
                if (!readOnly) void rescue.exportPhoto(photo.original.local_id);
              }}
            >
              この原本を書き出す
            </button>
            {photo.state.export_attempts.map((attempt) => (
              <div key={attempt.operation_id}>
                <p>
                  {attempt.user_confirmed_at !== null
                    ? "保存先は本人確認済み（OSによる保存証明ではありません）"
                    : attempt.handoff === "requested"
                      ? "書出し要求済み・保存先は未確認"
                      : attempt.handoff === "failed"
                        ? "書出し失敗・保存先は未確認"
                        : "書出し結果不明・保存先は未確認"}
                </p>
                {attempt.handoff === "requested" && attempt.user_confirmed_at === null ? (
                  <button
                    type="button"
                    disabled={readOnly || view.busy}
                    onClick={() =>
                      void rescue.confirmDestination(photo.original.local_id, attempt.operation_id)
                    }
                  >
                    保存先でこの写真を開き、内容を確認しました
                  </button>
                ) : null}
              </div>
            ))}
          </li>
        ))}
      </ul>
      {view.preview ? (
        <div role="dialog" aria-label="保存した写真の拡大" className="rounded border p-3">
          {/* The URL refers to the unchanged local Blob; unsupported codecs may not render. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={view.preview.url}
            alt="選択したアプリ内原本"
            className="max-h-[70vh] max-w-full object-contain"
          />
          <p>表示非対応の形式でも、保存した原本は変換せず書き出せます。</p>
          <button type="button" onClick={rescue.closePreview}>
            拡大を閉じる
          </button>
        </div>
      ) : null}
      <p>
        書出し後もアプリ内原本を保持します。写真の書出し・本人確認だけでは、未解決の保管状態を解消したりログアウト可能にはしません。
      </p>
    </section>
  );
}

export function LocalPhotoRescueScreen() {
  const custodyView = useRef<HTMLDivElement>(null);
  const [logoutActive, setLogoutActive] = useState(false);
  const [photoActive, setPhotoActive] = useState(false);
  const [custodyActive, setCustodyActive] = useState(false);
  const [custodyStatus, setCustodyStatus] = useState<{
    binding: string;
    frozen: boolean;
    generation: number | null;
  } | null>(null);
  const { namespace, loading, error } = useActiveNamespace();
  const generation = useSyncExternalStore(
    (notify) => installationRuntime.subscribe(notify),
    () => (namespace ? (installationRuntime.capture(namespace)?.generation ?? null) : null),
    () => null,
  );
  const [context, setContext] = useState<{ namespace: ActiveNamespace; key: string } | null>(null);
  const key = namespace && generation !== null ? `${bindingKey(namespace)}:${generation}` : null;
  // Preserve a pending File during same-binding revalidation, with the view hidden.
  // A different verified generation remounts and drops all old handles.
  if (namespace && generation !== null && key !== context?.key)
    setContext({ namespace, key: key! });
  if (!context) return <p>本人の保管状況を安全に確認できるまで操作できません。</p>;
  return (
    <>
      <LocalPhotoRescue
        key={context.key}
        namespace={context.namespace}
        suspended={
          logoutActive || custodyActive || !namespace || loading || error || generation === null
        }
        readOnly={
          custodyStatus?.binding !== bindingKey(context.namespace) ||
          custodyStatus.generation !== generation ||
          custodyStatus.frozen
        }
        onActivity={setPhotoActive}
      />
      <div ref={custodyView} tabIndex={-1}>
        <LocalPhotoCustody
          key={bindingKey(context.namespace)}
          namespace={context.namespace}
          verifyBinding={resolveActiveNamespace}
          blocked={photoActive}
          suspended={logoutActive || !namespace || loading || error || generation === null}
          onActivity={setCustodyActive}
          onFrozen={(frozen, generation) =>
            setCustodyStatus({ binding: bindingKey(context.namespace), frozen, generation })
          }
        />
      </div>
      <LogoutGuard
        localPhotoCustody={{
          blocked: photoActive || custodyActive,
          onActivity: setLogoutActive,
          onResolve: () => {
            custodyView.current?.scrollIntoView({ block: "start" });
            custodyView.current?.focus();
          },
        }}
      />
    </>
  );
}
