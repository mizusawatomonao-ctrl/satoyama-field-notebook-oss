// Private local filesystem boundary shared by the operator CLI and its tests.
import { chmod, link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { canonicalManifest } from "./manifest.ts";
import { evidenceDigest, type verifyBytes } from "./byte-verification.ts";

async function safeDirectory(directory: string) {
  if (!(await lstat(directory)).isDirectory() || (await realpath(directory)) !== directory)
    throw new Error("m6_byte_unsafe_directory");
}

export async function readPrivateJson(root: string, filename: string) {
  const directory = path.join(root, ".m6-inventory");
  const resolved = path.resolve(root, filename);
  const relative = path.relative(directory, resolved);
  const segments = relative.split(path.sep);
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    segments.length > 2 ||
    path.extname(resolved) !== ".json"
  )
    throw new Error("m6_byte_unsafe_input");
  await safeDirectory(directory);
  if (segments.length === 2) await safeDirectory(path.dirname(resolved));
  const stat = await lstat(resolved);
  if (!stat.isFile() || (await realpath(resolved)) !== resolved)
    throw new Error("m6_byte_unsafe_input");
  const file = await open(resolved, "r");
  try {
    const opened = await file.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error("m6_byte_unsafe_input");
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

export async function writePrivateJson(filename: string, value: unknown) {
  const file = await open(filename, "wx", 0o600);
  try {
    await file.writeFile(canonicalManifest(value), "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function saveByteEvidence(
  root: string,
  evidence: Awaited<ReturnType<typeof verifyBytes>>,
  write = writePrivateJson,
) {
  const directory = path.join(root, ".m6-inventory");
  await safeDirectory(directory);
  await chmod(directory, 0o700);
  if (!/^[a-f0-9-]{36}$/.test(evidence.run_id)) throw new Error("m6_byte_unsafe_output");
  const output = path.join(directory, `bytes-${evidence.run_id}`);
  await mkdir(output, { mode: 0o700 }); // No recursive/reuse/overwrite.
  await safeDirectory(output);
  await write(path.join(output, "evidence.json"), evidence);
  const pending = path.join(output, ".index.pending.json");
  await write(pending, {
    kind: "m6_c_byte_evidence_index",
    format_version: 1,
    run_id: evidence.run_id,
    file: "evidence.json",
    evidence_digest_sha256: evidenceDigest(evidence),
  });
  // Publish the fully saved index atomically and exclusively. Partial writes
  // cannot leave a final index; a failed run is never a completed evidence set.
  await link(pending, path.join(output, "index.json"));
  await unlink(pending).catch(() => {});
}
