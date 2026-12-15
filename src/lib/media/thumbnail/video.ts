import "server-only";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { THUMBNAIL_MAX_EDGE } from "../derivatives";

const run = promisify(execFile);
const required = createRequire(join(process.cwd(), "package.json"));
const transcode = `
const fs = require("node:fs");
globalThis.self = { location: { href: "file:///poster-worker.js" } };
const [corePath, wasmPath, source, format, filter] = process.argv.slice(1);
(async () => {
  const ffmpeg = await require(corePath)({ wasmBinary: fs.readFileSync(wasmPath) });
  ffmpeg.setLogger(() => {});
  ffmpeg.FS.writeFile("video", fs.readFileSync(source));
  const result = ffmpeg.exec(
    "-v", "error", "-max_alloc", "33554432", "-threads", "1",
    "-protocol_whitelist", "file", "-f", format, "-i", "video",
    "-map", "0:V:0", "-an", "-sn", "-dn", "-frames:v", "1",
    "-vf", filter, "-map_metadata", "-1", "-threads", "1",
    "-c:v", "png", "-f", "image2", "poster.png"
  );
  if (result !== 0) process.exitCode = 1;
  else process.stdout.write(ffmpeg.FS.readFile("poster.png"));
})().catch(() => { process.exitCode = 1; });
`;

/** Demux only the verified bytes in the WASM virtual filesystem, with a bounded child lifetime. */
export async function extractVideoFrame(bytes: Buffer, mime: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const folder = await mkdtemp(join(tmpdir(), "satoyama-poster-"));
  try {
    const source = join(folder, "video");
    await writeFile(source, bytes, { signal, mode: 0o600 });
    const filter = `scale=w='min(${THUMBNAIL_MAX_EDGE},iw)':h='min(${THUMBNAIL_MAX_EDGE},ih)':force_original_aspect_ratio=decrease`;
    const { stdout } = await run(
      process.execPath,
      [
        "-e",
        transcode,
        required.resolve("@ffmpeg/core"),
        required.resolve("@ffmpeg/core/wasm"),
        source,
        mime === "video/webm" ? "matroska" : "mov",
        filter,
      ],
      {
        signal,
        timeout: 12_000,
        killSignal: "SIGKILL",
        maxBuffer: 2 * 1024 * 1024,
        encoding: "buffer",
        env: { NODE_ENV: "production" },
      },
    );
    return stdout;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
