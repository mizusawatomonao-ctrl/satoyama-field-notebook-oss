import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ObservationForm } from "../../src/components/field/observation-form";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { getQueueDb } from "../../src/lib/queue/db";
import { recoverLocalDrafts } from "../../src/lib/local-drafts/commit";
import { commitV2Capture } from "../../src/lib/local-drafts/v2-capture";
import { namespace, switchBinding, refreshBinding } from "./v2-observation-namespace";
installationRuntime.activate(namespace);
Object.assign(window, {
  vlf: {
    commitFromOtherWriter: async () => {
      const row = (await recoverLocalDrafts(namespace)).drafts[0];
      return commitV2Capture(namespace, installationRuntime.capture(namespace)!, {
        draft_id: row.draft.draft_id,
        expected_revision: row.draft.revision,
        operation_id: crypto.randomUUID(),
        link_operation_ids: row.links
          .filter((l) => l.detached_at === null)
          .sort((a, b) => a.display_order - b.display_order)
          .map((l) => l.link_operation_id),
        content: {
          survey_id: row.draft.survey_id,
          session_id: row.draft.session_id,
          form_values: { ...row.draft.form_values, notes: "committed by another writer" },
        },
      });
    },
    snapshot: () => recoverLocalDrafts(namespace),
    inspect: async () => {
      const db = getQueueDb(namespace);
      return {
        originals: await db.local_originals.toArray(),
        queue: await db.queue_items.toArray(),
        blobs: await db.original_blobs.count(),
        legacy: await db.media_blobs.count(),
      };
    },
    evidence: async () => {
      const db = getQueueDb(namespace);
      return {
        originals: await db.local_originals.toArray(),
        links: await db.draft_original_links.toArray(),
        binaries: await Promise.all(
          (await db.original_blobs.toArray()).map(async (b) => ({
            id: b.id,
            bytes: Array.from(new Uint8Array(await b.blob.arrayBuffer())),
          })),
        ),
      };
    },
  },
});
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ObservationForm
      surveyId="00000000-0000-4000-8000-000000000005"
      authzVersion={2}
      timeZone="Asia/Tokyo"
      defaultLocationId={null}
      options={[]}
      nativeMediaGuide
      vaultFirstCapture
    />
    <button onClick={() => installationRuntime.invalidate(namespace)}>Synthetic auth expiry</button>
    <button onClick={switchBinding}>Synthetic binding change</button>
    <button onClick={() => void refreshBinding()}>Synthetic refresh</button>
    <a href="/leave-test">別画面へ移動（テスト）</a>
  </StrictMode>,
);
