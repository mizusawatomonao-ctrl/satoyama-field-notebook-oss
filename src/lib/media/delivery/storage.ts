import "server-only";
import { DeliveryError, type Preparation, type Selection } from "./protocol";
import { cacheThumbnailWhileReading, getCachedThumbnail } from "./thumbnail-storage-cache";

/** Exact registry-derived object only. No signed URL, transform, redirect or full-body Blob. */
export function createStoragePreparer(
  projectUrl: string,
  storageKey: string,
  transport: typeof fetch = fetch,
  reusePrivateThumbnails = false,
) {
  const base = new URL(projectUrl);
  if (
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password ||
    !storageKey ||
    (base.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(base.hostname))
  )
    throw new Error("media_delivery_unavailable");
  return async (object: Preparation, selection: Selection, signal: AbortSignal) => {
    const segments = [object.storage_bucket, ...object.storage_path.split("/")];
    if (
      segments.some(
        (part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part),
      ) ||
      object.storage_bucket.includes("/")
    )
      throw new DeliveryError(502);
    const url = `${base.origin}/storage/v1/object/authenticated/${segments.map(encodeURIComponent).join("/")}`;
    const canReuse =
      reusePrivateThumbnails &&
      !selection.ifNoneMatch &&
      selection.range === null &&
      ["thumbnail", "poster"].includes(selection.objectClass) &&
      object.storage_bucket === "v2-media";
    if (canReuse) {
      const cached = getCachedThumbnail(url);
      if (cached) return cached;
    }
    const response = await transport(url, {
      headers: {
        apikey: storageKey,
        Authorization: `Bearer ${storageKey}`,
        "Accept-Encoding": "identity",
        ...(selection.range ? { Range: selection.range } : {}),
      },
      signal,
      redirect: "error",
      cache: "no-store",
    });
    if (![200, 206].includes(response.status)) {
      await response.body?.cancel();
      throw new DeliveryError(response.status === 416 ? 416 : 404);
    }
    return canReuse ? cacheThumbnailWhileReading(url, response) : response;
  };
}
