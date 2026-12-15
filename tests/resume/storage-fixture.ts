import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

// Hosted storage_logs.appVersion read-only verified 2026-11-12 JST.
export const STORAGE_VERSION = "1.89.13";
const image =
  "public.ecr.aws/supabase/storage-api@sha256:5751f8a1536dca1eecf4b0832bd4696adc18b144ed958002b1363d9bcbffe346";
const minioHash = "eeda08f699f6592d1b868ac8bda864ae2cacdb5ee1b888663366e8c8ff566249";
const minioAsset = "minio_20250907161309.0.0_amd64.deb";
const minioImage = "r3-resume-minio:20250907";
const key = "resume-fixture-user",
  secret = "resume-fixture-password-788c";
const run = (args: string[]) => {
  try {
    return execFileSync("docker", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 240_000,
    }).trim();
  } catch {
    // docker create inherits this disposable stack's credentials. Never allow
    // child_process errors to print the complete command/environment in CI.
    throw new Error(`Isolated resume Storage fixture: docker ${args[0]} failed`);
  }
};
const inspect = (name: string) => JSON.parse(run(["inspect", name]))[0];

/** Mutates only an explicitly named disposable local project, or this CI job's
 * freshly created stack. Never infer ownership from a convenient localhost DB. */
export async function hostedEquivalentStorage() {
  if (!process.env.SUPABASE_URL) return;
  const ci = process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true";
  const project = ci ? "satoyama-field-notebook" : process.env.R3_RESUME_STORAGE_PROJECT;
  assert.ok(
    project && /^[a-z0-9-]+$/.test(project),
    "Explicit disposable R3_RESUME_STORAGE_PROJECT required",
  );
  assert.match(new URL(process.env.SUPABASE_URL).hostname, /^(localhost|127\.0\.0\.1)$/);
  assert.match(new URL(process.env.DATABASE_URL!).hostname, /^(localhost|127\.0\.0\.1)$/);
  const container = `supabase_storage_${project}`,
    minio = `r3-resume-s3-${project}`;
  const original = inspect(container);
  const env = new Map<string, string>(
    (original.Config.Env as string[]).map((v) => {
      const i = v.indexOf("=");
      return [v.slice(0, i), v.slice(i + 1)];
    }),
  );
  assert.equal(new URL(env.get("DATABASE_URL")!).hostname, `supabase_db_${project}`);
  const network = `supabase_network_${project}`;
  assert.deepEqual(Object.keys(original.NetworkSettings.Networks), [network]);
  if (original.Config.Image === image && env.get("STORAGE_BACKEND") === "s3") {
    await alignHostedIndexes();
    console.log(`[resume] Storage ${STORAGE_VERSION}, real S3 backend already provisioned`);
    return;
  }
  try {
    run(["image", "inspect", image]);
  } catch {
    run(["pull", image]);
  }
  const dir = path.resolve("test-results/r3-resume-backend");
  await mkdir(dir, { recursive: true });
  let packageBytes: Buffer;
  try {
    packageBytes = await readFile(path.join(dir, "minio.deb"));
  } catch {
    const response = await fetch(
      `https://github.com/minio/minio/releases/download/RELEASE.2025-09-07T16-13-09Z/${minioAsset}`,
      { redirect: "follow" },
    );
    assert.ok(response.ok, "Official MinIO release download failed");
    packageBytes = Buffer.from(await response.arrayBuffer());
  }
  assert.equal(createHash("sha256").update(packageBytes).digest("hex"), minioHash);
  await writeFile(path.join(dir, "minio.deb"), packageBytes);
  await writeFile(path.join(dir, "Dockerfile"), await readFile("tests/resume/minio.Dockerfile"));
  run(["build", "-q", "--label", `r3-resume.release-sha256=${minioHash}`, "-t", minioImage, dir]);
  run([
    "run",
    "-d",
    "--name",
    minio,
    "--network",
    network,
    "--label",
    "r3-resume.fixture=true",
    "-e",
    `MINIO_ROOT_USER=${key}`,
    "-e",
    `MINIO_ROOT_PASSWORD=${secret}`,
    minioImage,
    "server",
    "/data",
  ]);
  // Real S3 client against the real object store, not an HTTP stub.
  run([
    "run",
    "--rm",
    "--network",
    network,
    "--entrypoint",
    "node",
    image,
    "-e",
    `
    const {S3Client,CreateBucketCommand}=require('@aws-sdk/client-s3');
    (async()=>{for(let i=0;i<60;i++){try{const r=await fetch('http://${minio}:9000/minio/health/live');if(r.ok)break;}catch{}await new Promise(r=>setTimeout(r,250));}
    const s=new S3Client({region:'us-east-1',endpoint:'http://${minio}:9000',forcePathStyle:true,credentials:{accessKeyId:'${key}',secretAccessKey:'${secret}'}});
    await s.send(new CreateBucketCommand({Bucket:'r3-resume-originals'}));s.destroy();})().catch(()=>process.exit(1));`,
  ]);
  env.set("STORAGE_BACKEND", "s3");
  for (const prefix of ["STORAGE_S3", "GLOBAL_S3"]) {
    env.set(`${prefix}_BUCKET`, "r3-resume-originals");
    env.set(`${prefix}_ENDPOINT`, `http://${minio}:9000`);
    env.set(`${prefix}_FORCE_PATH_STYLE`, "true");
    env.set(`${prefix}_REGION`, "us-east-1");
  }
  env.set("AWS_ACCESS_KEY_ID", key);
  env.set("AWS_SECRET_ACCESS_KEY", secret);
  env.set("REGION", "us-east-1");
  run(["stop", container]);
  run(["rename", container, `${container}-pre-resume`]);
  const args = ["create", "--name", container, "--network", network, "--network-alias", "storage"];
  for (const [k, v] of env) args.push("-e", `${k}=${v}`);
  for (const [k, v] of Object.entries(original.Config.Labels ?? {}))
    args.push("--label", `${k}=${v}`);
  args.push(image, ...(original.Config.Cmd ?? []));
  run(args);
  run(["start", container]);
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${process.env.SUPABASE_URL}/storage/v1/status`, {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${process.env.SUPABASE_ANON_KEY}`,
        },
      });
      if (r.ok) break;
    } catch {}
    if (i === 79) throw new Error("Hosted-equivalent isolated Storage failed health check");
    await new Promise((r) => setTimeout(r, 250));
  }
  await alignHostedIndexes();
  assert.equal(inspect(container).Config.Image, image);
  console.log(
    `[resume] Storage ${STORAGE_VERSION} pinned digest + real S3/MinIO; Hosted C-collation index fixture; no Hosted write`,
  );
}

async function alignHostedIndexes() {
  // Hosted catalog (read-only) uses explicit C collation. CLI platform 1.72
  // differs. Align only this disposable fixture, never an application migration.
  const db = new Client({
    connectionString: process.env.RLS_M4_DATABASE_URL ?? process.env.DATABASE_URL,
  });
  await db.connect();
  try {
    for (const [name, columns, predicate] of [
      ["idx_objects_current_version", 'bucket_id,name collate "C"', "where archived_at is null"],
      ["idx_objects_null_version", 'bucket_id,name collate "C"', "where not is_versioned"],
      [
        "objects_archived_order_uq",
        'bucket_id,name collate "C",archived_at',
        "where archived_at is not null",
      ],
      [
        "objects_bucket_id_name_version_key",
        'bucket_id,name collate "C",version',
        "nulls not distinct",
      ],
    ]) {
      const row = (
        await db.query(
          "select indexdef from pg_indexes where schemaname='storage' and indexname=$1",
          [name],
        )
      ).rows[0];
      if (!row?.indexdef.includes('COLLATE "C"')) {
        await db.query(`drop index if exists storage.${name}`);
        await db.query(`create unique index ${name} on storage.objects(${columns}) ${predicate}`);
      }
    }
  } finally {
    await db.end();
  }
}
