import { readFileSync } from "node:fs";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { Client, Pool } from "pg";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { m6ApprovalFixture } from "../fixtures/m6-approval";
import { dedicatedDeliveryCaller } from "../fixtures/m4b-server";
import { searchOwnObservations } from "../../src/lib/field/owner-observation-search";
import { getObservationRoute } from "../../src/lib/field/session-route-access";
import { getSessionEntryPlaceCatalog } from "../../src/lib/field/session-place";
import { deliver } from "../../src/lib/media/delivery/protocol";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { registerDelivery } from "../../src/lib/media/delivery/control";
import { createStoragePreparer } from "../../src/lib/media/delivery/storage";
import { createUploadIdentityVerifier } from "../../src/lib/media/native-v2/identity";
import { createOwnerObservationDeleteServer } from "../../src/lib/test-delete/observation-server";
import { createTestDeleteDb } from "../../src/lib/test-delete/server";
import {
  observationListRequest,
  parseObservationMedia,
} from "../../src/lib/media/observation-list-contract";
import type { Database } from "../../src/lib/supabase/database.types";
import { createLocalM6AtomicWriter } from "../../src/lib/m6-cutover/atomic-writer";
import { createM6ApprovalIntake } from "../../src/lib/m6-cutover/approval-intake";
import { createLocalM6M7Transition } from "../../src/lib/m6-cutover/local-transition";
import type { SyntheticDerivativeExpectation } from "../../src/lib/m6-cutover/local-transition";
import { collectInventory, buildInventory } from "../../src/lib/m6-inventory/inventory";
import { buildProvisionalManifests } from "../../src/lib/m6-inventory/manifest";
import {
  manifestIndex,
  prepareByteVerification,
  verifyBytes,
  createLocalStorageTransport,
} from "../../src/lib/m6-inventory/byte-verification";

type Runtime = {
  projectUrl: string;
  publishableKey: string;
  serviceKey: string;
  adminUrl: string;
  writerUrl: string;
};
const runtimeFile = process.env.M6_M7_RUNTIME_FILE;
if (process.env.CI && !runtimeFile) throw new Error("M6_M7_RUNTIME_FILE is required in CI");
const runtime: Runtime | undefined = runtimeFile
  ? JSON.parse(readFileSync(runtimeFile, "utf8"))
  : undefined;
if (
  runtime &&
  (!["127.0.0.1", "localhost"].includes(new URL(runtime.projectUrl).hostname) ||
    new URL(runtime.adminUrl).hostname !== "127.0.0.1" ||
    new URL(runtime.adminUrl).port !== new URL(runtime.writerUrl).port)
)
  throw new Error("isolated local M6/M7 runtime required");
const admin = runtime ? new Pool({ connectionString: runtime.adminUrl }) : undefined;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfwAAAAASUVORK5CYII=",
  "base64",
);
// Generated once with the already-installed sharp, lossless 1x1 RGBA; decoded
// as WebP before embedding. No external service, real photograph or new runtime.
const webp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQqGYUr/+BiOh/AAA=", "base64");
let fixture: Awaited<ReturnType<typeof m6ApprovalFixture>>;
let ownerToken: string, viewerToken: string, viewerId: string, viewerParticipant: string;
let approve: ReturnType<typeof createLocalM6AtomicWriter>,
  transition: ReturnType<typeof createLocalM6M7Transition>;
let before: Record<string, unknown[]>;
let expectedReadiness = 1;
const phaseId = { seal: randomUUID(), cutover: randomUUID() };
const scienceTables = [
  "surveys",
  "observations",
  "media_assets",
  "media_derivatives",
  "media_metadata_extractions",
  "observation_survey_change_events",
  "observation_time_change_events",
  "place_change_events",
  "survey_time_change_events",
  "v1_archive_state_events",
];
async function snapshot() {
  const result: Record<string, unknown[]> = {};
  for (const table of scienceTables)
    result[table] = (
      await admin!.query(`select to_jsonb(t) row from public.${table} t order by to_jsonb(t)::text`)
    ).rows.map((r) => r.row);
  return result;
}
function serviceHeaders() {
  return { apikey: runtime!.publishableKey, Authorization: `Bearer ${runtime!.serviceKey}` };
}
async function createAccount(label: string) {
  const email = `m6m7-${label}-${randomUUID()}@test.local`,
    password = randomBytes(20).toString("hex");
  const response = await fetch(`${runtime!.projectUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: { ...serviceHeaders(), "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      user_metadata: { display_name: `synthetic ${label}` },
    }),
  });
  if (!response.ok) throw new Error(`synthetic Account creation failed ${response.status}`);
  const user = await response.json();
  const login = await fetch(`${runtime!.projectUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: runtime!.publishableKey, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!login.ok) throw new Error(`synthetic sign-in failed ${login.status}`);
  const token = await login.json();
  return { id: user.id as string, token: token.access_token as string };
}
function request(phase?: "seal" | "cutover", target = fixture.target, token = ownerToken) {
  return new Request(`${runtime!.projectUrl}/unused-local-operation`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-installation-id": fixture.context.installation_id,
      "x-auth-context-id": fixture.context.auth_context_id,
    },
    body: JSON.stringify(phase ? { phase, request_id: phaseId[phase], approval: target } : target),
  });
}
const signal = () => AbortSignal.timeout(30000);
async function rpc(token: string, name: string, body: unknown) {
  return fetch(`${runtime!.projectUrl}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: runtime!.publishableKey,
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
async function originalBytes() {
  const rows = (
    await admin!.query(
      "select storage_path,checksum_sha256,file_size_bytes from public.media_assets order by id",
    )
  ).rows;
  for (const row of rows) {
    const key = String(row.storage_path).split("/").map(encodeURIComponent).join("/");
    const response = await fetch(
      `${runtime!.projectUrl}/storage/v1/object/authenticated/media/${key}`,
      { headers: serviceHeaders() },
    );
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes).toEqual(png);
    expect(bytes.length).toBe(Number(row.file_size_bytes));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(row.checksum_sha256);
  }
  const derivative = fixture.derivativeExpectation!;
  const path = derivative.key.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(
    `${runtime!.projectUrl}/storage/v1/object/authenticated/media/${path}`,
    { headers: serviceHeaders() },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/webp");
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(bytes).toEqual(webp);
  expect(bytes.length).toBe(derivative.expected_byte_size);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(derivative.expected_sha256);
}
function localTransition(expectations: SyntheticDerivativeExpectation[] = []) {
  return createLocalM6M7Transition({
    projectUrl: runtime!.projectUrl,
    publishableKey: runtime!.publishableKey,
    storageReadCredential: runtime!.serviceKey,
    connectionString: runtime!.writerUrl,
    material: fixture.material,
    isolatedSupabaseDatabase: true,
    syntheticDerivativeExpectations: expectations,
  });
}
async function preservationCounts() {
  return (
    await admin!.query(`select
    (select count(*)::int from private.protected_media_objects) objects,
    (select count(*)::int from private.protected_media_object_keys) keys,
    (select count(*)::int from private.media_creator_attributions) attributions`)
  ).rows[0];
}
async function protectedDerivative() {
  return (
    await admin!.query(`select po.id,po.media_asset_id,po.object_class,po.derivative_kind,
    po.profile_version,k.storage_bucket,k.storage_path
    from private.protected_media_objects po join private.protected_media_object_keys k
    on k.protected_media_object_id=po.id where po.object_class='derivative'`)
  ).rows;
}
async function counts() {
  return (
    await admin!.query(`select
  (select count(*)::int from private.cutover_readiness_artifacts) readiness,
  (select count(*)::int from private.media_storage_seals) seals,
  (select count(*)::int from private.legacy_survey_cutover_completions) completions,
  (select count(*)::int from private.m6_transition_gate) gates`)
  ).rows[0];
}

describe.skipIf(!runtime)("real local Auth/Storage -> selected Survey seal -> M7", () => {
  beforeAll(async () => {
    expect((await admin!.query("select count(*)::int n from public.surveys")).rows[0].n).toBe(0);
    const owner = await createAccount("owner"),
      grantor = await createAccount("grantor"),
      viewer = await createAccount("viewer");
    ownerToken = owner.token;
    viewerToken = viewer.token;
    viewerId = viewer.id;
    const db = await admin!.connect();
    try {
      fixture = await m6ApprovalFixture(db, {
        accounts: { owner: owner.id, grantor: grantor.id },
        originals: [png, png, png, png],
        derivative: { bytes: webp, width: 1, height: 1 },
        textOnlyArchive: true,
        emptyDisposalObservations: 3,
        storageKey: (owner, id) => `${owner}/synthetic-originals/${id}.png`,
        upload: async (key, bytes, mimeType) => {
          const path = key.split("/").map(encodeURIComponent).join("/");
          const response = await fetch(`${runtime!.projectUrl}/storage/v1/object/media/${path}`, {
            method: "POST",
            headers: { ...serviceHeaders(), "content-type": mimeType, "x-upsert": "false" },
            body: new Uint8Array(bytes),
          });
          if (!response.ok) throw new Error(`dummy image upload failed ${response.status}`);
        },
      });
    } finally {
      db.release();
    }
    viewerParticipant = (
      await admin!.query("select id from public.participants where legacy_profile_id=$1", [
        viewerId,
      ])
    ).rows[0].id;
    approve = createLocalM6AtomicWriter({
      projectUrl: runtime!.projectUrl,
      publishableKey: runtime!.publishableKey,
      connectionString: runtime!.writerUrl,
      material: fixture.material,
      isolatedSupabaseDatabase: true,
    });
    transition = localTransition();
    before = await snapshot();
    expect(before.media_derivatives).toHaveLength(1);
    expect(
      fixture.material.manifests.find(
        (m) => m.manifest.target.survey_id === fixture.target.survey_id,
      )!.manifest.records.media_derivatives,
    ).toHaveLength(1);
    await originalBytes();
  });
  afterAll(async () => {
    await admin?.end();
  });
  it("uses real Auth and rejects an unrelated Account before any approval or seal", async () => {
    await expect(
      approve(request(undefined, fixture.target, viewerToken), signal()),
    ).rejects.toThrow();
    expect(
      (await admin!.query("select count(*)::int n from private.media_cutover_target_registrations"))
        .rows[0].n,
    ).toBe(0);
  });
  it("approves the exact manifest but refuses M7 before readiness/seal/barrier", async () => {
    expect((await approve(request(), signal())).status).toBe("registered");
    await expect(transition(request("cutover"), signal())).rejects.toThrow(
      "local_cutover_rejected",
    );
    expect(await counts()).toEqual({ readiness: 0, seals: 0, completions: 0, gates: 0 });
  });
  it("rejects a stale manifest without changing source records", async () => {
    await expect(
      transition(
        request("seal", { ...fixture.target, manifest_digest_sha256: "ff".repeat(32) }),
        signal(),
      ),
    ).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });
  it("refuses wrong known derivative hashes and mismatched logical/key expectations", async () => {
    const expected = fixture.derivativeExpectation!;
    const invalid: SyntheticDerivativeExpectation[][] = [
      [{ ...expected, expected_sha256: "ff".repeat(32) }],
      [{ ...expected, derivative_kind: "thumbnail" }],
      [{ ...expected, profile_version: 2 }],
      [{ ...expected, key: `${fixture.owner}/wrong.webp` }],
      [{ ...expected, media_id: fixture.media[1] }],
      [{ ...expected, bucket: "wrong" }],
      [{ ...expected, expected_byte_size: webp.length + 1 }],
    ];
    for (const expectations of invalid)
      await expect(localTransition(expectations)(request("seal"), signal())).rejects.toThrow();
    expect(await counts()).toEqual({ readiness: 0, seals: 0, completions: 0, gates: 0 });
    expect(await preservationCounts()).toEqual({ objects: 0, keys: 0, attributions: 0 });
    expect(await snapshot()).toEqual(before);
  });
  it("rejects all other UNVERIFIED and substituted/duplicate/incomplete SQL evidence atomically", async () => {
    const plan = prepareByteVerification(
      fixture.material.inventory,
      fixture.material.index,
      fixture.material.manifests,
    );
    plan.targets = plan.targets.filter((t) =>
      t.manifest_refs.some((r) => r.survey_id === fixture.target.survey_id),
    );
    const proof = await verifyBytes(
      plan,
      createLocalStorageTransport({
        origin: runtime!.projectUrl,
        publishableKey: runtime!.publishableKey,
        storageReadCredential: runtime!.serviceKey,
        signal: signal(),
      }),
      { mode: "storage" },
    );
    const intent = await createM6ApprovalIntake(runtime!.projectUrl, runtime!.publishableKey)(
      request(),
      signal(),
    );
    const records = fixture.material.manifests.find(
      (m) => m.manifest.target.survey_id === fixture.target.survey_id,
    )!.manifest.records;
    const index = proof.results.findIndex((r) => r.object_class === "derivative");
    const invalid = [
      { status: "MISMATCH" },
      { reason: "http_not_found" },
      { reason: "http_forbidden" },
      { reason: "timeout" },
      { reason: "partial_response" },
      { reason: "expected_size_missing" },
      { retrieval_complete: false },
      { observed_byte_size: webp.length + 1 },
      { expected_byte_size: webp.length + 1 },
      { observed_sha256: null },
      { expected_sha256: "f".repeat(64) },
      { key: "wrong" },
      { bucket: "wrong" },
      { media_id: fixture.media[1] },
      { derivative_kind: "thumbnail" },
      { derivative_kind: "unknown" },
      { profile_version: 2 },
      { profile_version: 0 },
      { object_class: "original" },
    ].map((change) => {
      const e = structuredClone(proof);
      Object.assign(e.results[index], change);
      return e;
    });
    const originalMissing = structuredClone(proof);
    Object.assign(
      originalMissing.results.find((r) => r.object_class === "original")!,
      { status: "UNVERIFIED", reason: "expected_sha256_missing", expected_sha256: null },
    );
    const originalMismatch = structuredClone(proof);
    Object.assign(
      originalMismatch.results.find((r) => r.object_class === "original")!,
      { status: "MISMATCH", reason: "sha256_mismatch" },
    );
    const duplicate = structuredClone(proof);
    duplicate.results[index] = structuredClone(
      duplicate.results.find((r) => r.object_class === "original")!,
    );
    const absent = structuredClone(proof);
    absent.results.splice(index, 1);
    invalid.push(originalMissing, originalMismatch, duplicate, absent);
    const pool = new Pool({ connectionString: runtime!.writerUrl });
    const db = await pool.connect();
    try {
      for (const e of invalid) {
        await db.query("begin; set local role m6_approval_writer");
        await expect(
          db.query("select private.seal_selected_survey($1,$2,$3,$4,$5)", [
            JSON.stringify(intent),
            JSON.stringify(fixture.reference),
            JSON.stringify(records),
            JSON.stringify(e),
            randomUUID(),
          ]),
        ).rejects.toMatchObject({ code: "22023", message: "verified_storage_bytes_required" });
        await db.query("rollback");
        expect(await counts()).toEqual({ readiness: 0, seals: 0, completions: 0, gates: 0 });
        expect(await preservationCounts()).toEqual({ objects: 0, keys: 0, attributions: 0 });
      }
    } finally {
      await db.query("rollback");
      db.release();
      await pool.end();
    }
    expect(await snapshot()).toEqual(before);
  });
  it("keeps the seal function and preservation ledgers private to the existing writer", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      const permission = (
        await admin!.query(
          `select
        has_function_privilege($1,'private.seal_selected_survey(jsonb,jsonb,jsonb,jsonb,uuid)','EXECUTE') execute,
        has_table_privilege($1,'private.m6_selected_seal_receipts','INSERT') receipt,
        has_table_privilege($1,'private.media_cutover_target_registrations','INSERT') approval`,
          [role],
        )
      ).rows[0];
      expect(permission).toEqual({ execute: false, receipt: false, approval: false });
    }
  });
  it("reuses M1 consistency validation and rolls back all earlier registrations on a derivative key fault", async () => {
    const db = await admin!.connect();
    try {
      for (const [mediaId, kind, version] of [
        [fixture.media[0], "thumbnail", 1],
        [fixture.media[0], "preview", 2],
        [fixture.media[1], "preview", 1],
      ]) {
        await db.query("begin");
        await expect(
          db.query(
            `insert into private.protected_media_objects
          (media_asset_id,object_class,derivative_kind,profile_version) values($1,'derivative',$2,$3)`,
            [mediaId, kind, version],
          ),
        ).rejects.toMatchObject({ code: "23503" });
        await db.query("rollback");
      }
      for (const [bucket, key] of [
        ["media", `${fixture.owner}/wrong.webp`],
        ["wrong", fixture.derivativeExpectation!.key],
      ]) {
        await db.query("begin");
        const object = (
          await db.query(
            `insert into private.protected_media_objects
          (media_asset_id,object_class,derivative_kind,profile_version)
          values($1,'derivative','preview',1) returning id`,
            [fixture.media[0]],
          )
        ).rows[0];
        await expect(
          db.query(
            `insert into private.protected_media_object_keys
          (protected_media_object_id,storage_bucket,storage_path) values($1,$2,$3)`,
            [object.id, bucket, key],
          ),
        ).rejects.toMatchObject({ code: "23514", message: "protected_media_exact_key_mismatch" });
        await db.query("rollback");
      }
    } finally {
      await db.query("rollback");
      db.release();
    }
    // Failure only on derivative keys, AFTER all four originals registered.
    // Existing M1 validator rejects the injected wrong key; no guard is disabled.
    await admin!
      .query(`create function private.m6m7_test_key_fault() returns trigger language plpgsql as $$
      begin if exists(select 1 from private.protected_media_objects where id=new.protected_media_object_id
        and object_class='derivative') then new.storage_path:=new.storage_path||'.wrong'; end if; return new; end $$;
      create trigger a_test_key_fault before insert on private.protected_media_object_keys
        for each row execute function private.m6m7_test_key_fault();`);
    try {
      await expect(transition(request("seal"), signal())).rejects.toThrow();
    } finally {
      await admin!.query(
        "drop trigger a_test_key_fault on private.protected_media_object_keys; drop function private.m6m7_test_key_fault()",
      );
    }
    expect(await preservationCounts()).toEqual({ objects: 0, keys: 0, attributions: 0 });
    expect(await counts()).toEqual({ readiness: 0, seals: 0, completions: 0, gates: 0 });
    expect(await snapshot()).toEqual(before);
  });
  it("GETs four PNG originals and one WebP through M6-C and registers exact protection before seal", async () => {
    const result = await transition(request("seal"), signal());
    expect(result).toMatchObject({ phase: "seal", verified_objects: 5 });
    expect(await counts()).toEqual({ readiness: 1, seals: 1, completions: 0, gates: 0 });
    const proof = (
      await admin!.query("select byte_evidence from private.m6_selected_seal_receipts")
    ).rows[0].byte_evidence;
    expect(proof.execution_mode).toBe("storage");
    expect(proof.results).toHaveLength(5);
    for (const item of proof.results)
      expect(item).toMatchObject({
        status: item.object_class === "original" ? "MATCH" : "UNVERIFIED",
        retrieval_complete: true,
        observed_byte_size: item.object_class === "original" ? png.length : webp.length,
      });
    expect(
      proof.results.find((r: { object_class: string }) => r.object_class === "derivative"),
    ).toMatchObject({
      expected_sha256: null,
      status: "UNVERIFIED",
      reason: "expected_sha256_missing",
      observed_sha256: fixture.derivativeExpectation!.expected_sha256,
    });
    expect(await preservationCounts()).toEqual({ objects: 5, keys: 5, attributions: 4 });
    expect(await protectedDerivative()).toEqual([
      expect.objectContaining({
        media_asset_id: fixture.media[0],
        object_class: "derivative",
        derivative_kind: "preview",
        profile_version: 1,
        storage_bucket: "media",
        storage_path: fixture.derivativeExpectation!.key,
      }),
    ]);
    expect(await snapshot()).toEqual(before);
  });
  it("refuses direct DB UPDATE and DELETE of the protected derivative Storage object after seal", async () => {
    const storageBefore = (
      await admin!.query("select to_jsonb(o) row from storage.objects o order by name")
    ).rows;
    const db = await admin!.connect();
    try {
      for (const sql of [
        "update storage.objects set metadata='{}' where bucket_id='media' and name=$1 returning id",
        "delete from storage.objects where bucket_id='media' and name=$1 returning id",
      ]) {
        await db.query("begin");
        // Supabase's standard statement DELETE guard otherwise runs first.
        // Test administrator uses its existing transaction-only Storage flag;
        // the selected-Survey barrier stays enabled and must be the rejector.
        await db.query("set local storage.allow_delete_query='true'");
        await expect(db.query(sql, [fixture.derivativeExpectation!.key])).rejects.toMatchObject({
          code: "42501",
          message: "selected_survey_is_sealed",
        });
        await db.query("rollback");
      }
    } finally {
      await db.query("rollback");
      db.release();
    }
    expect(
      (await admin!.query("select to_jsonb(o) row from storage.objects o order by name")).rows,
    ).toEqual(storageBefore);
    expect(await preservationCounts()).toEqual({ objects: 5, keys: 5, attributions: 4 });
    await originalBytes();
    expect(await snapshot()).toEqual(before);
  });
  it("enforces the persistent barrier and rejects direct/GUC-based cutover", async () => {
    await expect(
      admin!.query("update public.observations set notes='forbidden' where id=$1", [
        fixture.observations[0],
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      admin!.query("select public.upgrade_survey_authorization($1,$2,'forged',null)", [
        fixture.target.survey_id,
        fixture.target.intended_program_id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await snapshot()).toEqual(before);
  });
  it("invalidates the prior seal after a new approval/manifest revision and reseals current evidence", async () => {
    const previous = fixture.target,
      oldTransition = transition;
    const db = await admin!.connect();
    try {
      const inventory = buildInventory(
        await collectInventory(db),
        "a61ae5e",
        "local-synthetic-revision",
      );
      const manifests = buildProvisionalManifests(inventory);
      const selected = manifests.find((m) => m.manifest.target.survey_id === previous.survey_id)!;
      fixture.material = { inventory, manifests, index: manifestIndex(manifests) };
      fixture.target = {
        ...previous,
        operation_id: randomUUID(),
        approval_revision: 2,
        intended_manifest_revision: 10,
        manifest_digest_sha256: selected.manifest_digest_sha256,
      };
    } finally {
      db.release();
    }
    approve = createLocalM6AtomicWriter({
      projectUrl: runtime!.projectUrl,
      publishableKey: runtime!.publishableKey,
      connectionString: runtime!.writerUrl,
      material: fixture.material,
      isolatedSupabaseDatabase: true,
    });
    expect((await approve(request(), signal())).status).toBe("registered");
    await expect(oldTransition(request("cutover", previous), signal())).rejects.toThrow();
    transition = localTransition([fixture.derivativeExpectation!]);
    await expect(transition(request("cutover"), signal())).rejects.toThrow();
    phaseId.seal = randomUUID();
    const protectedBefore = await protectedDerivative();
    expect((await transition(request("seal"), signal())).verified_objects).toBe(5);
    expect(await protectedDerivative()).toEqual(protectedBefore);
    expect(await preservationCounts()).toEqual({ objects: 5, keys: 5, attributions: 4 });
    expectedReadiness = 2;
    expect(await counts()).toEqual({ readiness: 2, seals: 1, completions: 0, gates: 0 });
  });
  it("rolls back version, membership, completion and gate after an intentional mid-cutover fault", async () => {
    await admin!
      .query(`create function private.m6m7_test_fault() returns trigger language plpgsql as $$ begin raise exception 'synthetic M7 fault'; end $$;
      create trigger m6m7_test_fault after insert on private.legacy_survey_cutover_completions for each row execute function private.m6m7_test_fault();`);
    try {
      await expect(transition(request("cutover"), signal())).rejects.toThrow();
    } finally {
      await admin!.query(
        "drop trigger m6m7_test_fault on private.legacy_survey_cutover_completions; drop function private.m6m7_test_fault()",
      );
    }
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await admin!.query(
          "select count(*)::int n from public.session_memberships where survey_id=$1",
          [fixture.target.survey_id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(await counts()).toEqual({
      readiness: expectedReadiness,
      seals: 1,
      completions: 0,
      gates: 0,
    });
  });
  it("refuses cutover when the barrier is disabled or the binding was revoked", async () => {
    await admin!.query(
      "alter table public.observations disable trigger observations_0000_selected_seal",
    );
    try {
      await expect(transition(request("cutover"), signal())).rejects.toThrow();
    } finally {
      await admin!.query(
        "alter table public.observations enable trigger observations_0000_selected_seal",
      );
    }
    const db = await admin!.connect();
    try {
      await db.query("begin; set local session_replication_role='replica'");
      await db.query(
        "update public.participant_auth_bindings set revoked_at=clock_timestamp(),revoke_reason='synthetic revoke' where id=$1",
        [fixture.context.binding_id],
      );
      await db.query("commit");
      await expect(transition(request("cutover"), signal())).rejects.toThrow();
    } finally {
      await db.query("begin; set local session_replication_role='replica'");
      await db.query(
        "update public.participant_auth_bindings set revoked_at=null,revoke_reason=null where id=$1",
        [fixture.context.binding_id],
      );
      await db.query("commit");
      db.release();
    }
    expect(await snapshot()).toEqual(before);
    expect(await counts()).toEqual({
      readiness: expectedReadiness,
      seals: 1,
      completions: 0,
      gates: 0,
    });
  });
  it("cuts over exactly one Survey through the real M7 operation and refuses concurrent duplication", async () => {
    const protectionBefore = await protectedDerivative();
    const results = await Promise.allSettled([
      transition(request("cutover"), signal()),
      transition(request("cutover"), signal()),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const after = await snapshot();
    for (const table of scienceTables.filter((t) => t !== "surveys"))
      expect(after[table]).toEqual(before[table]);
    for (const row of after.surveys as Record<string, unknown>[]) {
      const old = (before.surveys as Record<string, unknown>[]).find((r) => r.id === row.id)!;
      if (row.id !== fixture.target.survey_id) expect(row).toEqual(old);
      else {
        expect(row).toMatchObject({
          authz_version: 2,
          program_id: fixture.target.intended_program_id,
        });
        const unchanged = Object.fromEntries(
          Object.entries(row).filter(
            ([key]) => !["authz_version", "program_id", "updated_at"].includes(key),
          ),
        );
        const oldFields = Object.fromEntries(
          Object.entries(old).filter(
            ([key]) => !["authz_version", "program_id", "updated_at"].includes(key),
          ),
        );
        expect(unchanged).toEqual(oldFields);
      }
    }
    expect(await counts()).toEqual({
      readiness: expectedReadiness,
      seals: 1,
      completions: 1,
      gates: 0,
    });
    expect(await protectedDerivative()).toEqual(protectionBefore);
    await originalBytes();
  });
  it("preserves creator self-only Media, viewer-safe history and the legacy Storage embargo", async () => {
    const grant = await rpc(ownerToken, "grant_session_membership", {
      p_survey_id: fixture.target.survey_id,
      p_participant_id: viewerParticipant,
      p_role: "viewer",
      p_valid_from: null,
      p_valid_until: null,
      p_reason: "synthetic viewer after cutover",
    });
    expect(grant.ok).toBe(true);
    const ownerMedia = await rpc(ownerToken, "get_observation_media_creator_safe", {
      p_observation_id: fixture.observations[0],
    });
    expect(ownerMedia.ok).toBe(true);
    const visible = await ownerMedia.json();
    expect(visible).toHaveLength(2);
    const observation = fixture.observations[0];
    const survey = fixture.target.survey_id;
    const ownerClient = createClient<Database>(runtime!.projectUrl, runtime!.publishableKey, {
      global: { headers: { Authorization: `Bearer ${ownerToken}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    // The normal detail route can read a closed migrated Survey even though
    // its edit catalog is unavailable.
    expect(await getObservationRoute(ownerClient, observation)).toMatchObject({
      kind: "direct",
      observation: { id: observation, observer_id: fixture.owner },
      survey: { id: survey, authz_version: 2 },
    });
    expect(await getSessionEntryPlaceCatalog(ownerClient, survey)).toBeNull();

    const { projectUrl, publishableKey, serviceKey, adminUrl } = runtime!;
    const caller = await dedicatedDeliveryCaller(admin!, adminUrl);
    try {
      const identity = await createUploadIdentityVerifier(projectUrl, publishableKey)(
        request(),
        signal(),
      );
      expect(identity.authSessionId).toBeTruthy();
      const input = observationListRequest.parse({
        survey,
        detail: true,
        migratedMedia: true,
        rows: [{ id: observation, media: null }],
        binding: JSON.parse(identity.binding),
        candidates: {},
        images: true,
      });
      const confirmedIdentity = { ...identity, authSessionId: identity.authSessionId! };
      const detail = parseObservationMedia(
        await caller.db.confirmObservationList(confirmedIdentity, input, signal()),
        input,
      )?.detail[0];
      expect(detail?.entries.map((entry) => entry.media_asset_id)).toEqual(
        visible.map((entry: { media_asset_id: string }) => entry.media_asset_id),
      );
      const media = fixture.media[0];
      expect(detail?.derivatives.find((entry) => entry.id === media)).toMatchObject({
        decision: "preview",
        migrated: true,
      });
      const inventory = (await caller.db.originalCustodyInventory(
        confirmedIdentity,
        survey,
        null,
        signal(),
      )) as {
        rows: { id: string }[];
        next: string | null;
      };
      expect(inventory.rows.find((row) => row.id === media)).toMatchObject({
        survey,
        observation,
        lineage: "legacy",
        availability: "catalog_present",
        sha256: createHash("sha256").update(png).digest("hex"),
        mime: "image/png",
        size: png.length,
        derivatives: ["preview"],
      });
      expect(inventory.next).toBeNull();
      expect(JSON.stringify(inventory)).not.toContain(fixture.derivativeExpectation!.key);
      const residual = (
        await admin!.query("select id from public.surveys where authz_version=1 limit 1")
      ).rows[0].id;
      expect(
        await caller.db.originalCustodyInventory(confirmedIdentity, residual, null, signal()),
      ).toBeNull();
      const verify = createIdentityVerifier(projectUrl, publishableKey);
      const headers = request().headers;
      const get = (selection: string, id = media) =>
        deliver(
          new Request(`http://127.0.0.1/api/media/${id}/delivery?${selection}`, { headers }),
          id,
          {
            verify,
            accountActive: verify.accountActive,
            db: caller.db,
            register: registerDelivery,
            prepare: createStoragePreparer(projectUrl, serviceKey),
          },
        );
      for (const [selection, bytes, mime] of [
        ["class=original", png, "image/png"],
        ["class=preview&version=1", webp, "image/webp"],
      ] as const) {
        const response = await get(selection);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(mime);
        expect(Number(response.headers.get("content-length"))).toBe(bytes.length);
        const delivered = Buffer.from(await response.arrayBuffer());
        expect(delivered).toEqual(bytes);
        expect(createHash("sha256").update(delivered).digest("hex")).toBe(
          createHash("sha256").update(bytes).digest("hex"),
        );
      }
      const unknown = await get("class=original", randomUUID());
      expect(unknown.ok).toBe(false);
      expect(await unknown.text()).toBe("");
      expect((await get("class=thumbnail&version=1")).ok).toBe(false);
    } finally {
      await caller.close();
    }
    const viewerMedia = await rpc(viewerToken, "get_observation_media_creator_safe", {
      p_observation_id: fixture.observations[0],
    });
    expect(viewerMedia.ok).toBe(false);
    const viewerSession = await rpc(viewerToken, "get_session_viewer_safe", {
      p_survey_id: fixture.target.survey_id,
    });
    expect(viewerSession.ok).toBe(true);
    const history = await rpc(viewerToken, "get_session_survey_correction_history_safe", {
      p_survey_id: fixture.target.survey_id,
    });
    expect(history.ok).toBe(true);
    const historyBody = JSON.stringify(await history.json());
    const otherSurvey = (before.observation_survey_change_events[0] as Record<string, unknown>)
      .old_survey_id;
    expect(historyBody).not.toContain(otherSurvey);
    for (const token of [ownerToken, viewerToken]) {
      const raw = await fetch(
        `${runtime!.projectUrl}/rest/v1/media_assets?select=id&observation_id=eq.${fixture.observations[0]}`,
        { headers: { apikey: runtime!.publishableKey, Authorization: `Bearer ${token}` } },
      );
      expect(raw.ok).toBe(true);
      expect(await raw.json()).toEqual([]);
    }
    const key = (
      await admin!.query("select storage_path from public.media_assets order by id limit 1")
    ).rows[0].storage_path;
    for (const protectedKey of [key, fixture.derivativeExpectation!.key]) {
      const path = protectedKey.split("/").map(encodeURIComponent).join("/");
      const oldGet = await fetch(
        `${runtime!.projectUrl}/storage/v1/object/authenticated/media/${path}`,
        { headers: { apikey: runtime!.publishableKey, Authorization: `Bearer ${ownerToken}` } },
      );
      expect(oldGet.ok).toBe(false);
      const oldSign = await fetch(`${runtime!.projectUrl}/storage/v1/object/sign/media/${path}`, {
        method: "POST",
        headers: {
          apikey: runtime!.publishableKey,
          Authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ expiresIn: 30 }),
      });
      expect(oldSign.ok).toBe(false);
      const oldUpload = await fetch(`${runtime!.projectUrl}/storage/v1/object/media/${path}`, {
        method: "POST",
        headers: {
          apikey: runtime!.publishableKey,
          Authorization: `Bearer ${ownerToken}`,
          "content-type": "image/png",
          "x-upsert": "true",
        },
        body: new Uint8Array(png),
      });
      expect(oldUpload.ok).toBe(false);
    }
    await expect(
      admin!.query("update public.surveys set authz_version=1 where id=$1", [
        fixture.target.survey_id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await originalBytes();
  });
  it("rebuilds inventory at seven v1 Surveys, trusts only synthetic S1/S2, and preserves the other six including S0", async () => {
    phaseId.seal = randomUUID();
    phaseId.cutover = randomUUID();
    const firstTarget = fixture.target.survey_id;
    const s0 = (before.observation_survey_change_events[0] as { old_survey_id: string })
      .old_survey_id;
    const db = await admin!.connect();
    try {
      const capture = await collectInventory(db);
      expect(capture.targetSurveyIds).toHaveLength(7);
      expect(capture.sources.observations.rows).toContainEqual(
        expect.objectContaining({ id: fixture.observations[2], archived_at: expect.any(String) }),
      );
      expect(
        capture.sources.media_assets.rows.some((m) => m.observation_id === fixture.observations[2]),
      ).toBe(false);
      expect(capture.sources.surveys.rows).toContainEqual(
        expect.objectContaining({ id: firstTarget, authz_version: 2 }),
      );
      const inventory = buildInventory(capture, "synthetic-v02", "local-only-second-survey");
      const manifests = buildProvisionalManifests(inventory);
      expect(manifests).toHaveLength(7);
      const second = manifests.find((m) => m.manifest.target.survey_id === fixture.disposalSurvey)!;
      expect(second.manifest.target.survey_id).not.toBe(s0);
      const source = second.manifest.records.surveys![0];
      const secondTarget = {
        ...fixture.target,
        survey_id: String(source.id) as typeof fixture.target.survey_id,
        operation_id: randomUUID(),
        approval_revision: 1,
        intended_manifest_revision: 1,
        source_survey_updated_at: String(source.updated_at).replace(" ", "T"),
        manifest_digest_sha256: second.manifest_digest_sha256,
      };
      const material = { inventory, manifests, index: manifestIndex(manifests) };
      const writer = createLocalM6AtomicWriter({
        projectUrl: runtime!.projectUrl,
        publishableKey: runtime!.publishableKey,
        connectionString: runtime!.writerUrl,
        material,
        isolatedSupabaseDatabase: true,
      });
      const move = createLocalM6M7Transition({
        projectUrl: runtime!.projectUrl,
        publishableKey: runtime!.publishableKey,
        storageReadCredential: runtime!.serviceKey,
        connectionString: runtime!.writerUrl,
        material,
        isolatedSupabaseDatabase: true,
      });
      await expect(move(request("seal", secondTarget), signal())).rejects.toThrow();
      expect((await writer(request(undefined, secondTarget), signal())).status).toBe("registered");
      expect((await move(request("seal", secondTarget), signal())).phase).toBe("seal");
      expect((await move(request("cutover", secondTarget), signal())).phase).toBe("cutover");
      await expect(move(request("cutover", secondTarget), signal())).rejects.toThrow();
      const after = await snapshot();
      for (const table of scienceTables.filter((t) => t !== "surveys"))
        expect(after[table]).toEqual(before[table]);
      for (const survey of before.surveys as { id: string }[])
        if (!new Set<string>([firstTarget, secondTarget.survey_id]).has(survey.id))
          expect(after.surveys).toContainEqual(survey);
      const finalInventory = buildInventory(
        await collectInventory(db),
        "synthetic-v02",
        "local-only-six-retained",
      );
      expect(finalInventory.counts.surveys).toBe(6);
      expect(buildProvisionalManifests(finalInventory)).toHaveLength(6);
      const trusted = (
        await admin!.query(
          "select distinct survey_id from private.media_cutover_target_registrations",
        )
      ).rows.map((r) => r.survey_id);
      expect(trusted.sort()).toEqual([firstTarget, secondTarget.survey_id].sort());
      expect(
        (
          await admin!.query(
            "select count(*)::int n from private.legacy_survey_cutover_completions",
          )
        ).rows[0].n,
      ).toBe(2);
      await originalBytes();
    } finally {
      db.release();
    }
  });

  it("disposes only a text-only descendant of the real seal and cutover, and recovers its original request", async () => {
    const url = new URL(runtime!.adminUrl);
    const login = `migrated_disposal_${randomBytes(8).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    await admin!.query(
      `create role ${login} login noinherit password '${password}'; grant test_delete_server to ${login}`,
    );
    url.username = login;
    url.password = password;
    const caller = new Client({ connectionString: url.href });
    await caller.connect();
    try {
      await caller.query("set role test_delete_server");
      const authority = { version: 1, generation: "2", types: ["migrated_empty_observation"] };
      const enabled = {
        NEXT_PUBLIC_SUPABASE_URL: runtime!.projectUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: runtime!.publishableKey,
        NATIVE_MEDIA_UPLOAD_STORAGE_KEY: runtime!.serviceKey,
        TEST_DELETE_DATABASE_URL: url.href,
        TEST_DELETE_UI_ENABLED: "true",
        TEST_DELETE_NO_MEDIA_ENABLED: "true",
        TEST_DELETE_OBSERVATION_ENABLED: "true",
        TEST_DELETE_OWNER_OBSERVATION_ADMISSION_ENABLED: "true",
        TEST_DELETE_EXTENDED_ENABLED: "true",
      };
      const auth = () => request();
      const db = createTestDeleteDb({ connectionString: url.href, ssl: false });
      const server = (configuration?: typeof authority, transport = db) =>
        createOwnerObservationDeleteServer(
          {
            ...enabled,
            TEST_DELETE_DISPOSAL_AUTHORITY: configuration && JSON.stringify(configuration),
          },
          transport,
        );
      const run = server(authority);
      const { owner, ownerParticipant, emptyDisposalObservations, disposalSurvey } = fixture;
      const first = { observationId: emptyDisposalObservations[0].id, requestId: randomUUID() };
      const protectedTarget = {
        observationId: emptyDisposalObservations[1].id,
        requestId: randomUUID(),
      };
      const legacyTarget = {
        observationId: emptyDisposalObservations[2].id,
        requestId: randomUUID(),
      };
      const check = { action: "preview" as const, ...first };
      await admin!.query("select private.test_delete_manage_owner_account($1,$2,true)", [
        owner,
        ownerParticipant,
      ]);
      expect((await run(auth(), check)).status).toBe("needs_check");
      await admin!.query(
        "select private.disposal_configure(1,array['migrated_empty_observation'],$1)",
        [login],
      );
      await expect(
        admin!.query("select private.disposal_configure(2,array['a_preview_only'],$1)", [login]),
      ).rejects.toMatchObject({ code: "42501" });
      expect((await server()(auth(), check)).status).toBe("needs_check");
      const identity = await createUploadIdentityVerifier(
        runtime!.projectUrl,
        runtime!.publishableKey,
      )(auth(), signal());
      await expect(
        db.bundleUi(identity, "preview", first.observationId, first.requestId, {
          allowExtended: true,
          allowOwner: true,
          protocolVersion: 2,
        }),
      ).rejects.toThrow();
      const status = async (targetId: string) =>
        (
          await caller.query(
            `select private.migrated_disposal_ui($1,$2,$3,$4,'inventory_status',$5,null,null,false,$6) payload`,
            [
              identity.subject,
              identity.expiresAt,
              identity.binding,
              identity.authSessionId,
              targetId,
              { surveyId: disposalSurvey },
            ],
          )
        ).rows[0].payload;
      expect(await status(first.observationId)).toEqual({ state: "present" });

      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", runtime!.projectUrl);
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", runtime!.publishableKey);
      const search = () =>
        searchOwnObservations(auth(), {
          action: "observation_search",
          surveyId: disposalSurvey,
          unnamed: true,
        });
      expect((await search()).rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: first.observationId,
            name: null,
            surveyId: disposalSurvey,
          }),
        ]),
      );
      const ownerClient = createClient<Database>(runtime!.projectUrl, runtime!.publishableKey, {
        accessToken: async () => ownerToken,
      });
      expect(await getObservationRoute(ownerClient, first.observationId)).toMatchObject({
        kind: "direct",
        observation: { id: first.observationId },
      });
      const requests = async () =>
        (
          await admin!.query(
            "select request_id from private.test_delete_jobs where observation_id=$1",
            [first.observationId],
          )
        ).rows;

      const mark = (marked: boolean) =>
        run(auth(), { action: "candidate", observationId: first.observationId, marked });
      const checkList = async (select: typeof run) => {
        const list = await select(auth(), { action: "list", stream: "observations" });
        expect(list.status).toBe("listed");
        if (list.status !== "listed") throw new Error("migrated fixture list unavailable");
        return list.items.find((item) => item.observationId === first.observationId);
      };
      expect(await mark(true)).toMatchObject({ status: "candidate", marked: true });
      expect(await checkList(run)).toMatchObject({ marked: true, eligible: true });
      expect(await mark(false)).toMatchObject({ status: "candidate", marked: false });
      expect(await checkList(run)).toBeUndefined();
      expect((await search()).rows.some((row) => row.id === first.observationId)).toBe(true);
      expect(await mark(true)).toMatchObject({ status: "candidate", marked: true });

      const preview = await run(auth(), check);
      expect(preview).toMatchObject({ status: "preview", confirmationVersion: 2 });
      if (preview.status !== "preview") throw new Error("migrated fixture preview unavailable");
      const consent = {
        action: "confirm" as const,
        ...first,
        token: preview.token,
        confirmationVersion: 2 as const,
        confirmed: true as const,
      };
      const evidence = async () =>
        (
          await admin!.query(
            `select to_jsonb(c) completion,to_jsonb(a) approval,to_jsonb(k) receipt,to_jsonb(s) seal
         from private.legacy_survey_cutover_completions c
         join private.m6_selected_seal_receipts k on k.readiness_id=c.readiness_id
         join private.media_cutover_target_registrations a on (a.survey_id,a.revision)=(k.survey_id,k.approval_revision)
         join private.media_storage_seals s on s.survey_id=c.survey_id where c.survey_id=$1`,
            [disposalSurvey],
          )
        ).rows[0];
      const beforeEvidence = await evidence();
      await expect(
        admin!.query("delete from public.observations where id=$1", [first.observationId]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        caller.query("select * from private.migrated_disposal_delete_gate"),
      ).rejects.toMatchObject({ code: "42501" });

      expect(
        await run(auth(), { action: "stop", observationId: protectedTarget.observationId }),
      ).toEqual({ status: "stopped" });
      expect((await run(auth(), { action: "preview", ...protectedTarget })).status).toBe(
        "needs_check",
      );
      await admin!.query("select private.test_delete_manage_owner_account($1,$2,true)", [
        owner,
        ownerParticipant,
      ]);
      expect((await run(auth(), consent)).status).toBe("review_again");
      const fresh = await run(auth(), check);
      if (fresh.status !== "preview") throw new Error("updated fixture preview unavailable");
      await admin!.query("select private.disposal_configure(2,'{}',null)");
      expect((await run(auth(), { ...consent, token: fresh.token })).status).toBe("review_again");
      await admin!.query(
        "select private.disposal_configure(3,array['migrated_empty_observation','migrated_media'],$1)",
        [login],
      );
      const configuration = {
        ...authority,
        generation: "4",
        types: ["migrated_empty_observation", "migrated_media"],
      };
      const active = server(configuration);
      expect(await checkList(active)).toMatchObject({ marked: true, eligible: true });
      expect(await checkList(server({ ...authority, generation: "4" }))).toMatchObject({
        eligible: false,
      });
      const current = await active(auth(), check);
      if (current.status !== "preview") throw new Error("current fixture preview unavailable");
      expect(await requests()).toEqual([]);
      const transport = vi.spyOn(globalThis, "fetch");
      try {
        const lostCommit = vi.fn<typeof db.bundleUi>(async (...args) => {
          const result = await db.bundleUi(...args);
          if (args[1] === "request") throw new Error("synthetic lost commit acknowledgement");
          return result;
        });
        await server(configuration, { ...db, bundleUi: lostCommit })(auth(), {
          ...consent,
          token: current.token,
        });
        expect(lostCommit.mock.calls.filter((call) => call[1] === "request")).toHaveLength(1);
        const recovered = await server(configuration)(auth(), { action: "inspect", ...first });
        expect(recovered).toMatchObject({ status: "done", requestId: first.requestId });
        expect(
          transport.mock.calls.some(([input]) =>
            String(input instanceof Request ? input.url : input).includes("/storage/"),
          ),
        ).toBe(false);
      } finally {
        transport.mockRestore();
      }
      expect(await status(first.observationId)).toMatchObject({
        state: "disposed",
        requestId: first.requestId,
      });
      expect(await requests()).toEqual([{ request_id: first.requestId }]);
      expect((await search()).rows.some((row) => row.id === first.observationId)).toBe(false);
      expect(await evidence()).toEqual(beforeEvidence);
      expect(
        (
          await admin!.query(
            `select
          (select count(*)::int from public.observations where id=$1) live,
          (select count(*)::int from public.observations where id=$2) protected,
          (select count(*)::int from private.migrated_disposal_tombstones where observation_id=$1) typed,
          (select count(*)::int from private.test_delete_tombstones where id_kind='client_sync' and target_id=$3) replay,
          (select count(*)::int from public.observation_time_change_events where observation_id=$1) history,
          (select count(*)::int from private.migrated_disposal_delete_gate) permits`,
            [
              first.observationId,
              protectedTarget.observationId,
              emptyDisposalObservations[0].clientId,
            ],
          )
        ).rows[0],
      ).toEqual({ live: 0, protected: 1, typed: 1, replay: 1, history: 0, permits: 0 });

      const oldScope = randomUUID();
      await admin!.query(
        `insert into private.test_delete_scopes
           (id,auth_subject,participant_id,survey_id,stage,created_from,created_until,lineage,
            review_sha256,reviewed_at,scientific_nonadoption_confirmed,external_use_review_complete,enabled)
          values($1,$2,$3,$4,'T0',now()-interval '1 day',now()+interval '1 day','official_operation',
            repeat('a',64),now(),true,true,true)`,
        [oldScope, owner, ownerParticipant, disposalSurvey],
      );
      const checkLegacy = { action: "preview" as const, ...legacyTarget };
      expect((await active(auth(), checkLegacy)).status).toBe("needs_check");
      await admin!.query(
        `insert into private.migrated_disposal_scope_reviews
          select s.id,c.operation_id,private.disposal_row_digest(private.test_delete_scope_snapshot(s)),
            clock_timestamp()-interval '1 day'
          from private.test_delete_scopes s
          join private.legacy_survey_cutover_completions c on c.survey_id=s.survey_id
          where s.id=$1`,
        [oldScope],
      );
      expect((await active(auth(), checkLegacy)).status).toBe("needs_check");
      await admin!.query(
        "update private.migrated_disposal_scope_reviews set valid_until=clock_timestamp()+interval '1 day' where scope_id=$1",
        [oldScope],
      );
      const legacyPreview = await active(auth(), checkLegacy);
      expect(legacyPreview.status).toBe("preview");
      if (legacyPreview.status !== "preview")
        throw new Error("explicit legacy migration review unavailable");
      await admin!.query("update private.test_delete_scopes set enabled=false where id=$1", [
        oldScope,
      ]);
      expect(
        (await active(auth(), { ...consent, ...legacyTarget, token: legacyPreview.token })).status,
      ).toBe("review_again");
      expect(await status(legacyTarget.observationId)).toEqual({ state: "present" });
      await admin!.query("select private.disposal_configure(4,'{}',null)");
      expect(await server()(auth(), { action: "inspect", ...first })).toMatchObject({
        status: "done",
        requestId: first.requestId,
      });
      await originalBytes();
    } finally {
      vi.unstubAllEnvs();
      await caller.end();
    }
  });
});
