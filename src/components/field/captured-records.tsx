"use client";

import { useEffect, useState } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import { recoverLocalDrafts } from "@/lib/local-drafts/commit";
import { SplitSyncPanel } from "@/components/field/split-sync-panel";
import { secondaryButtonClass } from "@/components/ui";
import { BulkMediaPanel } from "./bulk-media-panel";
import { HomeVaultCustody } from "./home-vault-custody";

/** Local-owner recovery does not infer current official Session write authority. */
export function CapturedRecords({ custodyAccount }: { custodyAccount?: string }) {
  return (
    <>
      <HomeVaultCustody account={custodyAccount} />
      <CapturedObservationList />
    </>
  );
}

function CapturedObservationList() {
  const { namespace } = useActiveNamespace();
  const token = namespace && installationRuntime.capture(namespace);
  const key = namespace && token ? `${bindingKey(namespace)}:${token.generation}` : null;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    records: Awaited<ReturnType<typeof recoverLocalDrafts>>["drafts"];
  } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!namespace || !key || namespace.auth_kind !== "permanent") return;
    const token = installationRuntime.capture(namespace);
    if (!token) return;
    let live = true;
    void recoverLocalDrafts(namespace)
      .then((result) => {
        if (live && installationRuntime.isCurrent(token)) {
          setSnapshot({
            key,
            records: result.drafts.filter(
              (r) => r.draft.state === "local_saved" && r.draft.v2_capture?.commit,
            ),
          });
          setFailed(null);
        }
      })
      .catch(() => {
        if (live && installationRuntime.isCurrent(token)) {
          setSnapshot(null);
          setFailed(key);
        }
      });
    return () => {
      live = false;
    };
  }, [namespace, key, revision]);
  if (!namespace || namespace.auth_kind !== "permanent" || !key) return null;
  return (
    <section className="space-y-3" data-testid="captured-records">
      <h2 className="font-semibold">端末に保存した観察</h2>
      <p>
        本文・写真・動画の同期は別々に確認します。現在投稿できない記録も端末に保全し、原本を個別に書き出せます。
      </p>
      <BulkMediaPanel owner={namespace} />
      {failed === key ? (
        <p role="alert">端末の記録を読み取れません。保存状況を再確認してください。</p>
      ) : null}
      {snapshot?.key === key
        ? snapshot.records.map(({ draft, links }) => (
            <article className="rounded border p-3" key={draft.id}>
              <h3>{draft.form_values.current_vernacular_name || "名前未入力の観察"}</h3>
              <p>
                {draft.form_values.observed_at} {draft.form_values.notes}
              </p>
              <SplitSyncPanel owner={namespace} draftId={draft.draft_id} links={links} />
            </article>
          ))
        : null}
      <button
        type="button"
        className={secondaryButtonClass}
        onClick={() => setRevision((n) => n + 1)}
      >
        端末の観察一覧を読み直す
      </button>
    </section>
  );
}
