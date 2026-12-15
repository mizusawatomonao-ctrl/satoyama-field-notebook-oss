import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildJpeg } from "../../../../tests/fixtures/jpeg-exif";
import {
  checkedLocalExport,
  checkExternalBytes,
  discoverExternalFiles,
  discoverServerReadbacks,
  exportName,
  hashBytes,
  individualLimit,
  makeManifest,
  manifestTargets,
  pairExternalFiles,
  preparationHolds,
  readBack,
  safeWebp,
} from "./browser";
import type { CustodyRow } from "./contract";

const original = Uint8Array.from([1, 2, 3, 4]);
const digest = createHash("sha256").update(original).digest("hex");
const source: CustodyRow = {
  id: randomUUID(),
  survey: randomUUID(),
  observation: randomUUID(),
  label: null,
  observedAt: "2026-12-01T00:00:00Z",
  lineage: "native",
  availability: "catalog_present",
  mime: "image/jpeg",
  size: original.length,
  name: "same.jpg",
  sha256: digest,
  derivatives: [],
  holds: [],
  metadata: {
    source: "stored",
    extractor: "client/exifreader",
    version: "4.44.1",
    recordedAt: "2026-12-01T00:00:00Z",
    datetime: null,
    offset: null,
    subsec: null,
    latitude: null,
    longitude: null,
    altitude: null,
    make: null,
    model: null,
    lens: null,
    width: null,
    height: null,
    orientation: null,
  },
};
const current = () => {};

describe("owner original custody", () => {
  it("recovers a bounded device export when only the Blob stream fails", async () => {
    const blob = new Blob([original], { type: "image/jpeg" });
    vi.spyOn(blob, "stream").mockReturnValue(
      new ReadableStream({
        start(controller) {
          controller.error(new DOMException("Synthetic stream failure", "NotReadableError"));
        },
      }),
    );
    const read = vi.spyOn(blob, "arrayBuffer");
    await expect(checkExternalBytes(blob, original.length, digest, current)).resolves.toBe(
      "read_failed",
    );
    const verified = await checkedLocalExport(blob, original.length, digest, current);
    const file = new File([verified], "original.jpg", { type: verified.type });
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(original);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(
      checkedLocalExport(blob, original.length, "0".repeat(64), current),
    ).rejects.toThrow("mismatch");
    read.mockImplementationOnce(async () => {
      throw new Error("unreadable source");
    });
    await expect(checkedLocalExport(blob, original.length, digest, current)).rejects.toThrow(
      "unreadable source",
    );

    const wrong = new Blob(["same"], { type: "image/jpeg" });
    const wrongRead = vi.spyOn(wrong, "arrayBuffer");
    await expect(checkedLocalExport(wrong, original.length, digest, current)).rejects.toThrow(
      "mismatch",
    );
    expect(wrongRead).not.toHaveBeenCalled();

    const large = new Blob();
    vi.spyOn(large, "size", "get").mockReturnValue(individualLimit + 1);
    vi.spyOn(large, "stream").mockImplementation(() => {
      throw new Error("unreadable");
    });
    const allocate = vi.spyOn(large, "arrayBuffer");
    await expect(checkedLocalExport(large, large.size, digest, current)).rejects.toThrow(
      "read_failed",
    );
    expect(allocate).not.toHaveBeenCalled();
  });

  it("streams 128 MiB with backpressure and refuses partial or revoked bytes", async () => {
    const chunk = new Uint8Array(4 * 1024 * 1024);
    let remaining = 32;
    const hash = createHash("sha256");
    for (let n = 0; n < remaining; n++) hash.update(chunk);
    let active = 0;
    let max = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining-- > 0) controller.enqueue(chunk);
        else controller.close();
      },
    });
    expect(
      await hashBytes(stream, 32 * chunk.length, current, async (bytes) => {
        active += bytes.length;
        max = Math.max(max, active);
        await Promise.resolve();
        active -= bytes.length;
      }),
    ).toBe(hash.digest("hex"));
    expect(max).toBe(chunk.length);
    await expect(hashBytes(new Blob([original]).stream(), 5, current)).rejects.toThrow(
      "size_mismatch",
    );
    const revoked = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error("revoked");
      });
    const write = vi.fn();
    await expect(hashBytes(new Blob([original]).stream(), 4, revoked, write)).rejects.toThrow(
      "revoked",
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("reads actual external bytes and distinguishes missing location, missing digest and failed storage reads", async () => {
    const correct = new File([original], source.name!);
    expect(await readBack(source, correct, "SSD", current)).toMatchObject({
      state: "match",
      sha256: digest,
      location: "SSD",
      metadataState: "failed",
    });
    expect(await readBack(source, new File(["same"], source.name!), "SSD", current)).toEqual({
      state: "mismatch",
    });
    expect(await readBack(source, correct, " ", current)).toEqual({ state: "location_unknown" });
    expect(await readBack({ ...source, sha256: null }, correct, "SSD", current)).toEqual({
      state: "sha_missing",
    });
    expect(await readBack(source, undefined, "SSD", current)).toEqual({ state: "recheck" });
    const unreadable = new File([original], source.name!);
    vi.spyOn(unreadable, "stream").mockImplementation(
      () =>
        new ReadableStream({
          start(controller) {
            controller.error(new Error("unreadable"));
          },
        }),
    );
    expect(await readBack(source, unreadable, "SSD", current)).toEqual({ state: "read_failed" });
  });

  it("discovers renamed bytes once, rejects same-name bytes and holds multiple identities", async () => {
    const target = { ...source, exportName: exportName(source) };
    const otherId = randomUUID();
    const other = {
      ...target,
      id: otherId,
      exportName: otherId + ".jpg",
      name: "other.jpg",
      sha256: "0".repeat(64),
    };
    const missing = { ...target, id: randomUUID(), sha256: null, name: "missing.jpg" };
    const renamed = new File([original], "renamed.jpg");
    const wrong = new File(["same"], other.name);
    const unrelated = new File(["other size"], "elsewhere.jpg");
    const streams = [renamed, wrong, unrelated].map((file) => vi.spyOn(file, "stream"));
    const found = await discoverExternalFiles(
      [target, other, missing],
      [renamed, wrong, unrelated],
      current,
      () => {},
    );
    expect(found.get(target.id)).toEqual({ state: "match", file: renamed, sha256: digest });
    expect(found.get(other.id)).toEqual({ state: "mismatch" });
    expect(found.get(missing.id)).toEqual({ state: "recheck" });
    expect(streams.map((stream) => stream.mock.calls.length)).toEqual([1, 1, 0]);

    const duplicate = { ...target, id: randomUUID() };
    const held = await discoverExternalFiles([duplicate, target], [renamed], current, () => {});
    expect([...held.values()]).toEqual([{ state: "ambiguous" }, { state: "ambiguous" }]);
    streams[0].mockClear();
    const sameMedia = await discoverExternalFiles(
      [duplicate, target].map((row) => ({ ...row, correspondence: source.id })),
      [renamed],
      current,
      () => {},
    );
    expect([...sameMedia.values()].map(({ state }) => state)).toEqual(["match", "match"]);
    expect(streams[0]).toHaveBeenCalledTimes(1);
    expect(
      (await discoverExternalFiles([target], [renamed], current, () => {})).get(target.id)?.state,
    ).toBe("match");
  });

  it("uses the same streamed bytes for discovery and metadata", async () => {
    const file = new File([original], "renamed.jpg");
    const read = vi.spyOn(file, "stream");
    const secondRead = vi
      .spyOn(file, "arrayBuffer")
      .mockRejectedValue(new Error("not the verified snapshot"));
    const { proofs } = await discoverServerReadbacks([source], [file], "SSD", current, () => {});
    expect(proofs.get(source.id)).toMatchObject({
      state: "match",
      file: "renamed.jpg",
      sha256: digest,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(secondRead).not.toHaveBeenCalled();
  });

  it("processes files sequentially, holds a failed read and stops at cancellation", async () => {
    const target = { ...source, exportName: exportName(source) };
    const otherId = randomUUID();
    const other = {
      ...target,
      id: otherId,
      exportName: otherId + ".jpg",
      sha256: "0".repeat(64),
      name: "other.jpg",
    };
    const bad = new File([original], other.name);
    const good = new File([original], "renamed.jpg");
    vi.spyOn(bad, "stream").mockImplementation(
      () =>
        new ReadableStream({
          start(controller) {
            controller.error(new Error("read failed"));
          },
        }),
    );
    const stream = vi.spyOn(good, "stream");
    const progress = vi.fn();
    const result = await discoverExternalFiles([target, other], [bad, good], current, progress);
    expect(result.get(other.id)?.state).toBe("read_failed");
    expect(result.get(target.id)?.state).toBe("match");
    expect(progress.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);
    stream.mockClear();
    let cancelled = false;
    await expect(
      discoverExternalFiles(
        [target],
        [bad, good],
        () => {
          if (cancelled) throw new Error("cancelled");
        },
        () => {
          cancelled = true;
        },
      ),
    ).rejects.toThrow("cancelled");
    expect(stream).not.toHaveBeenCalled();
  });

  it("keeps equal SHA records distinct and only uses a matching current manifest to select IDs", async () => {
    const another = { ...source, id: randomUUID() };
    const first = new File([original], exportName(source));
    const plain = new File([original], "same.jpg");
    expect([
      ...pairExternalFiles(
        [source, another].map((row) => ({ ...row, exportName: exportName(row) })),
        [plain],
      ).values(),
    ]).toEqual([undefined, undefined]);
    expect([
      ...pairExternalFiles(
        [source, { ...another, name: first.name }].map((row) => ({
          ...row,
          exportName: exportName(row),
        })),
        [first],
      ).values(),
    ]).toEqual([first, undefined]);
    const report = makeManifest([source, another], { [source.id]: { transfer: "written" } });
    expect(report.files[0].preparationHolds).toContain("external");
    const file = new File([JSON.stringify(report)], "manifest.json");
    expect(await manifestTargets(file, [source, another])).toEqual([source.id, another.id]);
    await expect(
      manifestTargets(file, [{ ...source, observation: randomUUID() }, another]),
    ).rejects.toThrow();
    expect(
      preparationHolds(
        { ...source, holds: ["reference", "operation"] },
        { responsibilityChecked: true },
      ),
    ).toEqual(expect.arrayContaining(["reference", "operation", "external", "derivative"]));
  });

  it("holds ambiguous stored rows and recovers a verified absence of EXIF from the original", async () => {
    const jpeg = new Uint8Array(buildJpeg(null));
    const row = {
      ...source,
      size: jpeg.length,
      sha256: createHash("sha256").update(jpeg).digest("hex"),
      derivatives: ["preview"] as const,
    };
    const candidate: CustodyRow = { ...row, derivatives: [...row.derivatives] };
    const preparation = {
      responsibilityChecked: true,
      derivative: {
        kind: "preview" as const,
        version: 1 as const,
        sha256: digest,
        checkedAt: source.observedAt,
      },
    };
    expect(preparationHolds(candidate, preparation)).toContain("metadata");
    expect(makeManifest([candidate], {}).files[0].metadataState).toBe("unknown");
    const readback = await readBack(candidate, new File([jpeg], "no-exif.jpg"), "SSD", current);
    expect(readback).toMatchObject({
      state: "match",
      metadataState: "no_exif",
      metadata: { source: "external_readback", datetime: null, width: 1, height: 1 },
    });
    expect(preparationHolds(candidate, { ...preparation, readback })).toEqual([]);
    expect(
      makeManifest([candidate], { [candidate.id]: { ...preparation, readback } }).files[0]
        .metadataState,
    ).toBe("no_exif");
    expect(
      preparationHolds(
        { ...source, derivatives: ["preview"] },
        {
          ...preparation,
          readback: await readBack(source, new File([original], "broken.jpg"), "SSD", current),
        },
      ),
    ).toEqual(["metadata"]);
  });

  it("reuses a recognized stored extraction and keeps partial evidence on hold", async () => {
    const jpeg = new Uint8Array(buildJpeg({ dateTimeOriginal: "2026:10:22 10:20:30" }));
    const file = new File([jpeg], "camera.jpg");
    const inspect = vi.spyOn(file, "arrayBuffer");
    const row = {
      ...source,
      size: file.size,
      sha256: createHash("sha256").update(jpeg).digest("hex"),
      metadata: { ...source.metadata!, width: 1, height: 1, datetime: "2026:10:22 10:20:30" },
    };
    expect(await readBack(row, file, "SSD", current)).toMatchObject({
      state: "match",
      metadataState: "stored",
    });
    expect(inspect).not.toHaveBeenCalled();
    const partial = { ...row, metadata: { ...row.metadata, height: null } };
    expect(preparationHolds(partial, undefined)).toContain("metadata");
    expect(await readBack(partial, file, "SSD", current)).toMatchObject({
      state: "match",
      metadataState: "extracted",
      metadata: { width: 1, height: 1, datetime: row.metadata.datetime },
    });
  });

  it("rejects metadata, invalid containers and dimensions outside the derivative profile", () => {
    const bytes = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQqGYUr/+BiOh/AAA=", "base64");
    expect(safeWebp(bytes, 480)).toBe(true);
    expect(safeWebp(bytes, 0)).toBe(false);
    const changed = Buffer.concat([bytes, Buffer.from([69, 88, 73, 70, 2, 0, 0, 0, 65, 65])]);
    changed.writeUInt32LE(changed.length - 8, 4);
    expect(safeWebp(changed, 480)).toBe(false);
    expect(safeWebp(bytes.subarray(0, bytes.length - 1), 480)).toBe(false);
  });
});
