"use client";

import { useEffect, useRef, useState } from "react";
import { withNativeMediaContext } from "@/lib/media/native-v2/browser";
import { dispatchOwnerPreview, generateOwnerPreview } from "@/lib/media/owner-preview/browser";
import { getLocalOriginal } from "@/lib/original-vault/vault";
import { receiveV2Original, saveV2Original } from "@/lib/original-vault/v2-intake";
import { listPreviewAttachments, savePreviewAttachment } from "@/lib/local-drafts/store";
import { originalProof } from "@/lib/local-drafts/split-sync-store";
import type { ActiveNamespace } from "@/lib/queue/db";
import { ALLOWED_MIME_TYPES } from "@/lib/media/validate";
import { OriginalFilePicker } from "./original-file-picker";

type Row = Awaited<ReturnType<typeof listPreviewAttachments>>[number];
export function OwnerPreviewAttachment({
  namespace,
  observation,
  onFinalized,
}: {
  namespace: ActiveNamespace;
  observation: string;
  onFinalized: () => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [revision, refresh] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    let live = true;
    void listPreviewAttachments(namespace, observation)
      .then((rows) => {
        if (live) setRows(rows);
      })
      .catch(() => {
        if (live) setMessage("端末の保存状況を確認できません。");
      });
    return () => {
      live = false;
    };
  }, [namespace, observation, revision]);
  const send = async ({ original, attachment }: Row) => {
    if (controller.current) return;
    const job = new AbortController();
    controller.current = job;
    setBusy(true);
    setMessage("プレビュー送信中");
    try {
      await withNativeMediaContext(namespace, job.signal, async (context) => {
        const saved = await getLocalOriginal(namespace, original.local_id);
        if (
          !saved ||
          saved.original.verification_state !== "verified" ||
          JSON.stringify(originalProof(saved.original)) !== JSON.stringify(originalProof(original))
        )
          throw new Error();
        let intent = attachment.intent;
        let receipt = intent ? await dispatchOwnerPreview(context, intent).catch(() => null) : null;
        if (!receipt) {
          const image = await generateOwnerPreview(
            saved.blob,
            originalProof(saved.original),
            observation,
            attachment.mediaId,
            attachment.operationId,
          );
          if (intent && JSON.stringify(intent) !== JSON.stringify(image.intent)) throw new Error();
          intent = image.intent;
          await savePreviewAttachment(namespace, original.local_id, { ...attachment, intent });
          receipt = await dispatchOwnerPreview(context, intent, image.blob);
        }
        context.assertCurrent();
        await savePreviewAttachment(namespace, original.local_id, {
          ...attachment,
          intent,
          receipt,
        });
      });
      setMessage("プレビュー同期済み。原本は端末に保持しています。");
      onFinalized();
    } catch {
      setMessage("送信未確認。端末の原本を保持し、同じ操作で再照合します。");
    } finally {
      controller.current = null;
      setBusy(false);
      refresh((n) => n + 1);
    }
  };
  return (
    <fieldset disabled={busy} className="space-y-2">
      <OriginalFilePicker
        vaultFirst
        label="端末に原本を保管して追加"
        accept={ALLOWED_MIME_TYPES.join(",")}
        onError={setMessage}
        onFiles={async ([file]) => {
          if (!file) return;
          const original = await saveV2Original(receiveV2Original(namespace, file, "file_picker"));
          await savePreviewAttachment(namespace, original.local_id, {
            observationId: observation,
            mediaId: crypto.randomUUID(),
            operationId: crypto.randomUUID(),
          });
          refresh((n) => n + 1);
        }}
      />
      {rows
        .filter((row) => !row.attachment.receipt)
        .map((row) => (
          <div key={row.original.id}>
            <p>
              {row.original.original_filename} ／ 端末に原本あり ／{" "}
              {row.attachment.intent ? "結果不明・再照合が必要" : "プレビュー未送信"}
            </p>
            <p>
              本人だけが閲覧できます。写真は縮小画像、動画は代表静止画を1枚送信します。EXIF・GPSを除去し、目安300KB、上限768KiBです。
            </p>
            <button type="button" onClick={() => void send(row)}>
              {row.attachment.intent ? "同じプレビュー操作を再照合" : "このプレビューを送信"}
            </button>
          </div>
        ))}
      {message && <p role="status">{message}</p>}
    </fieldset>
  );
}
