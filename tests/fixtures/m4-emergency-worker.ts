// IPC-only, local-stack fixture. Never accepts Hosted URLs or emits credentials.
import { deliver, type Identity } from "../../src/lib/media/delivery/protocol";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { registerDelivery } from "../../src/lib/media/delivery/control";

process.on(
  "message",
  async (input: { base: string; key: string; token: string; identity: Identity }) => {
    if (!["127.0.0.1", "localhost"].includes(new URL(input.base).hostname)) process.exit(2);
    const check = createIdentityVerifier(input.base, input.key).accountActive;
    let resolved = 0,
      finalized = 0,
      canceled = 0;
    const media = "10000000-0000-4000-8000-000000000001";
    const request = (range = false) =>
      new Request(`http://127.0.0.1/api/media/${media}/delivery?class=original`, {
        headers: {
          authorization: `Bearer ${input.token}`,
          ...(range ? { range: "bytes=0-1" } : {}),
        },
      });
    const deps = {
      verify: async (r: Request, signal: AbortSignal) => {
        await check(r, input.identity, signal);
        return input.identity;
      },
      accountActive: check,
      db: {
        resolve: async () => {
          resolved++;
          return { request_id: media, storage_bucket: "synthetic", storage_path: "synthetic" };
        },
        finalize: async () => {
          finalized++;
        },
        discard: async () => {},
      },
      register: registerDelivery,
      prepare: async () => {
        let first = true;
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(c) {
                if (first) {
                  first = false;
                  c.enqueue(new Uint8Array([1]));
                  return;
                }
                return new Promise(() => {});
              },
              cancel() {
                canceled++;
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "video/mp4", "content-length": "1024" } },
        );
      },
    };
    const response = await deliver(request(), media, deps);
    if (response.status !== 200) {
      process.send?.({ state: "failed" });
      return;
    }
    const reader = response.body!.getReader();
    await reader.read();
    // Outstanding read must be canceled without a further client pull or chunk.
    const pending = reader.read().then(
      () => false,
      () => true,
    );
    process.send?.({ state: "streaming", pid: process.pid });
    if (!(await pending)) {
      process.send?.({ state: "failed" });
      return;
    }
    const get = await deliver(request(), media, deps);
    const range = await deliver(request(true), media, deps);
    process.send?.({
      state: "stopped",
      canceled,
      get: get.status,
      range: range.status,
      resolved,
      finalized,
    });
    process.disconnect();
  },
);
