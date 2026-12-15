import { expect, it, vi, afterEach } from "vitest";
import { chooseExportDirectory, createExportWriter } from "./export-directory";

afterEach(() => vi.unstubAllGlobals());
function directory() {
  const files = new Map<string, Blob>();
  const streams: { aborted: boolean }[] = [];
  let failWrite = false;
  let replaced = false;
  let denied = false;
  const reads: string[] = [];
  const folder = {
    getFileHandle: vi.fn(async (name: string, options?: { create?: boolean }) => {
      if (!options?.create && !files.has(name)) throw new DOMException("", "NotFoundError");
      return {
        name,
        isSameEntry: async (other: { name: string }) => !replaced && name === other.name,
        getFile: async () => {
          if (denied) throw new DOMException("", "NotAllowedError");
          reads.push(name);
          return new File([files.get(name)!], name);
        },
        createWritable: async () => {
          let pending: Blob;
          const state = { aborted: false };
          streams.push(state);
          return {
            write: async (blob: Blob) => {
              if (failWrite) throw new Error("synthetic write failure");
              pending = blob;
            },
            close: async () => {
              files.set(name, pending);
            },
            abort: async () => {
              state.aborted = true;
            },
          };
        },
      };
    }),
  };
  const parent = {
    getDirectoryHandle: vi.fn(async (_name: string, options?: { create?: boolean }) => {
      if (!options?.create) throw new DOMException("", "NotFoundError");
      return folder;
    }),
  } as unknown as FileSystemDirectoryHandle;
  return {
    parent,
    files,
    reads,
    streams,
    replace: () => {
      replaced = true;
    },
    deny: () => {
      denied = true;
    },
    fail: () => {
      failWrite = true;
    },
  };
}
it("invokes only the user directory picker and writes a new subfolder, replacing only its own manifest", async () => {
  const f = directory();
  const picker = vi.fn().mockResolvedValue(f.parent);
  vi.stubGlobal("window", { showDirectoryPicker: picker });
  expect(chooseExportDirectory()).toBeInstanceOf(Promise);
  expect(picker).toHaveBeenCalledWith({ mode: "readwrite" });
  const check = vi.fn();
  const write = await createExportWriter(f.parent, check);
  await write("manifest.json", new Blob(["pending"]), check);
  await write("photo.jpg", new Blob(["original bytes"], { type: "image/jpeg" }), check);
  await write("manifest.json", new Blob(["write closed, confirmation still pending"]), check);
  expect(await f.files.get("photo.jpg")!.text()).toBe("original bytes");
  expect(await f.files.get("manifest.json")!.text()).toContain("confirmation still pending");
  await expect(write("photo.jpg", new Blob(["replacement"]), check)).rejects.toThrow(
    "export_path_exists",
  );
  await expect(write("../outside.jpg", new Blob(), check)).rejects.toThrow("export_path_invalid");
});
it("rejects an existing folder and aborts a failed/invalidation-interrupted file without claiming completion", async () => {
  const existing = {
    getDirectoryHandle: vi.fn().mockResolvedValue({}),
  } as unknown as FileSystemDirectoryHandle;
  await expect(createExportWriter(existing, () => {})).rejects.toThrow("export_path_exists");
  const f = directory();
  const write = await createExportWriter(f.parent, () => {});
  f.fail();
  await expect(write("photo.jpg", new Blob(["bytes"]), () => {})).rejects.toThrow();
  expect(f.streams[0].aborted).toBe(true);
  expect(f.files.size).toBe(0);
  const g = directory();
  const later = await createExportWriter(g.parent, () => {});
  let checks = 0;
  await expect(
    later("photo.jpg", new Blob(["bytes"]), () => {
      if (++checks === 5) throw new Error("lost binding");
    }),
  ).rejects.toThrow();
  expect(g.streams[0].aborted).toBe(true);
  expect(g.files.size).toBe(0);
});

it("reopens only closed files and observes saved bytes, replacement and permission loss", async () => {
  const f = directory();
  const check = vi.fn();
  const write = await createExportWriter(f.parent, check);
  await expect(write.read("photo.jpg", check)).rejects.toThrow("export_not_closed");
  await write("photo.jpg", new Blob(["original"]), check);
  expect(f.reads).toEqual([]);
  f.files.set("photo.jpg", new Blob(["modified"]));
  expect(await (await write.read("photo.jpg", check)).text()).toBe("modified");
  expect(f.reads).toEqual(["photo.jpg"]);
  f.deny();
  await expect(write.read("photo.jpg", check)).rejects.toMatchObject({ name: "NotAllowedError" });
  f.replace();
  await expect(write.read("photo.jpg", check)).rejects.toThrow("export_file_replaced");
  await expect(
    write.read("photo.jpg", () => {
      throw new Error("revoked");
    }),
  ).rejects.toThrow("revoked");
});
