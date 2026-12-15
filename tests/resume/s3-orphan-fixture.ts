import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const image =
  "public.ecr.aws/supabase/storage-api@sha256:5751f8a1536dca1eecf4b0832bd4696adc18b144ed958002b1363d9bcbffe346";
const docker = (args: string[]) => {
  try {
    return execFileSync("docker", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }).trim();
  } catch {
    throw new Error(`Isolated orphan fixture: docker ${args[0]} failed`);
  }
};

/** Crash ONLY the explicitly provisioned disposable Storage process. S3 and
 * PostgreSQL stay alive, so this exercises a real non-atomic partial failure. */
export function orphanCrashFixture() {
  const ci = process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true";
  const project = ci ? "satoyama-field-notebook" : process.env.R3_RESUME_STORAGE_PROJECT;
  assert.ok(project && /^[a-z0-9-]+$/.test(project));
  const container = `supabase_storage_${project}`,
    network = `supabase_network_${project}`;
  const inspected = JSON.parse(docker(["inspect", container]))[0];
  assert.equal(inspected.Config.Image, image);
  assert.deepEqual(Object.keys(inspected.NetworkSettings.Networks), [network]);
  const env = new Map<string, string>(
    (inspected.Config.Env as string[]).map((value) => {
      const i = value.indexOf("=");
      return [value.slice(0, i), value.slice(i + 1)];
    }),
  );
  assert.equal(env.get("STORAGE_BACKEND"), "s3");
  assert.equal(new URL(env.get("DATABASE_URL")!).hostname, `supabase_db_${project}`);
  assert.equal(new URL(env.get("STORAGE_S3_ENDPOINT")!).hostname, `r3-resume-s3-${project}`);
  assert.match(new URL(process.env.SUPABASE_URL!).hostname, /^(localhost|127\.0\.0\.1)$/);

  return {
    kill() {
      docker(["kill", container]);
    },
    async restart() {
      docker(["start", container]);
      for (let i = 0; i < 120; i++) {
        try {
          const response = await fetch(`${process.env.SUPABASE_URL}/storage/v1/status`, {
            headers: {
              apikey: process.env.SUPABASE_ANON_KEY!,
              Authorization: `Bearer ${process.env.SUPABASE_ANON_KEY}`,
            },
          });
          if (response.ok) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error("Isolated Storage failed to recover after fixture crash");
    },
    snapshot(storagePath: string): Array<{ key: string; size: number; sha256: string }> {
      const args = ["run", "--rm", "--network", network, "--entrypoint", "node"];
      for (const key of [
        "STORAGE_S3_ENDPOINT",
        "STORAGE_S3_BUCKET",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "TENANT_ID",
      ]) {
        assert.ok(env.get(key), `Missing disposable S3 setting ${key}`);
        args.push("-e", `${key}=${env.get(key)}`);
      }
      args.push(
        image,
        "-e",
        `const {S3Client,ListObjectsV2Command,GetObjectCommand,GetBucketVersioningCommand}=require('@aws-sdk/client-s3');
const {createHash}=require('node:crypto');
(async()=>{const s=new S3Client({region:'us-east-1',endpoint:process.env.STORAGE_S3_ENDPOINT,forcePathStyle:true,
credentials:{accessKeyId:process.env.AWS_ACCESS_KEY_ID,secretAccessKey:process.env.AWS_SECRET_ACCESS_KEY}});
try{const Bucket=process.env.STORAGE_S3_BUCKET,Prefix=process.env.TENANT_ID+'/v2-media/'+process.argv[1];
if((await s.send(new GetBucketVersioningCommand({Bucket}))).Status!==undefined)throw new Error('Fixture must not depend on S3 bucket versioning');
const listed=await s.send(new ListObjectsV2Command({Bucket,Prefix}));
if(listed.IsTruncated)throw new Error('Unexpected fixture object count');
const rows=[];for(const object of listed.Contents??[]){
const r=await s.send(new GetObjectCommand({Bucket,Key:object.Key}));
const bytes=await r.Body.transformToByteArray();
rows.push({key:object.Key,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
console.log(JSON.stringify(rows.sort((a,b)=>a.key.localeCompare(b.key))));}finally{s.destroy();}})().catch(()=>process.exit(1));`,
        storagePath,
      );
      return JSON.parse(docker(args));
    },
  };
}
