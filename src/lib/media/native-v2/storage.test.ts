import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createOriginalVerifier } from "./storage";
import type { Reservation } from "./contract";

const data = Buffer.from("native original bytes");
export const reservation: Reservation = {
  id: randomUUID(),
  operation_id: randomUUID(),
  observation_id: randomUUID(),
  storage_bucket: "v2-media",
  storage_path: "",
  expected_size_bytes: data.length,
  expected_mime_type: "video/mp4",
  expected_sha256: createHash("sha256").update(data).digest("hex"),
  expires_at: "2099-01-01T00:00:00Z",
  state: "reserved",
};
reservation.storage_path = `${randomUUID()}/native-v2/${reservation.id}`;
const headers = { "content-length": String(data.length), "content-type": "video/mp4" };
describe("native original streaming verification", () => {
  it("hashes actual streamed bytes and uses exact authenticated GET without Range or signed URLs", async () => {
    const transport = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(data.subarray(0, 3));
              c.enqueue(data.subarray(3));
              c.close();
            },
          }),
          { headers },
        ),
    );
    expect(
      await createOriginalVerifier(
        "https://example.supabase.co",
        "SERVER_SECRET",
        transport,
      )(reservation, AbortSignal.timeout(1000)),
    ).toEqual({
      outcome: "matched",
      size: data.length,
      mime: "video/mp4",
      sha256: reservation.expected_sha256,
    });
    expect(transport).toHaveBeenCalledWith(
      `https://example.supabase.co/storage/v1/object/authenticated/v2-media/${reservation.storage_path}`,
      expect.objectContaining({
        redirect: "error",
        cache: "no-store",
        headers: {
          apikey: "SERVER_SECRET",
          Authorization: "Bearer SERVER_SECRET",
          "Accept-Encoding": "identity",
        },
      }),
    );
  });
  it.each([
    () => new Response(Buffer.alloc(data.length), { headers }),
    () => new Response(data, { headers: { ...headers, "content-length": "1" } }),
    () => new Response(data, { headers: { ...headers, "content-type": "image/jpeg" } }),
    () => new Response(data, { headers: { ...headers, "content-encoding": "gzip" } }),
    () => new Response(data, { status: 206, headers }),
    () => new Response(data.subarray(2), { headers }),
    () => new Response("upstream unavailable", { status: 500 }),
    () => new Response("generic not found", { status: 404 }),
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(data.subarray(0, 2));
            c.error(new Error("disconnected"));
          },
        }),
        { headers },
      ),
  ])("treats mismatched, partial or unreadable originals as uncertain", async (make) => {
    const read = createOriginalVerifier("http://127.0.0.1:54321", "key", async () => make());
    expect(await read(reservation, AbortSignal.timeout(1000))).toEqual({ outcome: "uncertain" });
  });
  it("only recognizes the bounded Storage-specific absence response; SQL independently checks no object row", async () => {
    const read = createOriginalVerifier("http://127.0.0.1:54321", "key", async () =>
      Response.json(
        { statusCode: "404", error: "not_found", message: "Object not found" },
        { status: 400 },
      ),
    );
    expect(await read(reservation, AbortSignal.timeout(1000))).toEqual({ outcome: "missing" });
  });
  it("cancels failed streams, honors abort and never reads an arbitrary key", async () => {
    const cancel = vi.fn();
    const transport = vi.fn(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          headers: { ...headers, "content-type": "text/html" },
        }),
    );
    const read = createOriginalVerifier("http://localhost:54321", "key", transport);
    expect(await read(reservation, AbortSignal.timeout(1000))).toEqual({ outcome: "uncertain" });
    expect(cancel).toHaveBeenCalled();
    transport.mockClear();
    expect(
      await read({ ...reservation, storage_path: "../private" }, AbortSignal.timeout(1000)),
    ).toEqual({ outcome: "uncertain" });
    expect(transport).not.toHaveBeenCalled();
    const aborted = AbortSignal.abort();
    expect(
      await createOriginalVerifier(
        "http://localhost:54321",
        "key",
        async () => new Response(data, { headers }),
      )(reservation, aborted),
    ).toEqual({ outcome: "uncertain" });
  });
});
