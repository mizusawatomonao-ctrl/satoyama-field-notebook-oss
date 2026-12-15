#!/usr/bin/env node
// Offline operator tool: deliberately does not import pg or load environment files.
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildProvisionalManifests, canonicalManifest } from "../src/lib/m6-inventory/manifest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
  if (process.argv.includes("--help")) {
    console.log(
      "M6-B: pnpm manifest:m6-b --inventory .m6-inventory/inventory-<local-file>.json. Offline only. Private provisional manifests are saved under .m6-inventory/. No DB/Storage access; original bytes remain not_verified. Exit 2: input rejected; exit 1: configuration/output failure.",
    );
    return;
  }
  if (process.env.CI || process.argv.length !== 4 || process.argv[2] !== "--inventory")
    throw new Error("configuration_required");
  const directory = path.join(root, ".m6-inventory");
  const filename = path.resolve(root, process.argv[3]);
  // Input and output remain inside the existing Git-ignored private directory.
  if (path.dirname(filename) !== directory || path.extname(filename) !== ".json")
    throw new Error("unsafe_input");
  if (!(await lstat(directory)).isDirectory() || (await realpath(directory)) !== directory)
    throw new Error("unsafe_directory");
  if (!(await lstat(filename)).isFile() || (await realpath(filename)) !== filename)
    throw new Error("unsafe_input");
  const input = await open(filename, "r");
  let manifests;
  try {
    manifests = buildProvisionalManifests(JSON.parse(await input.readFile("utf8")));
  } catch {
    console.error("M6-B inventory rejected. No manifests saved. Details suppressed.");
    process.exitCode = 2;
    return;
  } finally {
    await input.close();
  }
  await chmod(directory, 0o700);
  const runDirectory = path.join(directory, `manifests-${randomUUID()}`);
  await mkdir(runDirectory, { mode: 0o700 });
  // The index is written last. Its absence means an incomplete local save.
  for (let index = 0; index < manifests.length; index++) {
    const output = await open(path.join(runDirectory, `survey-${index + 1}.json`), "wx", 0o600);
    try {
      await output.writeFile(canonicalManifest(manifests[index]), "utf8");
    } finally {
      await output.close();
    }
  }
  const indexFile = await open(path.join(runDirectory, "index.json"), "wx", 0o600);
  try {
    await indexFile.writeFile(
      canonicalManifest({
        kind: "m6_b_provisional_manifest_set",
        format_version: 1,
        manifests: manifests.map((item, index) => ({
          file: `survey-${index + 1}.json`,
          survey_id: item.manifest.target.survey_id,
          manifest_digest_sha256: item.manifest_digest_sha256,
        })),
        original_bytes_verification: "not_verified",
      }),
      "utf8",
    );
  } finally {
    await indexFile.close();
  }
  console.log(
    `M6-B saved ${manifests.length} provisional manifests under .m6-inventory/. Original bytes: not_verified. No readiness or cutover authority.`,
  );
}

main().catch(() => {
  console.error("M6-B could not start or complete its private output. Details suppressed.");
  process.exitCode = 1;
});
