import type { Page } from "@playwright/test";
declare global {
  interface Window {
    bulkDirectoryProbe: {
      files: Record<string, number[]>;
      writes: number;
      reads: string[];
      rewriteOnRead?: "manifest" | "original";
      active: number;
      peak: number;
      failAt: number;
      holdAt: number;
      release?: () => void;
    };
  }
}
/** OS boundary only; the React form, Vault, SHA and original Blobs are real browser operations. */
export async function installBulkDirectoryProbe(page: Page) {
  await page.evaluate(() => {
    const p = {
      files: {},
      writes: 0,
      reads: [],
      active: 0,
      peak: 0,
      failAt: 0,
      holdAt: 0,
    } as Window["bulkDirectoryProbe"];
    window.bulkDirectoryProbe = p;
    const folders = new Set<string>();
    Object.assign(window, {
      showDirectoryPicker: async () => ({
        getDirectoryHandle: async (folder: string, options?: { create?: boolean }) => {
          if (!folders.has(folder) && !options?.create) throw new DOMException("", "NotFoundError");
          folders.add(folder);
          return {
            getFileHandle: async (name: string, options?: { create?: boolean }) => {
              const key = `${folder}/${name}`;
              if (!p.files[key] && !options?.create) throw new DOMException("", "NotFoundError");
              return {
                name: key,
                isSameEntry: async (earlier: { name: string }) => earlier.name === key,
                getFile: async () => {
                  p.reads.push(name);
                  const manifest = /\.json$/.test(name);
                  const bytes = new Uint8Array(p.files[key]);
                  if (p.rewriteOnRead === (manifest ? "manifest" : "original")) bytes[0] ^= 1;
                  return new File([bytes], name);
                },
                createWritable: async () => {
                  p.peak = Math.max(p.peak, ++p.active);
                  const bytes: number[] = [];
                  return {
                    write: async (blob: Blob | Uint8Array<ArrayBuffer>) => {
                      p.writes++;
                      if (p.writes === p.failAt) throw new Error("synthetic destination failure");
                      if (p.writes === p.holdAt)
                        await new Promise<void>((resolve) => {
                          p.release = resolve;
                        });
                      for (const byte of blob instanceof Blob
                        ? new Uint8Array(await blob.arrayBuffer())
                        : blob)
                        bytes.push(byte);
                    },
                    close: async () => {
                      p.files[key] = bytes;
                      p.active--;
                    },
                    abort: async () => {
                      p.active--;
                    },
                  };
                },
              };
            },
          };
        },
      }),
    });
  });
}
