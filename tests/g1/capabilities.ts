import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import assert from "node:assert/strict";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "../stack/config";

export const bytes = Buffer.from("G1 synthetic original; keep exact bytes.\n");
export function client(key = SUPABASE_ANON_KEY) {
  return createClient(SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
export function headers(token: string) {
  return { apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${token}` };
}
export function startTus(token: string, key: string, body?: Buffer) {
  const metadata = Object.entries({
    bucketName: "media",
    objectName: key,
    contentType: "image/jpeg",
  })
    .map(([k, v]) => `${k} ${Buffer.from(v).toString("base64")}`)
    .join(",");
  return fetch(`${SUPABASE_URL}/storage/v1/upload/resumable`, {
    method: "POST",
    headers: {
      ...headers(token),
      "tus-resumable": "1.0.0",
      "upload-length": String(bytes.length),
      "upload-metadata": metadata,
      "x-upsert": "false",
      ...(body ? { "content-type": "application/offset+octet-stream" } : {}),
    },
    body: body ? Uint8Array.from(body) : undefined,
  });
}
export async function prepareCapabilities(): Promise<Capabilities> {
  const users = [];
  for (const label of ["owner", "other"]) {
    const auth = client();
    const { data, error } = await auth.auth.signUp({
      email: `g1-${label}-${randomUUID()}@test.local`,
      password: "Passw0rd!g1-test",
    });
    assert.equal(error, null);
    assert.ok(data.user && data.session, "real local Auth session required");
    users.push({ id: data.user.id, token: data.session.access_token });
  }
  const [owner, other] = users;
  const own = client(owner.token).storage.from("media");
  const key = `${owner.id}/g1/original.jpg`;
  assert.equal((await own.upload(key, bytes, { contentType: "image/jpeg" })).error, null);
  assert.equal((await own.info(key)).error, null);
  assert.equal((await own.download(key)).error, null);
  assert.equal((await own.list(`${owner.id}/g1`)).data?.length, 1);
  const signed = await own.createSignedUrl(key, 3600);
  assert.equal(signed.error, null);
  const signedKey = `${owner.id}/g1/prior-signed-upload.jpg`;
  const upload = await own.createSignedUploadUrl(signedKey);
  assert.equal(upload.error, null);
  const tusKey = `${owner.id}/g1/prior-tus.jpg`;
  const created = await startTus(owner.token, tusKey);
  assert.equal(created.status, 201, await created.text());
  const location = new URL(created.headers.get("location")!, SUPABASE_URL).href;
  assert.equal(new URL(location).origin, new URL(SUPABASE_URL).origin);
  // A live partial transfer exists across the policy change (no mocked handle).
  const partial = await fetch(location, {
    method: "PATCH",
    headers: {
      ...headers(owner.token),
      "tus-resumable": "1.0.0",
      "upload-offset": "0",
      "content-type": "application/offset+octet-stream",
    },
    body: bytes.subarray(0, 1),
  });
  assert.equal(partial.status, 204, await partial.text());
  assert.equal(partial.headers.get("upload-offset"), "1");
  console.log(
    "[g1] pre-embargo real owner upload/list/info/download/sign/signed-upload/TUS partial succeeded",
  );
  return {
    owner,
    other,
    key,
    signedKey,
    tusKey,
    location,
    signedUrl: signed.data!.signedUrl,
    uploadToken: upload.data!.token,
  };
}
export interface Capabilities {
  owner: { id: string; token: string };
  other: { id: string; token: string };
  key: string;
  signedKey: string;
  tusKey: string;
  location: string;
  signedUrl: string;
  uploadToken: string;
}
declare module "vitest" {
  export interface ProvidedContext {
    g1Capabilities: Capabilities | null;
  }
}
