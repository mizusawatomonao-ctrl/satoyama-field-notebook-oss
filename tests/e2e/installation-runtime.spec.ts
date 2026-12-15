import { buildSync } from "esbuild";
import { expect, test, type Page } from "@playwright/test";
import { TEST_NAMESPACE } from "../../src/lib/queue/test-fixtures";
import type { InstallationRuntime, RuntimePrimitives } from "../../src/lib/installation/runtime";

// Real BroadcastChannel/Web Locks/IndexedDB; all bytes and namespaces are
// synthetic. No Auth/Storage/DB server writes, migration or enabled vault UI.
const script = buildSync({
  stdin: {
    contents:
      'export * from "./src/lib/installation/runtime"; export * from "./src/lib/original-vault/vault";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  globalName: "installationHarness",
  define: { "process.env.NODE_ENV": '"test"' },
}).outputFiles[0].text;

type Harness = typeof import("../../src/lib/installation/runtime") &
  typeof import("../../src/lib/original-vault/vault");
type Browser = Window & {
  installationHarness: Harness;
  runtime: InstallationRuntime;
  release: () => void;
  operation: Promise<unknown>;
  entered: boolean;
  committed: boolean;
  aborted: boolean;
  verificationCount: number;
  switchError: string;
  deliveries: Array<() => void>;
};

async function setup(page: Page) {
  await page.goto("/login");
  await page.addScriptTag({ content: script });
  await page.evaluate((namespace) => {
    const w = window as unknown as Browser;
    w.runtime = w.installationHarness.installationRuntime;
    w.runtime.activate(namespace);
    w.entered = false;
    w.committed = false;
    w.aborted = false;
  }, TEST_NAMESPACE);
}

test("a real remote freeze rejects a second switch before verification or callback", async ({
  page,
  context,
}) => {
  const second = await context.newPage();
  await setup(page);
  await setup(second);
  await page.evaluate((namespace) => {
    const w = window as unknown as Browser;
    w.operation = w.runtime.withIdentitySwitchLock(
      namespace,
      async () => {
        w.entered = true;
        await new Promise<void>((resolve) => {
          w.release = resolve;
        });
      },
      async () => namespace,
    );
  }, TEST_NAMESPACE);
  await expect.poll(() => page.evaluate(() => (window as unknown as Browser).entered)).toBe(true);
  await expect
    .poll(() => second.evaluate(() => (window as unknown as Browser).runtime.isFrozen()))
    .toBe(true);
  const result = await second.evaluate(async (namespace) => {
    const w = window as unknown as Browser;
    let verified = 0;
    let committed = false;
    let error = "";
    try {
      await w.runtime.withIdentitySwitchLock(
        namespace,
        async () => {
          committed = true;
        },
        async () => {
          verified++;
          return namespace;
        },
      );
    } catch (caught) {
      error = (caught as Error).message;
    }
    return { verified, committed, error, frozen: w.runtime.isFrozen() };
  }, TEST_NAMESPACE);
  expect(result).toEqual({
    verified: 0,
    committed: false,
    error: "identity_switch_in_progress",
    frozen: true,
  });
  await page.evaluate(async (namespace) => {
    const w = window as unknown as Browser;
    w.release();
    await w.operation;
    w.runtime.unfreeze(namespace);
  }, TEST_NAMESPACE);
});

test("a real queued Web Lock requires fresh authority even with all notifications quarantined", async ({
  page,
  context,
}) => {
  const second = await context.newPage();
  await setup(page);
  await setup(second);
  // This is a synthetic authority fixture, not proof of a server grant. The
  // normal logout E2E separately exercises the existing server namespace RPC.
  const authorityKey = "lf-d1a-switch-authority-test";
  const lockName = `satoyama-installation-switch-${TEST_NAMESPACE.installation_id}`;
  await second.evaluate(
    ({ namespace, authorityKey }) => {
      const w = window as unknown as Browser;
      w.deliveries = [];
      w.verificationCount = 0;
      w.switchError = "";
      const primitives: RuntimePrimitives = {
        createChannel(name) {
          const channel = new BroadcastChannel(name);
          const wrapped: ReturnType<RuntimePrimitives["createChannel"]> = {
            postMessage: (message) => channel.postMessage(message),
            close: () => channel.close(),
            onmessage: null,
          };
          channel.onmessage = (event) => w.deliveries.push(() => wrapped.onmessage?.(event));
          return wrapped;
        },
        requestLock: <T>(name: string, mode: "shared" | "exclusive", callback: () => Promise<T>) =>
          navigator.locks.request(name, { mode }, () => callback()) as Promise<T>,
      };
      w.runtime = new w.installationHarness.InstallationRuntime(primitives);
      w.runtime.activate(namespace);
      localStorage.setItem(authorityKey, JSON.stringify(namespace));
    },
    { namespace: TEST_NAMESPACE, authorityKey },
  );
  await page.evaluate((lockName) => {
    const w = window as unknown as Browser;
    w.operation = navigator.locks.request(lockName, { mode: "exclusive" }, async () => {
      w.entered = true;
      await new Promise<void>((resolve) => {
        w.release = resolve;
      });
    });
  }, lockName);
  await expect.poll(() => page.evaluate(() => (window as unknown as Browser).entered)).toBe(true);
  await second.evaluate(
    ({ namespace, authorityKey }) => {
      const w = window as unknown as Browser;
      w.operation = w.runtime
        .withIdentitySwitchLock(
          namespace,
          async () => {
            w.committed = true;
          },
          async () => {
            w.verificationCount++;
            return JSON.parse(localStorage.getItem(authorityKey)!);
          },
        )
        .catch((error: Error) => {
          w.switchError = error.message;
        });
    },
    { namespace: TEST_NAMESPACE, authorityKey },
  );
  await expect
    .poll(() =>
      second.evaluate(
        async (lockName) =>
          (await navigator.locks.query()).pending?.some((lock) => lock.name === lockName),
        lockName,
      ),
    )
    .toBe(true);
  expect(await second.evaluate(() => (window as unknown as Browser).verificationCount)).toBe(0);
  await page.evaluate(
    async ({ namespace, authorityKey }) => {
      const w = window as unknown as Browser;
      localStorage.setItem(authorityKey, "null");
      w.runtime.invalidate(namespace);
      w.release();
      await w.operation;
    },
    { namespace: TEST_NAMESPACE, authorityKey },
  );
  await second.evaluate(async () => {
    await (window as unknown as Browser).operation;
  });
  await expect
    .poll(() => second.evaluate(() => (window as unknown as Browser).deliveries.length))
    .toBeGreaterThan(0);
  expect(
    await second.evaluate((namespace) => {
      const w = window as unknown as Browser;
      return {
        error: w.switchError,
        verified: w.verificationCount,
        committed: w.committed,
        token: w.runtime.capture(namespace),
      };
    }, TEST_NAMESPACE),
  ).toEqual({
    error: "identity_switch_context_changed",
    verified: 1,
    committed: false,
    token: null,
  });
  await second.evaluate(() => {
    const w = window as unknown as Browser;
    for (const deliver of w.deliveries.reverse()) deliver();
  });
  expect(
    await second.evaluate(
      (namespace) => (window as unknown as Browser).runtime.capture(namespace),
      TEST_NAMESPACE,
    ),
  ).toBeNull();
});

test("real shared dispatches block an exclusive switch and frozen generations never revive", async ({
  page,
  context,
}) => {
  const second = await context.newPage();
  const switching = await context.newPage();
  await setup(page);
  await setup(second);
  await setup(switching);
  for (const dispatching of [page, second]) {
    await dispatching.evaluate((namespace) => {
      const w = window as unknown as Browser;
      w.operation = w.runtime.withDispatchLock(namespace, async (token) => {
        w.runtime.registerAbort(token, () => {
          w.aborted = true;
        });
        w.entered = true;
        await new Promise<void>((resolve) => {
          w.release = resolve;
        });
        w.committed = w.runtime.isCurrent(token);
      });
    }, TEST_NAMESPACE);
    await expect
      .poll(() => dispatching.evaluate(() => (window as unknown as Browser).entered))
      .toBe(true);
  }
  await switching.evaluate((namespace) => {
    const w = window as unknown as Browser;
    w.operation = w.runtime.withIdentitySwitchLock(
      namespace,
      async () => {
        w.committed = true;
      },
      async () => namespace,
    );
  }, TEST_NAMESPACE);
  for (const dispatching of [page, second]) {
    await expect
      .poll(() => dispatching.evaluate(() => (window as unknown as Browser).aborted))
      .toBe(true);
    expect(
      await dispatching.evaluate(
        (namespace) => (window as unknown as Browser).runtime.capture(namespace),
        TEST_NAMESPACE,
      ),
    ).toBeNull();
  }
  expect(await switching.evaluate(() => (window as unknown as Browser).committed)).toBe(false);
  for (const dispatching of [page, second]) {
    await dispatching.evaluate(async () => {
      const w = window as unknown as Browser;
      w.release();
      await w.operation;
    });
    expect(await dispatching.evaluate(() => (window as unknown as Browser).committed)).toBe(false);
  }
  await switching.evaluate(async (namespace) => {
    const w = window as unknown as Browser;
    await w.operation;
    w.runtime.unfreeze(namespace);
  }, TEST_NAMESPACE);
  await expect
    .poll(() =>
      page.evaluate(
        (namespace) => (window as unknown as Browser).runtime.isActiveBinding(namespace),
        TEST_NAMESPACE,
      ),
    )
    .toBe(true);
});

test("real delayed old-binding notifications cannot unfreeze or invalidate a new binding", async ({
  page,
}) => {
  await setup(page);
  const next = { ...TEST_NAMESPACE, binding_epoch: 2 };
  await page.evaluate(
    async ({ old, next }) => {
      const w = window as unknown as Browser;
      w.runtime.activate(next);
      w.operation = w.runtime.withIdentitySwitchLock(
        next,
        async () => {
          w.entered = true;
          await new Promise<void>((resolve) => {
            w.release = resolve;
          });
        },
        async () => next,
      );
      const channel = new BroadcastChannel(`satoyama-installation-${old.installation_id}`);
      for (const [index, type] of ["unfreeze", "context-invalidated", "freeze"].entries()) {
        channel.postMessage({
          type,
          installationId: old.installation_id,
          generation: 100,
          protocol: 2,
          senderId: "delayed-old-tab",
          sequence: index + 1,
          namespace: old,
          switchId: "old-switch",
        });
      }
      channel.close();
    },
    { old: TEST_NAMESPACE, next },
  );
  await expect.poll(() => page.evaluate(() => (window as unknown as Browser).entered)).toBe(true);
  expect(await page.evaluate(() => (window as unknown as Browser).runtime.isFrozen())).toBe(true);
  await page.evaluate(async (next) => {
    const w = window as unknown as Browser;
    w.release();
    await w.operation;
    w.runtime.unfreeze(next);
  }, next);
  await expect
    .poll(() =>
      page.evaluate((next) => (window as unknown as Browser).runtime.isActiveBinding(next), next),
    )
    .toBe(true);
  expect(
    await page.evaluate(
      (old) => (window as unknown as Browser).runtime.capture(old),
      TEST_NAMESPACE,
    ),
  ).toBeNull();
});

test("another Account cannot read local photo bytes, filenames or counts; originals remain retained", async ({
  page,
}) => {
  await setup(page);
  const result = await page.evaluate(async (namespace) => {
    const w = window as unknown as Browser;
    const vault = w.installationHarness;
    const id = vault.createLocalOriginalId();
    const blob = new Blob([new Uint8Array([255, 216, 255, 217])], { type: "image/jpeg" });
    await vault.saveLocalOriginal(
      namespace,
      {
        local_id: id,
        received_via: "capture_input",
        received_at: 1,
        mime_type: blob.type,
        original_filename: "synthetic-private.jpg",
        file_last_modified: 1,
      },
      blob,
    );
    const other = {
      ...namespace,
      auth_context_id: crypto.randomUUID(),
      participant_id: crypto.randomUUID(),
      binding_id: crypto.randomUUID(),
    };
    w.runtime.activate(other);
    const rows = await vault.listLocalOriginals(other);
    const found = await vault.getLocalOriginal(other, id);
    let staleError = "";
    try {
      await vault.listLocalOriginals(namespace);
    } catch (error) {
      staleError = (error as { code: string }).code;
    }
    // Explicit test activation of the original verified binding, not adoption
    // or re-keying; establishes the binary was retained across isolation.
    w.runtime.activate(namespace);
    const retained = await vault.getLocalOriginal(namespace, id);
    return { rows, found, staleError, retainedSize: retained?.blob.size };
  }, TEST_NAMESPACE);
  expect(result).toEqual({
    rows: [],
    found: null,
    staleError: "NAMESPACE_UNAVAILABLE",
    retainedSize: 4,
  });
});
