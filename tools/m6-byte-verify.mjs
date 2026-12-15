#!/usr/bin/env node
// Offline CLI only. No dotenv, DB, Storage client or credential imports.
import path from "node:path";
import { fileURLToPath } from "node:url";

async function main() {
  if (process.argv.includes("--help")) {
    console.log(
      "M6-C: pnpm --silent verify:m6-c --inventory .m6-inventory/<inventory>.json --manifests .m6-inventory/<manifest-directory> (--not-run | --synthetic .m6-inventory/<synthetic-plan>.json). Inputs: saved M6-A inventory and complete M6-B manifest set. Offline only; production Storage is unavailable in this CLI, including CI. No .env or credential fallback. Synthetic plan v1: {kind: m6_c_synthetic_streams, format_version: 1, objects: [{bucket, key, byte_length, repeat_byte}]}. Streams generate synthetic repeated bytes; no original byte files. Private evidence is saved under .m6-inventory/. MATCH requires complete size + registered SHA-256 match; UNVERIFIED includes missing expectations or incomplete reads; NOT_RUN means no fetch. Exit 0: local completion with all MATCH (or no objects); 2: input rejection or any MISMATCH/UNVERIFIED/NOT_RUN; 1: configuration/save failure. Exit 0 never means M1 readiness, approval or cutover authority. Windows POSIX modes do not guarantee private ACLs; use an already protected local directory.",
    );
    return;
  }
  // Parse before any library/credential/transport initialization. Unknown live
  // flags are always rejected, rather than consulting inherited environment.
  const args = process.argv.slice(2);
  if (
    ![5, 6].includes(args.length) ||
    args[0] !== "--inventory" ||
    args[2] !== "--manifests" ||
    !(
      (args.length === 5 && args[4] === "--not-run") ||
      (args.length === 6 && args[4] === "--synthetic")
    )
  )
    throw new Error("configuration_rejected");
  const { prepareByteVerification, verifyBytes } =
    await import("../src/lib/m6-inventory/byte-verification.ts");
  const { readPrivateJson, saveByteEvidence } =
    await import("../src/lib/m6-inventory/byte-evidence-files.ts");
  const { buildProvisionalManifests } = await import("../src/lib/m6-inventory/manifest.ts");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let plan;
  let transport;
  try {
    const inventory = await readPrivateJson(root, args[1]);
    const manifestDirectory = path.resolve(root, args[3]);
    if (path.dirname(manifestDirectory) !== path.join(root, ".m6-inventory"))
      throw new Error("unsafe_input");
    const index = await readPrivateJson(root, path.join(manifestDirectory, "index.json"));
    const files = [];
    // Derive numeric filenames from validated inventory, never caller paths.
    const count = buildProvisionalManifests(inventory).length;
    for (let n = 1; n <= count; n++)
      files.push(await readPrivateJson(root, path.join(manifestDirectory, `survey-${n}.json`)));
    plan = prepareByteVerification(inventory, index, files);
    if (args[4] === "--synthetic") {
      const synthetic = await readPrivateJson(root, args[5]);
      if (
        synthetic.kind !== "m6_c_synthetic_streams" ||
        synthetic.format_version !== 1 ||
        !Array.isArray(synthetic.objects) ||
        synthetic.objects.length !== plan.targets.length
      )
        throw new Error("synthetic_rejected");
      const objects = new Map();
      for (const object of synthetic.objects) {
        if (
          typeof object.bucket !== "string" ||
          typeof object.key !== "string" ||
          !Number.isSafeInteger(object.byte_length) ||
          object.byte_length < 0 ||
          object.byte_length > 1024 * 1024 * 1024 ||
          !Number.isInteger(object.repeat_byte) ||
          object.repeat_byte < 0 ||
          object.repeat_byte > 255
        )
          throw new Error("synthetic_rejected");
        const identity = JSON.stringify([object.bucket, object.key]);
        if (objects.has(identity)) throw new Error("synthetic_rejected");
        objects.set(identity, object);
      }
      if (!plan.targets.every((target) => objects.has(JSON.stringify([target.bucket, target.key]))))
        throw new Error("synthetic_rejected");
      transport = async (target) => {
        const object = objects.get(JSON.stringify([target.bucket, target.key]));
        let remaining = object.byte_length;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (!remaining) {
                controller.close();
                return;
              }
              const length = Math.min(remaining, 64 * 1024);
              remaining -= length;
              controller.enqueue(new Uint8Array(length).fill(object.repeat_byte));
            },
          }),
          { headers: { "content-length": String(object.byte_length) } },
        );
      };
    }
  } catch {
    console.error("M6-C input rejected. No evidence saved. Details suppressed.");
    process.exitCode = 2;
    return;
  }
  const evidence = await verifyBytes(plan, transport, transport ? { mode: "synthetic" } : {});
  await saveByteEvidence(root, evidence);
  const counts = { MATCH: 0, MISMATCH: 0, UNVERIFIED: 0, NOT_RUN: 0 };
  for (const result of evidence.results) counts[result.status]++;
  console.log(
    `M6-C private evidence saved. ${JSON.stringify(counts)} No readiness or cutover authority.`,
  );
  if (evidence.results.some((result) => result.status !== "MATCH")) process.exitCode = 2;
}

main().catch(() => {
  console.error("M6-C could not start or complete private output. Details suppressed.");
  process.exitCode = 1;
});
