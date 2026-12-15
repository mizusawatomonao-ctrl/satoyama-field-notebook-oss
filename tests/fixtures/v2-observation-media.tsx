import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { ObservationForm } from "../../src/components/field/observation-form";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { namespace, switchBinding, refreshBinding } from "./v2-observation-namespace";
import { getQueueDb } from "../../src/lib/queue/db";
import { NativeMediaSummary } from "../../src/components/field/native-media-summary";
import { NativeObservationMedia } from "../../src/components/field/native-observation-media";
import { SyncBadge } from "../../src/components/queue/sync-badge";
installationRuntime.activate(namespace);
function Fixture() {
  const [observationId, setObservationId] = useState<string | null>(null);
  const [photos, setPhotos] = useState(true);
  return (
    <>
      {observationId ? (
        <>
          <label>
            写真表示
            <input
              type="checkbox"
              checked={photos}
              onChange={(event) => setPhotos(event.target.checked)}
            />
          </label>
          <NativeMediaSummary
            observationId={observationId}
            deliveryEnabled
            showThumbnail={photos}
          />
          <NativeObservationMedia
            observationId={observationId}
            timeZone="Asia/Tokyo"
            uploadEnabled
            deliveryEnabled
            showThumbnails={photos}
          />
        </>
      ) : (
        <ObservationForm
          surveyId="00000000-0000-4000-8000-000000000005"
          authzVersion={2}
          timeZone="Asia/Tokyo"
          defaultLocationId={null}
          options={[]}
          allowMedia={false}
          nativeMediaGuide
        />
      )}
      <button
        onClick={async () => {
          const rows = await getQueueDb(namespace).queue_items.toArray();
          if (rows[0]?.server_id) setObservationId(rows[0].server_id);
        }}
      >
        Open saved gallery
      </button>
      <button onClick={() => installationRuntime.invalidate(namespace)}>
        Synthetic auth expiry
      </button>
      <button onClick={switchBinding}>Synthetic binding change</button>
      <button onClick={() => void refreshBinding()}>Synthetic same-binding refresh</button>
      <button
        onClick={async () => {
          document.getElementById("queue-proof")!.textContent = JSON.stringify(
            await getQueueDb(namespace).queue_items.toArray(),
          );
        }}
      >
        Inspect synthetic queue
      </button>
      <output id="queue-proof" className="break-all" />
      <SyncBadge />
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
