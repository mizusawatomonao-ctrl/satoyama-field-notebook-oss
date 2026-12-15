"use client";

import { useRef, useState } from "react";
import { MediaImportPanel, useMediaImport } from "./media-import";
import { enqueueObservationMedia, runSync } from "@/lib/queue/sync";
import { resolveMediaMaxBytes } from "@/lib/media/validate";
import { QueuePanel } from "@/components/queue/queue-panel";
import { FormError, secondaryButtonClass } from "@/components/ui";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";

const MAX_BYTES = resolveMediaMaxBytes(process.env.NEXT_PUBLIC_MEDIA_MAX_BYTES);

export function AppendObservationMedia({
  observationId,
  surveyId,
  timeZone,
  maxDisplayOrder,
  serverMediaIds,
}: {
  observationId: string;
  surveyId: string;
  timeZone: string;
  maxDisplayOrder: number;
  serverMediaIds: string[];
}) {
  const { namespace, loading: namespaceLoading } = useActiveNamespace();
  const imp = useMediaImport(timeZone, MAX_BYTES);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  return (
    <div className="flex flex-col gap-3">
      <details>
        <summary className="cursor-pointer py-3">写真・動画を追加</summary>
        <form
          data-testid="append-media-form"
          className="flex flex-col gap-3"
          onSubmit={async (event) => {
            event.preventDefault();
            if (lock.current || !imp.ready) return;
            lock.current = true;
            setBusy(true);
            setError(undefined);
            setNotice(undefined);
            try {
              if (!namespace) throw new Error("端末の利用者情報を確認できません。");
              const ids = await enqueueObservationMedia(
                namespace,
                { observationId, surveyId, maxDisplayOrder },
                imp.buildEnqueueFiles(),
                MAX_BYTES,
              );
              imp.reset();
              setNotice(`端末に保存しました。添付 ${ids.length} 件`);
              void runSync(namespace);
            } catch (err) {
              setError(err instanceof Error ? err.message : "端末への保存に失敗しました。");
            } finally {
              lock.current = false;
              setBusy(false);
            }
          }}
        >
          <p className="text-sm">
            写真・動画を追加しても、観察の日時・場所や既存の原本は変更されません。
          </p>
          <fieldset disabled={busy}>
            <MediaImportPanel imp={imp} timeZone={timeZone} referencePoints={[]} mode="append" />
          </fieldset>
          <p className="text-xs opacity-70">この画面では補助証拠は追加できません。</p>
          <FormError message={error} />
          {notice ? (
            <p role="status" data-testid="append-notice">
              {notice}
            </p>
          ) : null}
          <button
            type="submit"
            className={secondaryButtonClass}
            disabled={
              busy ||
              namespaceLoading ||
              !namespace ||
              !imp.ready ||
              !imp.originals.some((o) => !o.rejected)
            }
          >
            {busy ? "保存中…" : "追加する"}
          </button>
        </form>
      </details>
      <QueuePanel
        surveyId={surveyId}
        observationId={observationId}
        serverMediaIds={serverMediaIds}
      />
    </div>
  );
}
