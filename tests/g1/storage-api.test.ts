import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, inject, it } from "vitest";
import { admin, closeDb } from "../rls/db";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";
import { bytes, client, headers, startTus } from "./capabilities";
afterAll(closeDb);

const caps = inject("g1Capabilities");
const hash = (body: Buffer) => createHash("sha256").update(body).digest("hex");
// An invisible object may intentionally return 404/400. These are accepted
// only with a live privileged existence/bytes check and positive control.
function denied(result: { error: unknown; data: unknown }) {
  expect(result.error).not.toBeNull();
  expect(result.data).toBeNull();
  const error = result.error as { status?: number; statusCode?: string };
  expect([400, 403, 404]).toContain(Number(error.statusCode ?? error.status));
}
describe.skipIf(!caps)("G1 real Auth + Storage API (never shim evidence)", () => {
  const c = caps!;
  const own = () => client(c.owner.token).storage.from("media");
  const server = () => client(process.env.SUPABASE_SERVICE_ROLE_KEY!).storage;
  const fresh = () => `${c.owner.id}/g1/${randomUUID()}.jpg`;
  async function intact() {
    const original = await server().from("media").download(c.key);
    expect(original.error).toBeNull();
    expect(hash(Buffer.from(await original.data!.arrayBuffer()))).toBe(hash(bytes));
    const rows = (
      await admin.query(
        "select name,metadata from storage.objects where bucket_id='media' and name=$1",
        [c.key],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].metadata.size)).toBe(bytes.length);
  }
  async function absent(key: string, bucket = "media") {
    expect(
      (
        await admin.query("select id from storage.objects where bucket_id=$1 and name=$2", [
          bucket,
          key,
        ])
      ).rowCount,
    ).toBe(0);
    expect((await server().from(bucket).download(key)).error).not.toBeNull();
  }
  it("hides real existing originals from owner, other and anonymous list/info/GET/HEAD/Range/sign", async () => {
    await intact();
    for (const token of [c.owner.token, c.other.token, SUPABASE_ANON_KEY]) {
      const bucket = client(token).storage.from("media");
      const list = await bucket.list(`${c.owner.id}/g1`);
      expect(list.error).toBeNull();
      expect(list.data).toEqual([]);
      denied(await bucket.info(c.key));
      denied(await bucket.download(c.key));
      denied(await bucket.createSignedUrl(c.key, 60));
      const multiple = await bucket.createSignedUrls(Array(100).fill(c.key), 60);
      expect(multiple.data?.some((row) => row.signedUrl)).not.toBe(true);
      expect(multiple.error !== null || multiple.data?.every((row) => row.error)).toBeTruthy();
      for (const method of ["GET", "HEAD"]) {
        for (const range of [false, true]) {
          const response = await fetch(
            `${SUPABASE_URL}/storage/v1/object/authenticated/media/${c.key}`,
            {
              method,
              headers: { ...headers(token), ...(range ? { range: "bytes=0-3" } : {}) },
            },
          );
          expect([400, 403, 404]).toContain(response.status);
          expect(response.headers.get("content-range")).toBeNull();
          const body = Buffer.from(await response.arrayBuffer());
          expect(body.includes(bytes.subarray(0, 8))).toBe(false);
        }
      }
    }
    await intact();
  });
  it("refuses standard upload/update/upsert, copies, moves/rename and delete without key/byte changes", async () => {
    const docKey = `${c.owner.id}/g1/control.jpg`;
    const doc = client(c.owner.token).storage.from("source-documents");
    expect((await doc.upload(docKey, bytes, { contentType: "image/jpeg" })).error).toBeNull();
    expect((await doc.update(docKey, bytes, { contentType: "image/jpeg" })).error).toBeNull();
    expect((await doc.download(docKey)).error).toBeNull();
    denied(await client(c.other.token).storage.from("source-documents").download(docKey));
    denied(
      await client(c.other.token)
        .storage.from("source-documents")
        .update(docKey, bytes, { contentType: "image/jpeg" }),
    );
    denied(
      await client(c.other.token)
        .storage.from("source-documents")
        .upload(`${c.owner.id}/g1/foreign.jpg`, bytes, { contentType: "image/jpeg" }),
    );
    for (const token of [c.owner.token, c.other.token, SUPABASE_ANON_KEY]) {
      const bucket = client(token).storage.from("media");
      const key = fresh();
      for (const upsert of [false, true]) {
        denied(await bucket.upload(key, bytes, { contentType: "image/jpeg", upsert }));
        denied(
          await bucket.upload(c.key, Buffer.from("overwrite"), {
            contentType: "image/jpeg",
            upsert,
          }),
        );
      }
      denied(await bucket.update(c.key, Buffer.from("overwrite"), { contentType: "image/jpeg" }));
      denied(await bucket.copy(c.key, key));
      denied(await bucket.move(c.key, key));
      // Both source and destination bucket restrictions (move doubles as rename).
      denied(await bucket.copy(c.key, key, { destinationBucket: "source-documents" }));
      denied(await bucket.move(c.key, key, { destinationBucket: "source-documents" }));
      const fromDoc = client(token).storage.from("source-documents");
      denied(await fromDoc.copy(docKey, key, { destinationBucket: "media" }));
      denied(await fromDoc.move(docKey, key, { destinationBucket: "media" }));
      const removed = await bucket.remove([c.key]);
      expect(removed.error !== null || removed.data?.length === 0).toBe(true);
      await absent(key);
      await absent(key, "source-documents");
      await intact();
      expect((await doc.download(docKey)).error).toBeNull();
    }
    // Healthy user JWT + live source-documents positive controls rule out outage,
    // invalid identity or a nonexistent original as the reason for media denial.
  });
  it("issues no new signed-upload capability or TUS session, including creation with data", async () => {
    for (const token of [c.owner.token, c.other.token, SUPABASE_ANON_KEY]) {
      const key = fresh();
      denied(await client(token).storage.from("media").createSignedUploadUrl(key));
      for (const body of [undefined, bytes]) {
        const response = await startTus(token, key, body);
        const text = await response.text();
        expect(response.status, text).toBe(403);
        expect(response.headers.get("location")).toBeNull();
        expect(text).toMatch(/row.level|unauthorized|access|permission/i);
      }
      await absent(key);
    }
    await intact();
  });
  it("records pre-issued download, signed-upload and partial TUS capabilities separately", async () => {
    const signed = await fetch(c.signedUrl);
    expect(signed.status).toBe(200);
    expect(hash(Buffer.from(await signed.arrayBuffer()))).toBe(hash(bytes));
    const upload = await own().uploadToSignedUrl(c.signedKey, c.uploadToken, bytes, {
      contentType: "image/jpeg",
    });
    if (upload.error) {
      expect(upload.error.message).toMatch(/row.level|unauthorized|access|permission/i);
      await absent(c.signedKey);
    } else {
      const stored = await server().from("media").download(c.signedKey);
      expect(stored.error).toBeNull();
      expect(hash(Buffer.from(await stored.data!.arrayBuffer()))).toBe(hash(bytes));
    }
    const head = await fetch(c.location, {
      method: "HEAD",
      headers: { ...headers(c.owner.token), "tus-resumable": "1.0.0" },
    });
    expect([200, 204, 403]).toContain(head.status);
    if (head.ok) expect(head.headers.get("upload-offset")).toBe("1");
    const patch = await fetch(c.location, {
      method: "PATCH",
      headers: {
        ...headers(c.owner.token),
        "tus-resumable": "1.0.0",
        "upload-offset": "1",
        "content-type": "application/offset+octet-stream",
      },
      body: bytes.subarray(1),
    });
    const patchText = await patch.text();
    expect([204, 403], patchText).toContain(patch.status);
    if (patch.ok) {
      expect(patch.headers.get("upload-offset")).toBe(String(bytes.length));
      const stored = await server().from("media").download(c.tusKey);
      expect(stored.error).toBeNull();
      expect(hash(Buffer.from(await stored.data!.arrayBuffer()))).toBe(hash(bytes));
    } else {
      expect(patchText).toMatch(/row.level|unauthorized|access|permission/i);
      await absent(c.tusKey);
    }
    console.log(
      `[g1] PRIOR capabilities: signed download=${signed.status}; signed upload=${upload.error?.message ?? "retained (bytes verified)"}; TUS HEAD=${head.status}, completion=${patch.status}. No claim of CDN/in-flight/privileged revocation.`,
    );
    await intact();
  });
  it("measures representative HTTP refusals and document controls with 403/1500 metadata rows and concurrency 4", async () => {
    for (const size of [403, 1500]) {
      const prefix = randomUUID();
      await admin.query(
        "insert into storage.objects(bucket_id,name) select 'media',$1||'/'||n||'.jpg' from generate_series(1,$2) n",
        [prefix, size],
      );
      const samples: number[] = [];
      for (let batch = 0; batch < 3; batch++) {
        await Promise.all(
          Array.from({ length: 4 }, async (_, i) => {
            const started = performance.now();
            if (i === 0) {
              expect((await own().list(`${c.owner.id}/g1`)).data).toEqual([]);
            }
            if (i === 1) denied(await own().download(c.key));
            if (i === 2) denied(await own().upload(fresh(), bytes, { contentType: "image/jpeg" }));
            if (i === 3)
              expect(
                (
                  await client(c.owner.token)
                    .storage.from("source-documents")
                    .download(`${c.owner.id}/g1/control.jpg`)
                ).error,
              ).toBeNull();
            samples.push(performance.now() - started);
          }),
        );
      }
      samples.sort((a, b) => a - b);
      console.log(
        `[g1] HTTP metadata=${size}, concurrency=4, n=${samples.length}, median=${samples[6].toFixed(1)}ms, max=${samples.at(-1)!.toFixed(1)}ms; no timeouts`,
      );
      // Metadata-only load has no backing files. Transactional removal cannot
      // delete real fixtures; API-created objects are cleaned through the API.
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("set local session_replication_role='replica'");
        await db.query("delete from storage.objects where bucket_id='media' and name like $1", [
          `${prefix}/%`,
        ]);
        await db.query("commit");
      } finally {
        await db.query("rollback");
        db.release();
      }
    }
    await intact();
  });
});
