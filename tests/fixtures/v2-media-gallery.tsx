import { createRoot } from "react-dom/client";
import { useState } from "react";
import {
  NativeMediaSummary,
  NativeMediaThumbnail,
} from "../../src/components/field/native-media-summary";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { finalizedDisplayCache } from "../../src/lib/media/finalized-display-cache";
import { originalDigest } from "../../src/lib/media/native-v2/operation";
import {
  installCustodyAuthFixture,
  namespace,
  signOutCustodyFixture,
  switchBinding,
} from "./v2-observation-namespace";
import { NativeObservationMedia } from "../../src/components/field/native-observation-media";
import { UnifiedOriginalCustody } from "../../src/components/field/unified-original-custody";
import { syncedDerivativeCache } from "../../src/lib/media/synced-derivative-cache";
installationRuntime.activate(namespace);
const options = new URLSearchParams(window.location.search);
if (options.has("custody-resume")) installCustodyAuthFixture();
const generateThumbnail = options.has("generate");
const showThumbnail = !options.has("off");
const otherObservation = "00000000-0000-4000-8000-000000000007";
const ownerObservation = "00000000-0000-4000-8000-000000000005";
const picture = "00000000-0000-4000-8000-000000000006";

function OwnerFixture() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button onClick={() => setOpen((value) => !value)}>
        {open ? "Leave edit" : "Return to edit"}
      </button>
      <button onClick={() => installationRuntime.invalidate(namespace)}>Expire owner access</button>
      <button onClick={() => void syncedDerivativeCache.invalidate(namespace, picture, true)}>
        Fence first photo
      </button>
      <button
        onClick={async (event) => {
          const button = event.currentTarget;
          await syncedDerivativeCache.forget(namespace, picture);
          button.textContent = "First thumbnail removed";
        }}
      >
        Lose first thumbnail
      </button>
      {open && (
        <NativeObservationMedia
          observationId={ownerObservation}
          ownerMedia={{ account: ownerObservation, survey: otherObservation }}
          timeZone="Asia/Tokyo"
          uploadEnabled={false}
          deliveryEnabled
          showThumbnails
          photoDeleteEnabled={options.has("delete")}
        />
      )}
    </>
  );
}

async function finalizeOtherThumbnail(button: HTMLButtonElement) {
  const token = installationRuntime.capture(namespace)!;
  // Match the existing gallery test's browser-generated, decodable original.
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 24;
  canvas.getContext("2d")!.fillRect(0, 0, 32, 24);
  const png = await new Promise<Blob>((resolve) =>
    canvas.toBlob((blob) => resolve(blob!), "image/png"),
  );
  const file = new File([png], "fixture.png", { type: png.type });
  const sha256 = await originalDigest(file);
  const operationId = crypto.randomUUID();
  const mediaId = crypto.randomUUID();
  await finalizedDisplayCache.generateFinalized(
    token,
    otherObservation,
    file,
    {
      id: crypto.randomUUID(),
      reservation_id: crypto.randomUUID(),
      operation_id: operationId,
      media_asset_id: mediaId,
      verified_size_bytes: file.size,
      verified_mime_type: file.type,
      verified_sha256: sha256,
      finalized_at: new Date().toISOString(),
    },
    { observationId: otherObservation, operationId, sha256, mime: file.type, size: file.size },
  );
  button.textContent = finalizedDisplayCache.has(token, otherObservation, mediaId, "thumbnail")
    ? "Other thumbnail ready"
    : "Other thumbnail unavailable";
}

createRoot(document.getElementById("root")!).render(
  options.has("custody") ? (
    <>
      {options.has("custody-resume") && (
        <>
          <button onClick={switchBinding}>Synthetic custody binding switch</button>
          <button onClick={signOutCustodyFixture}>Synthetic custody sign out</button>
        </>
      )}
      <UnifiedOriginalCustody
        account={ownerObservation}
        server
        device={false}
        rescue={false}
        canGenerate={false}
        surveys={[
          { id: otherObservation, started_at: "2026-12-01T00:00:00Z", time_zone: "Asia/Tokyo" },
        ]}
      />
    </>
  ) : options.has("owner") ? (
    <OwnerFixture />
  ) : (
    <>
      <NativeMediaSummary
        observationId="00000000-0000-4000-8000-000000000005"
        deliveryEnabled
        showThumbnail={showThumbnail}
        generateThumbnail={generateThumbnail}
      />
      {!generateThumbnail && (
        <NativeMediaThumbnail
          observationId="00000000-0000-4000-8000-000000000005"
          mediaAssetId="00000000-0000-4000-8000-000000000006"
        />
      )}
      <button onClick={() => installationRuntime.invalidate(namespace)}>
        Synthetic auth expiry
      </button>
      <button onClick={(event) => void finalizeOtherThumbnail(event.currentTarget)}>
        Generate other thumbnail
      </button>
      <div style={{ height: 3000 }} />
      <NativeMediaSummary
        observationId={otherObservation}
        deliveryEnabled
        showThumbnail={showThumbnail}
        generateThumbnail={generateThumbnail}
      />
    </>
  ),
);
