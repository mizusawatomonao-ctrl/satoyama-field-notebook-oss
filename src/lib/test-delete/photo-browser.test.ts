import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ActiveNamespace } from "../queue/db";
vi.mock("../media/native-v2/browser", () => ({
  withNativeMediaContext: (_ns: unknown, signal: AbortSignal, work: (c: unknown) => unknown) =>
    work({
      signal,
      assertCurrent: () => {
        signal.throwIfAborted();
      },
      headers: async () => ({ Authorization: "Bearer synthetic" }),
    }),
}));
import { confirmPhotoDelete, photoReceipts } from "./photo-browser";
const namespace: ActiveNamespace = {
  installation_id: randomUUID(),
  auth_context_id: randomUUID(),
  participant_id: randomUUID(),
  binding_id: randomUUID(),
  binding_epoch: 1,
  auth_kind: "permanent",
};
const target = {
  observationId: randomUUID(),
  mediaId: randomUUID(),
  requestId: randomUUID(),
  token: "first-proof",
};
const transport = vi.fn();
const records = new Map<string, string>();
const reply = (status: string) => Response.json({ status });
beforeEach(() => {
  vi.resetAllMocks();
  records.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
  });
  const locks = new Map<string, Promise<unknown>>();
  vi.stubGlobal("navigator", {
    locks: {
      request: (key: string, work: () => unknown) => {
        const result = (locks.get(key) ?? Promise.resolve()).then(work);
        locks.set(
          key,
          result.catch(() => {}),
        );
        return result;
      },
    },
  });
  vi.stubGlobal("fetch", transport);
});
afterEach(() => vi.unstubAllGlobals());
const confirm = (value = target) =>
  confirmPhotoDelete(namespace, new AbortController().signal, value);
test("not-delivered confirm keeps the receipt; an explicit retry reads absence then sends the refreshed proof with the same ID", async () => {
  transport.mockRejectedValueOnce(new Error("not delivered"));
  await expect(confirm()).rejects.toThrow();
  expect(photoReceipts(namespace)).toEqual([
    { observationId: target.observationId, mediaId: target.mediaId, requestId: target.requestId },
  ]);
  transport.mockResolvedValueOnce(reply("not_registered")).mockResolvedValueOnce(reply("done"));
  expect(await confirm({ ...target, token: "fresh-proof" })).toEqual({ status: "done" });
  const calls = transport.mock.calls.map((c) => JSON.parse(c[1].body));
  expect(calls.map((c) => c.action)).toEqual(["photo_confirm", "photo_inspect", "photo_confirm"]);
  expect(calls[1].requestId).toBe(target.requestId);
  expect(calls[2]).toEqual({
    action: "photo_confirm",
    mediaId: target.mediaId,
    token: "fresh-proof",
  });
  expect(photoReceipts(namespace)).toHaveLength(1);
});
test.each(["done", "processing", "needs_check", "unavailable"])(
  "existing %s never resends confirm",
  async (status) => {
    transport.mockResolvedValueOnce(reply("review_again"));
    await confirm();
    transport.mockResolvedValueOnce(reply(status));
    expect(await confirm()).toEqual({ status });
    expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual([
      "photo_confirm",
      "photo_inspect",
    ]);
    expect(photoReceipts(namespace)[0].requestId).toBe(target.requestId);
  },
);
test("unknown inspect and a replacement ID never authorize a new confirmation", async () => {
  transport.mockResolvedValueOnce(reply("review_again"));
  await confirm();
  transport.mockRejectedValueOnce(new Error("offline"));
  await expect(confirm()).rejects.toThrow();
  transport.mockResolvedValueOnce(reply("not_registered"));
  await confirm({ ...target, requestId: randomUUID() });
  expect(
    transport.mock.calls.filter((c) => JSON.parse(c[1].body).action === "photo_confirm"),
  ).toHaveLength(1);
  expect(photoReceipts(namespace)[0].requestId).toBe(target.requestId);
});
test("two explicit confirmations are serialized and the second reads the registered operation", async () => {
  transport.mockResolvedValueOnce(reply("done")).mockResolvedValueOnce(reply("done"));
  await Promise.all([confirm(), confirm()]);
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual([
    "photo_confirm",
    "photo_inspect",
  ]);
});
