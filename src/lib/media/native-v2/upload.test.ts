import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { uploadNativeOriginal } from "./upload";
import type { Reservation, UploadResult } from "./contract";
const bytes = Buffer.from("native video");
const r: Reservation = {
  id: randomUUID(),
  operation_id: randomUUID(),
  observation_id: randomUUID(),
  storage_bucket: "v2-media",
  storage_path: "exact-reserved-key",
  expected_size_bytes: bytes.length,
  expected_mime_type: "video/mp4",
  expected_sha256: createHash("sha256").update(bytes).digest("hex"),
  expires_at: "2099-01-01",
  state: "reserved",
};
function setup() {
  const upload = vi.fn(async () => ({ error: null }));
  const from = vi.fn(() => ({ upload }));
  return {
    upload,
    from,
    deps: {
      storage: { from } as unknown as SupabaseClient["storage"],
      reconcile: vi.fn(async (): Promise<UploadResult> => ({ status: "missing", reservation: r })),
      finalize: vi.fn(async (): Promise<UploadResult> => ({ status: "uncertain" })),
    },
  };
}
const blob = () => new Blob([bytes], { type: r.expected_mime_type });
describe("dedicated native standard upload connector", () => {
  it("keeps an expired operation and never uploads or finalizes on its missing result", async () => {
    const s = setup();
    s.deps.reconcile.mockResolvedValue({ status: "expired" });
    expect(await uploadNativeOriginal(blob(), r, s.deps)).toEqual({ status: "expired" });
    expect(s.upload).not.toHaveBeenCalled();
    expect(s.deps.finalize).not.toHaveBeenCalled();
  });
  it("always reconciles before standard upload with upsert false, then server finalization", async () => {
    const s = setup();
    await uploadNativeOriginal(blob(), r, s.deps);
    expect(s.from).toHaveBeenCalledWith("v2-media");
    expect(s.upload).toHaveBeenCalledWith(r.storage_path, expect.any(Blob), {
      contentType: "video/mp4",
      upsert: false,
      cacheControl: "0",
    });
    expect(s.deps.reconcile.mock.invocationCallOrder[0]).toBeLessThan(
      s.upload.mock.invocationCallOrder[0],
    );
    expect(s.upload.mock.invocationCallOrder[0]).toBeLessThan(
      s.deps.finalize.mock.invocationCallOrder[0],
    );
  });
  it("reuses matching originals and sends no bytes when uncertain", async () => {
    const s = setup();
    s.deps.reconcile.mockResolvedValueOnce({ status: "matched", reservation: r });
    await uploadNativeOriginal(blob(), r, s.deps);
    expect(s.upload).not.toHaveBeenCalled();
    expect(s.deps.finalize).toHaveBeenCalledTimes(1);
    s.deps.reconcile.mockResolvedValueOnce({ status: "uncertain" });
    s.deps.finalize.mockClear();
    expect(await uploadNativeOriginal(blob(), r, s.deps)).toEqual({ status: "uncertain" });
    expect(s.deps.finalize).not.toHaveBeenCalled();
  });
  it("does not infer failure from a lost upload response; never retries itself", async () => {
    const s = setup();
    s.upload.mockRejectedValueOnce(new Error("response lost"));
    await uploadNativeOriginal(blob(), r, s.deps);
    expect(s.upload).toHaveBeenCalledTimes(1);
    expect(s.deps.finalize).toHaveBeenCalledTimes(1);
  });
  it("checks the synchronous identity guard before Storage and never finalizes after freeze", async () => {
    const s = setup();
    expect(
      await uploadNativeOriginal(blob(), r, {
        ...s.deps,
        beforeUpload: () => {
          throw new Error("frozen");
        },
      }),
    ).toEqual({ status: "uncertain" });
    expect(s.upload).not.toHaveBeenCalled();
    expect(s.deps.finalize).not.toHaveBeenCalled();
  });
  it.each([
    () => new Blob([bytes], { type: "image/jpeg" }),
    () => new Blob([Buffer.alloc(bytes.length)], { type: "video/mp4" }),
    () => new Blob([bytes.subarray(1)], { type: "video/mp4" }),
  ])("refuses local size/MIME/digest mismatch before touching Storage", async (make) => {
    const s = setup();
    expect(await uploadNativeOriginal(make(), r, s.deps)).toEqual({ status: "uncertain" });
    expect(s.from).not.toHaveBeenCalled();
  });
});
