/* Test-process preload only. Never installed in the application runtime. */
const gate = new URL(process.env.LOCAL_STORAGE_DELETE_GATE);
const storage = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL);
for (const url of [gate, storage]) {
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname))
    throw new Error("local-only Storage gate required");
}
const transport = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (
    method === "DELETE" &&
    url.origin === storage.origin &&
    /^\/storage\/v1\/object\/(?:authenticated\/)?v2-media$/.test(url.pathname)
  ) {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const response = await transport(gate, { method: "POST", signal });
    if (response.status !== 204) throw new Error("local Storage gate refused");
    signal?.throwIfAborted();
  }
  return transport(input, init);
};
