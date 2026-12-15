import type { Page } from "@playwright/test";

type Probe = {
  urls: string[];
  revoked: string[];
  decodes: number;
  fail: boolean;
  hold: boolean;
  release?: () => void;
};
declare global {
  interface Window {
    previewProbe: Probe;
  }
}
/** Browser instrumentation only: actual Vault, SHA, decoder and canvas stay in use. */
export async function installPreviewProbe(page: Page) {
  await page.addInitScript(() => {
    const p: Probe = { urls: [], revoked: [], decodes: 0, fail: false, hold: false };
    window.previewProbe = p;
    const create = URL.createObjectURL.bind(URL),
      revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (value) => {
      const url = create(value);
      p.urls.push(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      p.revoked.push(url);
      revoke(url);
    };
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = (async (...args: unknown[]) => {
      p.decodes++;
      if (p.fail) throw new Error("synthetic preview decode failure");
      if (p.hold) {
        p.hold = false;
        await new Promise<void>((resolve) => {
          p.release = resolve;
        });
      }
      return Reflect.apply(decode, window, args);
    }) as typeof createImageBitmap;
  });
}
export async function previewProbe(page: Page) {
  return page.evaluate(() => {
    const { urls, revoked, decodes } = window.previewProbe;
    return { urls, revoked, decodes };
  });
}
