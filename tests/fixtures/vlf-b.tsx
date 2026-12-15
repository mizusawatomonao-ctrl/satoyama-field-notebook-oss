import Link from "next/link";
import { UnifiedOriginalCustody } from "../../src/components/field/unified-original-custody";
import { CapturedRecords } from "../../src/components/field/captured-records";
import { OwnerPreviews } from "../../src/components/field/owner-previews";
import { OwnerPreviewAttachment } from "../../src/components/field/owner-preview-attachment";
import { readCustodyInventory } from "../../src/lib/custody/inventory";
import { LocalObservationDiagnosticsPanel } from "../../src/components/field/local-observation-diagnostics";
import { ObservationSaveStore } from "../../src/lib/media/native-v2/observation-save-store";
import { bindingKey } from "../../src/lib/installation/runtime";
import { BodySyncRunner } from "../../src/components/field/body-sync-runner";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { ObservationForm } from "../../src/components/field/observation-form";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { getQueueDb } from "../../src/lib/queue/db";
import { recoverLocalDrafts } from "../../src/lib/local-drafts/commit";
import { commitV2Capture, createV2CaptureDraft } from "../../src/lib/local-drafts/v2-capture";
import { attachOriginal, getDraft } from "../../src/lib/local-drafts/store";
import { SplitSync } from "../../src/lib/local-drafts/split-sync";
import { receiveV2Original, saveV2Original } from "../../src/lib/original-vault/v2-intake";
import {
  discardTargetHash,
  ObservationDiscardController,
} from "../../src/lib/local-drafts/observation-discard";
import { namespace, switchBinding, refreshBinding } from "./v2-observation-namespace";

const surveyId = "00000000-0000-4000-8000-000000000005";

// Prepare the larger export inventory through the real Vault and draft writes.
// The test still captures a JPEG and MP4 through the form before opening Home.
async function seedExportPhotos(count: number, bytes: number[]) {
  const { drafts } = await recoverLocalDrafts(namespace);
  const content = drafts[0]?.draft.creation_input;
  if (!content) throw new Error("Capture an observation before preparing the export inventory");
  const token = installationRuntime.captureLocal(namespace);
  if (!token) throw new Error("Fixture requires an active local binding");
  const sync = new SplitSync(namespace);
  try {
    for (let i = 0; i < count; i++) {
      const photo = new File([Uint8Array.from(bytes)], "same.jpg", { type: "image/jpeg" });
      const original = await saveV2Original(receiveV2Original(namespace, photo, "capture_input"));
      const draft = await createV2CaptureDraft(
        namespace,
        token,
        crypto.randomUUID(),
        crypto.randomUUID(),
        content,
      );
      const link = await attachOriginal(namespace, {
        draft_id: draft.draft_id,
        link_operation_id: crypto.randomUUID(),
        local_original_id: original.local_id,
        display_order: 0,
        provenance: "user_selection",
        expected_revision: draft.revision,
      });
      const attached = await getDraft(namespace, draft.draft_id);
      if (!attached) throw new Error("Fixture observation was not linked");
      await commitV2Capture(namespace, token, {
        draft_id: draft.draft_id,
        expected_revision: attached.revision,
        operation_id: crypto.randomUUID(),
        link_operation_ids: [link.link.link_operation_id],
        content,
      });
      await sync.syncBody(draft.draft_id);
    }
  } finally {
    sync.dispose();
  }
}

installationRuntime.activate(namespace);
Object.assign(window, {
  vlf: {
    seedExportPhotos,
    custody: async () => {
      const inventory = await readCustodyInventory(getQueueDb(namespace), namespace);
      return {
        unresolved: inventory.unresolvedOriginalIds.length,
        retained: inventory.retentionOriginalIds.length,
      };
    },
    enableDiscard: async () => {
      const rows = (await recoverLocalDrafts(namespace)).drafts;
      Object.assign(window, {
        syntheticDiscardTargets: (
          await Promise.all(
            rows.map((r) =>
              discardTargetHash(
                namespace,
                r.draft.draft_id,
                r.draft.v2_capture!.observation_local_id,
              ),
            ),
          )
        ).join(","),
      });
    },
    discardPreview: (draftId: string) =>
      new ObservationDiscardController(namespace, sessionStorage).preview(draftId),
    discard: (preview: Parameters<ObservationDiscardController["discard"]>[0]) =>
      new ObservationDiscardController(namespace, sessionStorage).discard(preview, {
        closedOldScreensAndUpdated: true,
        reviewedTargetAndLoss: true,
        irreversibleDelete: true,
      }),
    terminal: () => getQueueDb(namespace).observation_discards.toArray(),
    diagnosticHold: () => {
      const store = new ObservationSaveStore(
        sessionStorage,
        bindingKey(namespace),
        surveyId,
        () => undefined,
      );
      const raw = JSON.stringify({
        localId: crypto.randomUUID(),
        observationId: null,
        entries: [{ id: crypto.randomUUID(), name: "private held photo.jpg", journal: null }],
      });
      store.journal().write(raw);
      store.hold(raw);
    },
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
        captured: await db.captured_sync.toArray(),
      };
    },
  },
});
function Fixture() {
  const [recording, setRecording] = useState(true);
  const [previewRevision, setPreviewRevision] = useState(0);
  const view = new URLSearchParams(location.search);
  if (view.has("custody")) {
    const surveys = [
      {
        id: surveyId,
        started_at: "2026-11-08T00:00:00Z",
        ended_at: "2026-11-09T00:00:00Z",
        time_zone: "Asia/Tokyo",
      },
    ];
    const additionalSurvey = view.get("additionalSurvey");
    if (additionalSurvey)
      surveys.push({
        id: additionalSurvey,
        started_at: "2026-11-10T00:00:00Z",
        ended_at: "2026-11-11T00:00:00Z",
        time_zone: "Asia/Tokyo",
      });
    return (
      <>
        <UnifiedOriginalCustody
          account={namespace.participant_id}
          surveys={surveys}
          device
          server
          rescue={false}
          canGenerate={false}
        />
        <button onClick={switchBinding}>Synthetic binding change</button>
      </>
    );
  }

  if (view.has("ownerObservation"))
    return (
      <>
        <OwnerPreviews
          observation={view.get("ownerObservation")!}
          first={view.get("screen") === "list"}
          revision={previewRevision}
        />
        {view.get("screen") === "edit" && (
          <OwnerPreviewAttachment
            namespace={namespace}
            observation={view.get("ownerObservation")!}
            onFinalized={() => setPreviewRevision((n) => n + 1)}
          />
        )}
      </>
    );
  return (
    <StrictMode>
      <BodySyncRunner />
      <button onClick={() => setRecording(!recording)}>Leave recording / Home</button>
      {recording ? (
        <ObservationForm
          surveyId={surveyId}
          authzVersion={2}
          timeZone="Asia/Tokyo"
          defaultLocationId={null}
          options={[]}
          nativeMediaGuide
          vaultFirstCapture
        />
      ) : (
        <>
          <p>Home fixture</p>
          <Link href="/?custody=1">原本の保全・容量管理</Link>
          <CapturedRecords custodyAccount={namespace.participant_id} />
          <LocalObservationDiagnosticsPanel />
        </>
      )}
      <button onClick={() => installationRuntime.invalidate(namespace)}>
        Synthetic auth expiry
      </button>
      <button onClick={switchBinding}>Synthetic binding change</button>
      <button onClick={() => void refreshBinding()}>Synthetic refresh</button>
    </StrictMode>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
