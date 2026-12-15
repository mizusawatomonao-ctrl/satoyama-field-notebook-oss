import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "../derivatives";
import { watchAccount } from "./emergency";
import { DERIVATIVE_ETAG } from "../derivative-cache-contract";

export const DELIVERY_LIFETIME_MS = 300_000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type MediaClass = "original" | "preview" | "thumbnail" | "poster";
export type Selection = {
  media: string;
  objectClass: MediaClass;
  version: number | null;
  range: string | null;
  ifNoneMatch?: string;
};
export type Identity = { subject: string; anonymous: boolean; expiresAt: string; binding: string };
export type Preparation = { request_id: string; storage_bucket: string; storage_path: string };
export interface DeliveryDb {
  resolve(identity: Identity, selection: Selection, signal: AbortSignal): Promise<Preparation>;
  finalize(
    preparation: Preparation,
    identity: Identity,
    selection: Selection,
    signal: AbortSignal,
  ): Promise<void>;
  discard(preparation: Preparation): Promise<void>;
}
export interface DeliveryDependencies {
  verify(request: Request, signal: AbortSignal): Promise<Identity>;
  accountActive(request: Request, identity: Identity, signal: AbortSignal): Promise<void>;
  db: DeliveryDb;
  prepare(preparation: Preparation, selection: Selection, signal: AbortSignal): Promise<Response>;
  register(subject: string, stop: () => void): () => void;
  validator?(
    identity: Identity,
    preparation: Preparation,
    selection: Selection,
    response: Response,
  ): string | null;
  now?: () => number;
}
export class DeliveryError extends Error {
  constructor(public readonly status: number) {
    super("media_delivery_unavailable");
  }
}
export function privateHeaders() {
  return new Headers({
    "Cache-Control": "private, no-store, no-transform",
    "CDN-Cache-Control": "no-store",
    "Vercel-CDN-Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    Vary: "Authorization, Cookie, Range, Accept, X-Installation-Id, X-Auth-Context-Id",
  });
}
export function refusal(status = 404) {
  // Zero-body refusals never copy upstream/SQL/Auth errors or protected headers.
  return new Response(null, { status, headers: privateHeaders() });
}
export function selectMedia(request: Request, media: string): Selection {
  const url = new URL(request.url);
  const params = url.searchParams;
  if (request.method !== "GET") throw new DeliveryError(405);
  if (
    !UUID.test(media) ||
    [...params.keys()].some((k) => !["class", "version"].includes(k)) ||
    params.getAll("class").length !== 1 ||
    params.getAll("version").length > 1
  )
    throw new DeliveryError(400);
  const objectClass = params.get("class") as MediaClass;
  if (!["original", "preview", "thumbnail", "poster"].includes(objectClass))
    throw new DeliveryError(400);
  const version = objectClass === "original" ? null : IMAGE_DERIVATIVE_PROFILE_VERSION;
  if (
    (version === null && params.has("version")) ||
    (version !== null && params.get("version") !== String(version))
  )
    throw new DeliveryError(400);
  const range = request.headers.get("range");
  if (request.headers.has("if-range") || request.headers.has("if-modified-since"))
    throw new DeliveryError(400);
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) throw new DeliveryError(416);
    for (const value of match.slice(1))
      if (value && !Number.isSafeInteger(Number(value))) throw new DeliveryError(416);
    if (
      (!match[1] && Number(match[2]) === 0) ||
      (match[1] && match[2] && Number(match[1]) > Number(match[2]))
    )
      throw new DeliveryError(416);
  }
  const conditional = request.headers.get("if-none-match");
  if (
    conditional !== null &&
    (range !== null ||
      !["thumbnail", "poster"].includes(objectClass) ||
      !DERIVATIVE_ETAG.test(conditional))
  )
    throw new DeliveryError(400);
  return {
    media,
    objectClass,
    version,
    range,
    ...(conditional !== null ? { ifNoneMatch: conditional } : {}),
  };
}

/** Validate the prepared representation before L. Never forward arbitrary headers. */
export function representation(response: Response, selection: Selection) {
  const headers = privateHeaders();
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (
    !response.body ||
    !mime ||
    !/^(image\/(jpeg|png|webp|gif|avif|heic|heif)|video\/(mp4|webm|quicktime))$/.test(mime) ||
    (response.headers.has("content-encoding") &&
      response.headers.get("content-encoding") !== "identity")
  )
    throw new DeliveryError(502);
  const rawLength = response.headers.get("content-length");
  if (!rawLength || !/^\d+$/.test(rawLength) || !Number.isSafeInteger(Number(rawLength)))
    throw new DeliveryError(502);
  const length = Number(rawLength);
  if (selection.range === null) {
    if (response.status !== 200 || response.headers.has("content-range"))
      throw new DeliveryError(502);
  } else {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    if (response.status !== 206 || !match) throw new DeliveryError(502);
    const [start, end, total] = match.slice(1).map(Number);
    if (
      ![start, end, total].every(Number.isSafeInteger) ||
      start > end ||
      end >= total ||
      end - start + 1 !== length
    )
      throw new DeliveryError(502);
    const [, left, right] = /^bytes=(\d*)-(\d*)$/.exec(selection.range)!;
    const expectedStart = left ? Number(left) : Math.max(0, total - Number(right));
    const expectedEnd = left && right ? Math.min(Number(right), total - 1) : total - 1;
    if (start !== expectedStart || end !== expectedEnd) throw new DeliveryError(502);
    headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
  }
  headers.set("Content-Type", mime);
  headers.set("Content-Length", String(length));
  headers.set("Accept-Ranges", "bytes");
  return { headers, length };
}

/** One prepared response, one final transaction, one non-reusable decision. */
export async function deliver(
  request: Request,
  media: string,
  deps: DeliveryDependencies,
): Promise<Response> {
  const control = new AbortController();
  let preparation: Preparation | undefined, upstream: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let unregister = () => {};
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let accountWatch: ReturnType<typeof watchAccount> | undefined;
  const now = deps.now ?? (() => performance.now());
  let deadline = Infinity;
  const clean = () => {
    if (timer) clearTimeout(timer);
    accountWatch?.close();
    request.signal.removeEventListener("abort", stop);
    unregister();
  };
  const stop = () => {
    if (finished) return;
    finished = true;
    control.abort();
    void (reader ? reader.cancel() : upstream?.body?.cancel())?.then(
      () => accountWatch?.acknowledgeUpstreamCancellation(),
      () => {},
    );
    output?.error(new Error("media_delivery_unavailable"));
    clean();
  };
  request.signal.addEventListener("abort", stop, { once: true });
  // Bound abandoned preparation too. The final lifetime gets its own earlier-than-L origin.
  timer = setTimeout(stop, DELIVERY_LIFETIME_MS);
  try {
    request.signal.throwIfAborted();
    const selection = selectMedia(request, media);
    const identity = await deps.verify(request, control.signal);
    control.signal.throwIfAborted();
    unregister = deps.register(identity.subject, stop);
    control.signal.throwIfAborted();
    accountWatch = watchAccount(
      (signal) => deps.accountActive(request, identity, signal),
      stop,
      control.signal,
    );
    await accountWatch.ready;
    preparation = await deps.db.resolve(identity, selection, control.signal);
    upstream = await deps.prepare(preparation, selection, control.signal);
    const { headers, length } = representation(upstream, selection);
    const validator = deps.validator?.(identity, preparation, selection, upstream);
    const fresh = await deps.verify(request, control.signal);
    if (
      fresh.subject !== identity.subject ||
      fresh.anonymous !== identity.anonymous ||
      fresh.binding !== identity.binding ||
      fresh.expiresAt !== identity.expiresAt
    )
      throw new DeliveryError(403);
    control.signal.throwIfAborted();
    accountWatch.assertActive();
    deadline = now() + DELIVERY_LIFETIME_MS;
    clearTimeout(timer);
    timer = setTimeout(stop, DELIVERY_LIFETIME_MS);
    await deps.db.finalize(preparation, fresh, selection, control.signal);
    // finalize resolves only after COMMIT acknowledgment. Uncertain outcome never reaches here.
    control.signal.throwIfAborted();
    accountWatch.assertActive();
    if (now() >= deadline) throw new DeliveryError(503);
    if (validator) headers.set("ETag", validator);
    if (validator && selection.ifNoneMatch === validator) {
      // The existing final authorization and acknowledged COMMIT are mandatory
      // for 304 too. No prepared image bytes are pulled or sent to the client.
      await upstream.body!.cancel();
      control.signal.throwIfAborted();
      accountWatch.assertActive();
      if (now() >= deadline) throw new DeliveryError(503);
      finished = true;
      clean();
      headers.delete("Content-Length");
      headers.delete("Accept-Ranges");
      return new Response(null, { status: 304, headers });
    }
    reader = upstream.body!.getReader();
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller;
        },
        async pull(controller) {
          try {
            if (control.signal.aborted || now() >= deadline) {
              stop();
              return;
            }
            accountWatch!.assertActive();
            const item = await reader!.read();
            if (finished) return;
            if (now() >= deadline) {
              stop();
              return;
            }
            accountWatch!.assertActive();
            if (item.done) {
              if (sent !== length) throw new Error("length mismatch");
              finished = true;
              clean();
              controller.close();
              reader!.releaseLock();
              return;
            }
            sent += item.value.byteLength;
            if (sent > length) throw new Error("length mismatch");
            controller.enqueue(item.value);
          } catch {
            stop();
          }
        },
        cancel() {
          stop();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: upstream.status, headers });
  } catch (error) {
    stop();
    // A transport may finish preparation concurrently with abort. Cancel that late body too.
    if (!reader && upstream?.body) {
      await upstream.body.cancel().then(
        () => accountWatch?.acknowledgeUpstreamCancellation(),
        () => {},
      );
    }
    if (preparation) await deps.db.discard(preparation).catch(() => {});
    return refusal(error instanceof DeliveryError ? error.status : 503);
  }
}
