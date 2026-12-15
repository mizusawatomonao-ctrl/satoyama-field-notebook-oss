/** Synthetic browser-only harness. Never imported by the application. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LocalPhotoRescueScreen } from "../../src/components/media/local-photo-rescue";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { namespace } from "./lf-e0-namespace";
import { getQueueDb } from "../../src/lib/queue/db";
import { readCustodyExportFile, recoverCustodyOperations } from "../../src/lib/custody/protocol";

installationRuntime.activate(namespace);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LocalPhotoRescueScreen />
    <output id="signout-proof" aria-label="Synthetic signout seal" />
    <button
      onClick={async () => {
        const rows = await recoverCustodyOperations(
          namespace,
          installationRuntime.capture(namespace),
          async () => namespace,
        );
        const row = rows.find((item) => item.phase === "prepared" && item.kind === "export")!;
        const file = row.files.find((item) => item.kind === "original")!;
        await readCustodyExportFile(
          namespace,
          installationRuntime.capture(namespace),
          async () => namespace,
          row.operation_id,
          file.file_id,
        );
      }}
    >
      Synthetic interrupted handoff
    </button>
    <button
      onClick={async () => {
        const db = getQueueDb(namespace);
        const photo = (await db.local_originals.toArray())[0];
        await db.local_photo_state.put({
          ...namespace,
          id: photo.id,
          local_original_id: photo.local_id,
          intent: "photo_only",
          revision: 99,
          updated_at: 2,
        });
      }}
    >
      Synthetic frozen inventory change
    </button>
    <button
      onClick={async () => {
        const ticket = installationRuntime.beginRevalidation();
        await installationRuntime.revalidate(
          ticket,
          namespace.installation_id,
          async () => namespace,
        );
      }}
    >
      Synthetic same-binding refresh
    </button>
    <button onClick={() => installationRuntime.invalidate(namespace)}>Synthetic auth expiry</button>
    <button onClick={() => installationRuntime.activate({ ...namespace, binding_epoch: 2 })}>
      Synthetic binding change
    </button>
  </StrictMode>,
);
