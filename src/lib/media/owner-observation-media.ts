import type { CreatorSafeMediaEntry } from "./creator-safe-media-contract";
import { getObservationMediaCreatorSafe } from "./creator-safe-media-query";
import type { NativeMediaContext } from "./native-v2/browser";
import {
  type ObservationListRequest,
  type ObservationMediaCheck,
  observationMediaPath,
  parseObservationMedia,
} from "./observation-list-contract";
import { syncedDerivativeCache } from "./synced-derivative-cache";
import { extensionFor } from "./validate";

export async function confirmObservationMedia(
  context: NativeMediaContext,
  account: string,
  survey: string,
  observation: string,
  images: boolean,
) {
  const namespace = context.token.namespace;
  const [headers, candidates] = await Promise.all([
    context.bearerHeaders(account),
    images ? syncedDerivativeCache.listCandidates(context, new Set([observation])) : undefined,
  ]);
  const input: ObservationListRequest = {
    detail: true,
    migratedMedia: true,
    survey,
    binding: [
      namespace.installation_id,
      namespace.auth_context_id,
      namespace.participant_id,
      namespace.binding_id,
      namespace.binding_epoch,
      "permanent",
    ],
    rows: [{ id: observation, media: null }],
    candidates: Object.fromEntries(
      [...(candidates ?? [])].map(([id, candidate]) => [id, candidate.value]),
    ),
    images,
  };
  const response = await fetch(observationMediaPath, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]),
  });
  context.assertCurrent();
  let row: ObservationMediaCheck | undefined;
  if (response.status === 501) {
    // Compatibility window before the SQL replacement. No local match proof
    // or generation decision is inferred from a legacy response.
    await context.headers();
    const entries = await getObservationMediaCreatorSafe(
      context.client,
      observation,
      context.signal,
    );
    if (entries) {
      const originals = entries.filter((entry) => entry.media_role === "original");
      row = {
        id: observation,
        entries: originals,
        derivatives: originals.map((entry) => ({
          id: entry.media_asset_id,
          decision: images ? "delivery" : "none",
          filename: null,
        })),
      };
    }
  } else if (response.ok) {
    row = parseObservationMedia(await response.json(), input)?.detail[0];
  }
  context.assertCurrent();
  return { row, candidates };
}

export function originalDownloadName(id: string, mime: string, filename: string | null) {
  const extension = extensionFor(mime);
  const permitted = mime === "image/jpeg" ? ["jpg", "jpeg", "jpe", "jfif"] : [extension];
  // Refuse paths, control characters, platform device names and misleading extensions.
  if (
    filename &&
    new TextEncoder().encode(filename).byteLength <= 240 &&
    !/[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(filename) &&
    filename.trim() === filename &&
    !filename.startsWith(".") &&
    !/^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(filename)
  ) {
    const dot = filename.lastIndexOf(".");
    if (dot === -1) return `${filename}.${extension}`;
    if (permitted.includes(filename.slice(dot + 1).toLowerCase())) return filename;
  }
  return `original-${id}.${extension}`;
}

export async function fetchOriginal(context: NativeMediaContext, id: string) {
  const response = await fetch(`/api/media/${id}/delivery?class=original`, {
    headers: await context.headers(),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(245_000)]),
  });
  context.assertCurrent();
  return response;
}

export async function receiveOriginal(context: NativeMediaContext, entry: CreatorSafeMediaEntry) {
  if (entry.original_availability) throw new Error("original_unavailable");
  const response = await fetchOriginal(context, entry.media_asset_id);
  const length = Number(response.headers.get("content-length"));
  if (response.status !== 200 || !Number.isSafeInteger(length) || length <= 0) {
    await response.body?.cancel();
    throw new Error("original_unavailable");
  }
  const blob = await response.blob();
  context.assertCurrent();
  if (blob.size !== length || !blob.type.startsWith(`${entry.media_type}/`))
    throw new Error("invalid_original");
  return blob;
}
