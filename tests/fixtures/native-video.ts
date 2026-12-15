import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { join } from "node:path";
import sharp from "sharp";
import { THUMBNAIL_MAX_EDGE, THUMBNAIL_WEBP_QUALITY } from "../../src/lib/media/derivatives";

/** Tiny deterministic, decodable video. No device files or external media. */
export async function nativeVideo() {
  const require = createRequire(join(process.cwd(), "package.json"));
  const script = `
    const fs=require('node:fs');
    globalThis.self={location:{href:'file:///test-video.js'}};
    (async()=>{
      const ff=await require(process.argv[1])({wasmBinary:fs.readFileSync(process.argv[2])});
      ff.setLogger(()=>{});
      const code=ff.exec('-v','error','-f','lavfi','-i','color=c=blue:s=64x48:d=0.1',
        '-threads','1','-c:v','libx264','-pix_fmt','yuv420p','sample.mp4');
      if(code!==0)process.exitCode=1;else process.stdout.write(ff.FS.readFile('sample.mp4'));
    })().catch(()=>{process.exitCode=1});`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["-e", script, require.resolve("@ffmpeg/core"), require.resolve("@ffmpeg/core/wasm")],
    { encoding: "buffer", windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 },
  );
  return stdout;
}

/** Registered fixture bytes must also pass deletion's source/derivative proof. */
export async function nativeVideoPoster(bytes: Buffer, format: "matroska" | "mov" = "matroska") {
  const require = createRequire(join(process.cwd(), "package.json"));
  const script = `
    const fs=require('node:fs');
    globalThis.self={location:{href:'file:///test-poster.js'}};
    (async()=>{
      const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);
      const ff=await require(process.argv[1])({wasmBinary:fs.readFileSync(process.argv[2])});
      ff.setLogger(()=>{});ff.FS.writeFile('video',Buffer.concat(chunks));
      const code=ff.exec('-v','error','-max_alloc','33554432','-threads','1',
        '-protocol_whitelist','file','-f',process.argv[3],'-i','video','-map','0:V:0',
        '-an','-sn','-dn','-frames:v','1','-vf',
        "scale=w='min(${THUMBNAIL_MAX_EDGE},iw)':h='min(${THUMBNAIL_MAX_EDGE},ih)':force_original_aspect_ratio=decrease",
        '-map_metadata','-1','-threads','1','-c:v','png','-f','image2','poster.png');
      if(code!==0)process.exitCode=1;else process.stdout.write(ff.FS.readFile('poster.png'));
    })().catch(()=>{process.exitCode=1});`;
  const child = promisify(execFile)(
    process.execPath,
    ["-e", script, require.resolve("@ffmpeg/core"), require.resolve("@ffmpeg/core/wasm"), format],
    { encoding: "buffer", windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 },
  );
  child.child.stdin!.end(bytes);
  const { stdout } = await child;
  return sharp(stdout)
    .rotate()
    .resize(THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: THUMBNAIL_WEBP_QUALITY })
    .toBuffer();
}
