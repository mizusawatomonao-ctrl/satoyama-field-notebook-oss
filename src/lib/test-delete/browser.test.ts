import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import type { ActiveNamespace } from "../queue/db";
const context = vi.hoisted(() => ({
  assertCurrent: vi.fn(),
  headers: vi.fn(async () => ({ Authorization: "Bearer synthetic" })),
  signal: new AbortController().signal,
}));
vi.mock("../media/native-v2/browser", () => ({
  MediaUnavailable: class extends Error {},
  withNativeMediaContext: (
    _namespace: unknown,
    _signal: unknown,
    work: (c: typeof context) => unknown,
  ) => work(context),
}));
import {
  confirmOwnerDelete,
  inspectReceipts,
  readReceipts,
  receiptKey,
  confirmObservationDelete,
  readObservationReceipts,
  inspectObservationReceipts,
} from "./browser";
const namespace: ActiveNamespace = {
  installation_id: randomUUID(),
  auth_context_id: randomUUID(),
  participant_id: randomUUID(),
  binding_id: randomUUID(),
  binding_epoch: 1,
  auth_kind: "permanent",
};
const records = new Map<string, string>();
const transport = vi.fn();
const heldLocks = new Set<string>();
beforeEach(() => {
  records.clear();
  heldLocks.clear();
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
  });
  const tails = new Map<string, Promise<unknown>>();
  vi.stubGlobal("navigator", {
    locks: {
      request: (key: string, work: () => unknown) => {
        const result = (tails.get(key) ?? Promise.resolve()).then(async () => {
          heldLocks.add(key);
          try {
            return await work();
          } finally {
            heldLocks.delete(key);
          }
        });
        tails.set(
          key,
          result.catch(() => undefined),
        );
        return result;
      },
    },
  });
  vi.stubGlobal("fetch", transport);
});
afterEach(() => vi.unstubAllGlobals());
const target = () => ({
  observationId: randomUUID(),
  requestId: randomUUID(),
  token: "memory-only-proof",
});
const signal = () => new AbortController().signal;

test("bundle unknown receipt survives reload and explicit confirmation retains the same ID after verified non-admission", async () => {
  const selected = target();
  transport.mockRejectedValueOnce(Error("request not delivered"));
  expect(await confirmObservationDelete(namespace, signal(), selected)).toEqual({
    status: "unavailable",
  });
  expect(readObservationReceipts(namespace)).toEqual([
    { observationId: selected.observationId, requestId: selected.requestId },
  ]);
  expect(readReceipts(namespace)).toEqual([]);
  transport.mockResolvedValueOnce(Response.json({ status: "not_registered" }));
  expect(await inspectObservationReceipts(namespace, signal(), [])).toEqual([]);
  transport
    .mockResolvedValueOnce(Response.json({ status: "not_registered" }))
    .mockResolvedValueOnce(Response.json({ status: "done", checkedAt: "2026-11-19T00:00:00Z" }));
  expect(await confirmObservationDelete(namespace, signal(), selected)).toMatchObject({
    status: "done",
  });
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual([
    "observation_confirm",
    "observation_inspect",
    "observation_inspect",
    "observation_confirm",
  ]);
  expect(readObservationReceipts(namespace)[0].requestId).toBe(selected.requestId);
});

test("another bundle ID cannot replace an uncertain earlier confirmation", async () => {
  const selected = target();
  transport.mockResolvedValueOnce(Response.json({ status: "needs_check" }));
  await confirmObservationDelete(namespace, signal(), selected);
  transport.mockResolvedValueOnce(Response.json({ status: "not_registered" }));
  expect(
    await confirmObservationDelete(namespace, signal(), { ...selected, requestId: randomUUID() }),
  ).toEqual({ status: "not_registered" });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(readObservationReceipts(namespace)[0].requestId).toBe(selected.requestId);
});

test("different targets preserve both unknown receipts; releasing a refused target cannot overwrite another in-flight target", async () => {
  const first = target(),
    second = { ...target(), token: "second-proof" };
  const write = vi.fn((key: string, value: string) => {
    expect(
      [...heldLocks].some(
        (name) =>
          name.startsWith("satoyama-test-delete-receipts:") && name.includes(namespace.binding_id),
      ),
    ).toBe(true);
    records.set(key, value);
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: write,
  });
  let finishFirst!: (response: Response) => void;
  transport.mockImplementation(async (_url: string, options: { body: string }) => {
    const input = JSON.parse(options.body);
    if (input.action === "inspect") return new Response(JSON.stringify({ status: "processing" }));
    if (input.token === first.token)
      return new Promise<Response>((resolve) => {
        finishFirst = resolve;
      });
    return new Response(JSON.stringify({ status: "needs_check" }));
  });
  const pending = confirmOwnerDelete(namespace, signal(), first);
  expect(await confirmOwnerDelete(namespace, signal(), second)).toEqual({ status: "needs_check" });
  expect(readReceipts(namespace)).toHaveLength(2);
  finishFirst(new Response(JSON.stringify({ status: "review_again" })));
  expect(await pending).toEqual({ status: "review_again" });
  expect(readReceipts(namespace)).toEqual([
    { observationId: second.observationId, requestId: second.requestId },
  ]);
  expect(await confirmOwnerDelete(namespace, signal(), second)).toEqual({ status: "processing" });
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual([
    "confirm",
    "confirm",
    "inspect",
  ]);
  expect(write).toHaveBeenCalledTimes(3);
});
test("simultaneous tabs submit once; the second operation only inspects the original request", async () => {
  const first = target(),
    second = { ...target(), observationId: first.observationId };
  transport.mockImplementation(async () => new Response(JSON.stringify({ status: "done" })));
  const results = await Promise.all([
    confirmOwnerDelete(namespace, signal(), first),
    confirmOwnerDelete(namespace, signal(), second),
  ]);
  expect(results).toEqual([{ status: "done" }, { status: "done" }]);
  const inputs = transport.mock.calls.map((c) => JSON.parse(c[1].body));
  expect(inputs.map((i) => i.action)).toEqual(["confirm", "inspect"]);
  expect(inputs[1].requestId).toBe(first.requestId);
  expect(readReceipts(namespace)).toEqual([
    { observationId: first.observationId, requestId: first.requestId },
  ]);
  expect(records.get(receiptKey(namespace))).not.toContain(first.token);
});
test("a lost result persists the IDs and never automatically repeats a mutation", async () => {
  const value = target();
  transport.mockRejectedValueOnce(new Error("HTTP response lost"));
  expect(await confirmOwnerDelete(namespace, signal(), value)).toEqual({ status: "needs_check" });
  transport.mockResolvedValueOnce(new Response(JSON.stringify({ status: "processing" })));
  expect(await confirmOwnerDelete(namespace, signal(), value)).toEqual({ status: "processing" });
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual([
    "confirm",
    "inspect",
  ]);
});
test("a request ID cannot be reused for a different target or erase the original receipt", async () => {
  const first = target(),
    second = { ...target(), requestId: first.requestId };
  transport.mockResolvedValueOnce(new Response(JSON.stringify({ status: "needs_check" })));
  expect(await confirmOwnerDelete(namespace, signal(), first)).toEqual({ status: "needs_check" });
  await expect(confirmOwnerDelete(namespace, signal(), second)).rejects.toThrow(
    "request_target_mismatch",
  );
  expect(transport).toHaveBeenCalledTimes(1);
  expect(readReceipts(namespace)).toEqual([
    { observationId: first.observationId, requestId: first.requestId },
  ]);
});
test("only an acknowledged pre-admission refusal releases the receipt for a new confirmation", async () => {
  const value = target();
  transport.mockResolvedValueOnce(new Response(JSON.stringify({ status: "review_again" })));
  expect(await confirmOwnerDelete(namespace, signal(), value)).toEqual({ status: "review_again" });
  expect(readReceipts(namespace)).toEqual([]);
});
test("storage loss/failure fails before mutation and does not alter another binding or export", async () => {
  records.set("external-export", "keep");
  records.set(
    receiptKey({ ...namespace, binding_epoch: 2 }),
    JSON.stringify([{ observationId: randomUUID(), requestId: randomUUID() }]),
  );
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: () => {
      throw new Error("quota");
    },
  });
  await expect(confirmOwnerDelete(namespace, signal(), target())).rejects.toThrow("quota");
  expect(transport).not.toHaveBeenCalled();
  expect(records.get("external-export")).toBe("keep");
  expect(readReceipts(namespace)).toEqual([]);
});
test("durable IDs and a server recovery index need current self-inspection before a success label", async () => {
  const value = target();
  records.set(
    receiptKey(namespace),
    JSON.stringify([{ observationId: value.observationId, requestId: value.requestId }]),
  );
  transport.mockResolvedValueOnce(new Response(JSON.stringify({ status: "needs_check" })));
  expect(await inspectReceipts(namespace, signal(), [])).toEqual([]);
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual(["inspect"]);
});

test("one receipt and duplicate list entries inspect the same request once without folding a separate history", async () => {
  const { observationId, requestId } = target();
  const first = { observationId, requestId, status: "processing" as const };
  const second = { ...first, requestId: randomUUID() };
  records.set(receiptKey(namespace, true), JSON.stringify([{ observationId, requestId }]));
  transport
    .mockResolvedValueOnce(Response.json({ status: "processing", requestId }))
    .mockResolvedValueOnce(Response.json({ status: "processing", requestId: second.requestId }));
  expect(await inspectObservationReceipts(namespace, signal(), [first, first, second])).toEqual([
    first,
    second,
  ]);
  expect(transport).toHaveBeenCalledTimes(2);
});

test("a lost inspection response can only restore history through an exact read-only response", async () => {
  const { observationId, requestId } = target();
  const lastConfirmedAt = "2026-12-14T13:39:21Z";
  const listed = [{ observationId, requestId, status: "needs_check" as const, lastConfirmedAt }];
  transport.mockResolvedValueOnce(Response.json({ status: "needs_check", requestId }));
  expect(await inspectObservationReceipts(namespace, signal(), listed)).toEqual(listed);
  transport.mockClear();
  transport
    .mockRejectedValueOnce(new DOMException("Request expired", "TimeoutError"))
    .mockResolvedValueOnce(Response.json({ status: "needs_check", requestId, lastConfirmedAt }));
  expect(await inspectObservationReceipts(namespace, signal(), listed)).toEqual(listed);
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body))).toEqual([
    { action: "observation_inspect", observationId, requestId },
    { action: "observation_inspect", observationId, requestId, statusOnly: true },
  ]);
  transport.mockResolvedValueOnce(Response.json({ status: "done", requestId: randomUUID() }));
  await expect(inspectObservationReceipts(namespace, signal(), listed)).rejects.toThrow(
    "request_target_mismatch",
  );
});

test("an unconfirmed local hint stays private while the server still authorizes the current list", async () => {
  const { observationId, requestId } = target();
  records.set(receiptKey(namespace, true), JSON.stringify([{ observationId, requestId }]));
  const currentList = {
    status: "listed",
    items: [],
    jobs: [],
    nextCursor: null,
    nextJobsCursor: null,
  };
  transport
    .mockResolvedValueOnce(Response.json({ status: "unavailable" }))
    .mockResolvedValueOnce(Response.json(currentList));
  expect(await inspectObservationReceipts(namespace, signal(), [])).toEqual([]);
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual([
    "observation_inspect",
    "observation_list",
  ]);
});

test("without local receipts, one unconfirmed attachment does not erase authorized history", async () => {
  const { observationId, requestId } = target();
  const mediaId = randomUUID();
  const wholeRequestId = randomUUID();
  const checkedAt = "2026-12-18T06:00:00Z";
  const attachment = { observationId, requestId, mediaId, status: "needs_check" } as const;
  const whole = { observationId, requestId: wholeRequestId, status: "needs_check" } as const;
  expect(records.size).toBe(0);
  transport
    .mockResolvedValueOnce(Response.json({ status: "unavailable" }))
    .mockRejectedValueOnce(new DOMException("Request expired", "TimeoutError"))
    .mockResolvedValueOnce(
      Response.json({
        status: "listed",
        items: [],
        jobs: [attachment, whole],
        nextCursor: null,
        nextJobsCursor: null,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        status: "done",
        requestId: wholeRequestId,
        checkedAt,
        previewOnly: true,
      }),
    );
  expect(await inspectObservationReceipts(namespace, signal(), [attachment, whole])).toEqual([
    attachment,
    { ...whole, status: "done", checkedAt, previewOnly: true },
  ]);
  expect(transport.mock.calls.map((c) => JSON.parse(c[1].body))).toEqual([
    { action: "observation_inspect", observationId, requestId, mediaId },
    { action: "observation_inspect", observationId, requestId, mediaId, statusOnly: true },
    { action: "observation_list", stream: "jobs" },
    { action: "observation_inspect", observationId, requestId: wholeRequestId },
  ]);
});

test("an individually refused job cannot retain private rows when current authorization is unavailable", async () => {
  const { observationId, requestId } = target();
  const onJob = vi.fn();
  for (let call = 0; call < 3; call++) {
    transport.mockResolvedValueOnce(Response.json({ status: "unavailable" }));
  }
  await expect(
    inspectObservationReceipts(
      namespace,
      signal(),
      [{ observationId, requestId, status: "needs_check" }],
      true,
      onJob,
    ),
  ).rejects.toThrow("test_delete_unavailable");
  expect(onJob).not.toHaveBeenCalled();
});

test("a job omitted by the current jobs stream does not suppress other requests", async () => {
  const unavailable = { ...target(), status: "needs_check" as const };
  const other = { ...target(), status: "needs_check" as const };
  const checkedAt = "2026-12-20T01:00:00Z";
  transport
    .mockResolvedValueOnce(Response.json({ status: "unavailable" }))
    .mockResolvedValueOnce(Response.json({ status: "unavailable" }))
    .mockResolvedValueOnce(
      Response.json({
        status: "listed",
        items: [],
        jobs: [
          { observationId: other.observationId, requestId: other.requestId, status: other.status },
        ],
        nextCursor: null,
        nextJobsCursor: null,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ status: "done", requestId: other.requestId, checkedAt }),
    );
  expect(await inspectObservationReceipts(namespace, signal(), [unavailable, other])).toEqual([
    { observationId: other.observationId, requestId: other.requestId, status: "done", checkedAt },
  ]);
});
