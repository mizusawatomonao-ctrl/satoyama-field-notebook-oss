"use client";

export type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
};
/** Call directly in the click handler, before any await (transient user activation). */
export function chooseExportDirectory() {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) throw new Error("directory_picker_unavailable");
  return picker.call(window, { mode: "readwrite" });
}
async function requireAbsent(parent: FileSystemDirectoryHandle, name: string, directory: boolean) {
  try {
    if (directory) await parent.getDirectoryHandle(name);
    else await parent.getFileHandle(name);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return;
    throw error;
  }
  throw new Error("export_path_exists");
}
/** A fresh random subfolder; never overwrite a pre-existing export or original. */
export async function createExportWriter(parent: FileSystemDirectoryHandle, check: () => void) {
  check();
  const name = `satoyama-originals-${crypto.randomUUID()}`;
  await requireAbsent(parent, name, true);
  check();
  const folder = await parent.getDirectoryHandle(name, { create: true });
  check();
  const closedFiles = new Map<string, FileSystemFileHandle>();
  const write = async (
    filename: string,
    data: Blob | ((sink: (chunk: Uint8Array<ArrayBuffer>) => Promise<void>) => Promise<void>),
    current: () => void,
  ) => {
    current();
    if (!/^[a-zA-Z0-9_.-]+$/.test(filename)) throw new Error("export_path_invalid");
    if (filename !== "manifest.json" || !closedFiles.has(filename))
      await requireAbsent(folder, filename, false);
    current();
    const handle = await folder.getFileHandle(filename, { create: true });
    current();
    const stream = await handle.createWritable();
    try {
      current();
      if (data instanceof Blob) await stream.write(data);
      else await data((chunk) => stream.write(chunk));
      current();
      await stream.close();
      closedFiles.set(filename, handle);
      current();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  };
  async function read(filename: string, current: () => void) {
    current();
    const closed = closedFiles.get(filename);
    if (!closed) throw new Error("export_not_closed");
    const handle = await folder.getFileHandle(filename);
    if (!(await handle.isSameEntry(closed))) throw new Error("export_file_replaced");
    current();
    const file = await handle.getFile();
    current();
    return file;
  }
  return Object.assign(write, {
    directoryName: name,
    read,
    hasClosed: (filename: string) => closedFiles.has(filename),
  });
}
