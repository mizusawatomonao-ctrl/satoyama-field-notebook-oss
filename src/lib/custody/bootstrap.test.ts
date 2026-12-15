import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";

const owner = { ...TEST_NAMESPACE, installation_id: crypto.randomUUID() };
const connections: { close(): void }[] = [];
async function freshDocument(namespace = owner) {
  vi.resetModules();
  const { installationRuntime } = await import("@/lib/installation/runtime");
  const { activateTestNamespace } = await import("@/lib/queue/test-fixtures");
  activateTestNamespace(namespace);
  const { getQueueDb } = await import("@/lib/queue/db");
  const db = getQueueDb(namespace);
  connections.push(db);
  const protocol = await import("./protocol");
  const protection = await import("./protection");
  return { runtime: installationRuntime, db, ...protocol, ...protection };
}
afterEach(async () => {
  for (const db of connections.splice(0)) db.close();
  const Dexie = (await import("dexie")).default;
  await Dexie.delete(`satoyama-field-queue-v2-${owner.installation_id}`);
});

it("unsealed initial startup preserves generation and same-binding refresh makes no additional verification", async () => {
  const document = await freshDocument(),
    token = document.runtime.capture(owner),
    verify = vi.fn(async () => owner);
  await document.bootstrapCustodyRuntime(owner, verify);
  await document.bootstrapCustodyRuntime(owner, verify);
  expect(verify).not.toHaveBeenCalled();
  expect(document.runtime.isCurrent(token!)).toBe(true);
  expect(await document.db.custody_switch_seals.count()).toBe(0);
});

it("a new canonically verified document can continue after v1 relogin; pre-switch tabs remain fenced", async () => {
  const old = await freshDocument();
  await old.bootstrapCustodyRuntime(owner, async () => owner);
  await old.completeCustodySwitch(
    owner,
    old.runtime.capture(owner),
    async () => owner,
    async () => undefined,
  );
  old.runtime.activate(owner);
  await old.bootstrapCustodyRuntime(owner, async () => owner); // Token refresh cannot admit an old document.
  await expect(old.assertBindingWritable(old.db, owner)).rejects.toMatchObject({
    code: "NAMESPACE_UNAVAILABLE",
  });
  const next = await freshDocument(),
    verify = vi.fn(async () => owner);
  await next.bootstrapCustodyRuntime(owner, verify);
  expect(verify).toHaveBeenCalledOnce();
  await expect(next.assertBindingWritable(next.db, owner)).resolves.toBeUndefined();
  await expect(
    next.assertBindingWritable(next.db, owner, old.runtime.runtimeSessionId),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  const before = next.runtime.capture(owner);
  await next.bootstrapCustodyRuntime(owner, verify);
  expect(verify).toHaveBeenCalledOnce();
  expect(next.runtime.isCurrent(before!)).toBe(true);
});

it("failed/changed initial revalidation cannot admit a sealed runtime and a verified retry remains possible", async () => {
  const old = await freshDocument();
  await old.bootstrapCustodyRuntime(owner, async () => owner);
  await expect(
    old.completeCustodySwitch(
      owner,
      old.runtime.capture(owner),
      async () => owner,
      async () => {
        throw new Error("uncertain signout");
      },
    ),
  ).rejects.toBeDefined();
  const next = await freshDocument();
  await expect(
    next.bootstrapCustodyRuntime(owner, async () => ({ ...owner, binding_epoch: 2 })),
  ).rejects.toMatchObject({ code: "NAMESPACE_UNAVAILABLE" });
  expect((await next.db.custody_switch_seals.toArray())[0].admitted_runtime_ids).toEqual([]);
  next.runtime.activate(owner);
  await next.bootstrapCustodyRuntime(owner, async () => owner);
  await expect(next.assertBindingWritable(next.db, owner)).resolves.toBeUndefined();
  expect(
    (await next.inventoryCustody(owner, next.runtime.capture(owner), async () => owner)).total,
  ).toBe(0);
});

it("initial verification of another account never admits or modifies old binding seals", async () => {
  const old = await freshDocument();
  await old.bootstrapCustodyRuntime(owner, async () => owner);
  await old.completeCustodySwitch(
    owner,
    old.runtime.capture(owner),
    async () => owner,
    async () => undefined,
  );
  const before = await old.db.custody_switch_seals.toArray();
  const other = {
    ...owner,
    auth_context_id: crypto.randomUUID(),
    participant_id: crypto.randomUUID(),
    binding_id: crypto.randomUUID(),
  };
  const next = await freshDocument(other);
  await next.bootstrapCustodyRuntime(other, async () => other);
  expect(await next.db.custody_switch_seals.toArray()).toEqual(before);
  await expect(next.assertBindingWritable(next.db, other)).resolves.toBeUndefined();
  expect(
    (await next.inventoryCustody(other, next.runtime.capture(other), async () => other)).total,
  ).toBe(0);
});
