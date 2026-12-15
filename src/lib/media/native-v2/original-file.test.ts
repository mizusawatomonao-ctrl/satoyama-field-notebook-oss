import { expect, it, vi } from "vitest";
import { copyOriginalForPage, ORIGINAL_READ_MESSAGE } from "./original-file";
import { NATIVE_MAX_BYTES } from "./contract";

it.each(["image/jpeg", "video/mp4"])(
  "copies exact %s bytes and metadata into memory without retaining a URI-backed source",
  async (type) => {
    const source = new File([new Uint8Array([0, 255, 21, 32])], "original", {
      type,
      lastModified: 123,
    });
    const copy = await copyOriginalForPage(source);
    expect(copy).not.toBe(source);
    expect(copy.name).toBe(source.name);
    expect(copy.type).toBe(type);
    expect(copy.lastModified).toBe(123);
    vi.spyOn(source, "arrayBuffer").mockRejectedValue(
      new DOMException("expired URI", "NotReadableError"),
    );
    expect([...new Uint8Array(await copy.arrayBuffer())]).toEqual([0, 255, 21, 32]);
  },
);

it("refuses unreadable or changed-size Files with Japanese guidance, never returning a saved copy", async () => {
  const source = new File(["abc"], "camera.mp4", { type: "video/mp4" });
  const read = vi
    .spyOn(source, "arrayBuffer")
    .mockRejectedValue(
      new DOMException("The requested file could not be read", "NotReadableError"),
    );
  await expect(copyOriginalForPage(source)).rejects.toThrow(ORIGINAL_READ_MESSAGE);
  read.mockResolvedValue(new ArrayBuffer(1));
  await expect(copyOriginalForPage(source)).rejects.toThrow(ORIGINAL_READ_MESSAGE);
});

it("rejects unsupported, empty and oversized inputs before allocation", async () => {
  for (const [type, size] of [
    ["text/plain", 3],
    ["image/jpeg", 0],
    ["video/mp4", NATIVE_MAX_BYTES + 1],
  ] as const) {
    const arrayBuffer = vi.fn();
    await expect(
      copyOriginalForPage({ type, size, arrayBuffer } as unknown as File),
    ).rejects.toThrow();
    expect(arrayBuffer).not.toHaveBeenCalled();
  }
});
