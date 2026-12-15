import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createLocalM6AtomicWriter } from "../../src/lib/m6-cutover/atomic-writer";
import { m6ApprovalFixture } from "../fixtures/m6-approval";
import { buildProvisionalManifests } from "../../src/lib/m6-inventory/manifest";
import { manifestIndex } from "../../src/lib/m6-inventory/byte-verification";
import { admin, closeDb, deleteTestUsers } from "./db";
import { DATABASE_URL } from "./config";

const database = new URL(DATABASE_URL);
if (!/^(localhost|127\.0\.0\.1)$/.test(database.hostname) || !database.pathname.endsWith("_test"))
  throw new Error("M6 writer fixtures require a disposable loopback _test database");
const login = `m6_test_writer_${randomBytes(8).toString("hex")}`;
const password = randomBytes(24).toString("hex");
let fixture: Awaited<ReturnType<typeof m6ApprovalFixture>>;
let baseline: unknown;
let connectionString: string;
const tables = [
  "public.surveys",
  "public.observations",
  "public.media_assets",
  "public.media_derivatives",
  "public.media_metadata_extractions",
  "storage.objects",
  "public.observation_survey_change_events",
  "public.observation_time_change_events",
  "public.place_change_events",
  "public.survey_time_change_events",
  "public.v1_archive_state_events",
];
async function science() {
  return Promise.all(
    tables.map(
      async (table) =>
        (await admin.query(`select to_jsonb(t) row from ${table} t order by to_jsonb(t)::text`))
          .rows,
    ),
  );
}
async function counts() {
  return (
    await admin.query(`select
    (select count(*)::int from private.media_cutover_approval_audits) audits,
    (select count(*)::int from private.media_cutover_target_registrations) registrations,
    (select count(*)::int from private.m6_approval_insert_gate) gates`)
  ).rows[0];
}
async function syntheticAdmin(sql: string, values: unknown[] = []) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await db.query("set local session_replication_role='replica'");
    await db.query(sql, values);
    await db.query("commit");
  } finally {
    await db.query("rollback");
    db.release();
  }
}
function setup(
  options: {
    context?: Record<string, unknown>;
    failRecheck?: boolean;
    material?: typeof fixture.material;
  } = {},
) {
  let calls = 0;
  const transport = vi.fn<typeof fetch>(async (url) => {
    calls++;
    if (options.failRecheck && calls === 3)
      return new Response("PRIVATE_AUTH_ERROR", { status: 401 });
    if (String(url).endsWith("/auth/v1/user"))
      return Response.json({ id: fixture.owner, is_anonymous: false });
    if (String(url).endsWith("/ensure_device_installation_context"))
      return Response.json([{ ...fixture.context, ...options.context }]);
    throw new Error("unexpected transport");
  });
  return {
    transport,
    run: createLocalM6AtomicWriter({
      projectUrl: "http://127.0.0.1:54321",
      publishableKey: "synthetic-publishable",
      connectionString,
      material: options.material ?? fixture.material,
      transport,
    }),
  };
}
function request(target = fixture.target) {
  // Deliberately synthetic JWT + Auth transport, not a signed production token.
  const token = `e30.${Buffer.from(
    JSON.stringify({
      sub: fixture.owner,
      iss: "http://127.0.0.1:54321/auth/v1",
      aud: "authenticated",
      role: "authenticated",
      is_anonymous: false,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString("base64url")}.c2ln`;
  return new Request("http://127.0.0.1/unused", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-installation-id": fixture.context.installation_id,
      "x-auth-context-id": fixture.context.auth_context_id,
    },
    body: JSON.stringify(target),
  });
}
const signal = () => AbortSignal.timeout(15000);
const noRows = { audits: 0, registrations: 0, gates: 0 };

beforeAll(async () => {
  // New synthetic credentials exist only in this disposable test cluster.
  await admin.query(
    `create role ${login} login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password '${password}'`,
  );
  await admin.query(`grant m6_approval_writer to ${login}`);
  const url = new URL(DATABASE_URL);
  url.username = login;
  url.password = password;
  connectionString = url.toString();
  const db = await admin.connect();
  try {
    fixture = await m6ApprovalFixture(db);
  } finally {
    db.release();
  }
  baseline = await science();
});
afterEach(async () => {
  expect(await science()).toEqual(baseline);
  expect(
    (await admin.query("select count(*)::int n from private.m6_approval_insert_gate")).rows[0].n,
  ).toBe(0);
  await syntheticAdmin(`delete from private.media_cutover_target_registrations;
    delete from private.media_cutover_approval_audits; delete from private.cutover_readiness_artifacts;`);
});
afterAll(async () => {
  if (fixture)
    await deleteTestUsers([
      { id: fixture.owner, email: "synthetic" },
      { id: fixture.grantor, email: "synthetic" },
    ]);
  await admin.query(`drop role if exists ${login}`);
  await closeDb();
});

describe("local M6-D atomic approval writer", () => {
  it("rejects self-consistent saved manifest data that differs from the live source Survey", async () => {
    const inventory = structuredClone(fixture.material.inventory);
    inventory.sources.surveys.rows.find((r) => r.id === fixture.target.survey_id)!.notes =
      "synthetic stale source";
    const manifests = buildProvisionalManifests(inventory);
    const selected = manifests.find(
      (m) => m.manifest.target.survey_id === fixture.target.survey_id,
    )!;
    const material = { inventory, manifests, index: manifestIndex(manifests) };
    await expect(
      setup({ material }).run(
        request({ ...fixture.target, manifest_digest_sha256: selected.manifest_digest_sha256 }),
        signal(),
      ),
    ).rejects.toThrow("m6_approval_rejected");
    expect(await counts()).toEqual(noRows);
  });
  it("allows a new explicit approval revision and rejects replay of a superseded approval", async () => {
    const s = setup();
    await s.run(request(), signal());
    const next = await s.run(
      request({ ...fixture.target, operation_id: randomUUID(), approval_revision: 2 }),
      signal(),
    );
    expect(next).toMatchObject({ status: "registered", revision: 2 });
    await expect(s.run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    expect(await counts()).toEqual({ audits: 2, registrations: 2, gates: 0 });
  });
  it("rechecks current authority after waiting for the Survey lock", async () => {
    const holder = await admin.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await holder.query("begin");
      await holder.query("select id from public.surveys where id=$1 for update", [
        fixture.target.survey_id,
      ]);
      pending = setup().run(request(), signal());
      // Attach rejection handling before waiting so a failed expectation cannot
      // leave an unhandled or outstanding operation during fixture cleanup.
      const outcome = pending.then(
        () => "unexpected success",
        () => "rejected",
      );
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                "select count(*)::int n from pg_stat_activity where usename=$1 and cardinality(pg_blocking_pids(pid))>0",
                [login],
              )
            ).rows[0].n,
        )
        .toBe(1);
      await syntheticAdmin(
        "update public.program_roles set revoked_at=now(),revoke_reason='synthetic concurrent revoke',revoked_by_participant_id=$2 where program_id=$1",
        [fixture.target.intended_program_id, fixture.grantorParticipant],
      );
      await holder.query("commit");
      expect(await outcome).toBe("rejected");
      expect(await counts()).toEqual(noRows);
    } finally {
      await holder.query("rollback");
      holder.release();
      await pending?.catch(() => undefined);
      await syntheticAdmin(
        "update public.program_roles set revoked_at=null,revoke_reason=null,revoked_by_participant_id=null where program_id=$1",
        [fixture.target.intended_program_id],
      );
    }
  });
  it("refuses missing grant provenance instead of trusting a matching role UUID", async () => {
    const event = (
      await admin.query(
        "select a.* from public.audit_events a join public.program_roles r on a.target_id=r.id where r.program_id=$1 and a.action='program_leader_granted'",
        [fixture.target.intended_program_id],
      )
    ).rows[0];
    await syntheticAdmin(
      "update public.audit_events set reason='synthetic tampered provenance' where id=$1",
      [event.id],
    );
    try {
      await expect(setup().run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    } finally {
      await syntheticAdmin("update public.audit_events set reason=$2 where id=$1", [
        event.id,
        event.reason,
      ]);
    }
    expect(await counts()).toEqual(noRows);
  });
  it("atomically registers one exact manifest reference and immutable audit using a distinct grantor", async () => {
    const s = setup();
    const receipt = await s.run(request(), signal());
    expect(receipt.status).toBe("registered");
    expect(await counts()).toEqual({ audits: 1, registrations: 1, gates: 0 });
    const row = (
      await admin.query(`select r.*, a.approved_scope from private.media_cutover_target_registrations r
      join private.media_cutover_approval_audits a on a.id=r.approval_audit_reference`)
    ).rows[0];
    expect(row).toMatchObject({
      survey_id: fixture.target.survey_id,
      revision: "1",
      intended_manifest_revision: "9",
      manifest_digest_sha256: fixture.target.manifest_digest_sha256,
      actor_auth_subject: fixture.owner,
      approval_audit_reference: receipt.approval_audit_id,
    });
    expect(
      (
        await admin.query("select actor_participant_id from public.audit_events where id=$1", [
          row.program_authority_audit_reference,
        ])
      ).rows[0].actor_participant_id,
    ).toBe(fixture.grantorParticipant);
    expect(JSON.stringify(row.approved_scope)).not.toMatch(
      /Bearer|verified_auth_expires_at|storage_path/,
    );
    expect(s.transport).toHaveBeenCalledTimes(3);
    for (const table of [
      "cutover_readiness_artifacts",
      "media_storage_seals",
      "legacy_survey_cutover_completions",
    ])
      expect((await admin.query(`select count(*)::int n from private.${table}`)).rows[0].n).toBe(0);
  });
  it("reconciles the same operation and refuses changed reuse or a second operation at the same revision", async () => {
    const s = setup();
    const first = await s.run(request(), signal());
    expect(await s.run(request(), signal())).toEqual({ ...first, status: "replayed" });
    await expect(
      s.run(request({ ...fixture.target, approval_revision: 2 }), signal()),
    ).rejects.toThrow("m6_approval_rejected");
    await expect(
      s.run(request({ ...fixture.target, operation_id: randomUUID() }), signal()),
    ).rejects.toThrow("m6_approval_rejected");
    expect(await counts()).toEqual({ audits: 1, registrations: 1, gates: 0 });
  });
  it("serializes two simultaneous identical requests into one registration and one replay", async () => {
    const s = setup();
    const receipts = await Promise.all([s.run(request(), signal()), s.run(request(), signal())]);
    expect(receipts.map((r) => r.status).sort()).toEqual(["registered", "replayed"]);
    expect(receipts[0].approval_audit_id).toBe(receipts[1].approval_audit_id);
    expect(await counts()).toEqual({ audits: 1, registrations: 1, gates: 0 });
  });
  it("rejects one of two competing operations for the same Survey/revision", async () => {
    const s = setup();
    const results = await Promise.allSettled([
      s.run(request(), signal()),
      s.run(request({ ...fixture.target, operation_id: randomUUID() }), signal()),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await counts()).toEqual({ audits: 1, registrations: 1, gates: 0 });
  });
  it("requires live binding epoch and exact Site generation", async () => {
    await expect(
      setup({ context: { binding_epoch: 999 } }).run(request(), signal()),
    ).rejects.toThrow("m6_approval_rejected");
    await expect(
      setup().run(request({ ...fixture.target, site_role_generation: 999 }), signal()),
    ).rejects.toThrow("m6_approval_rejected");
    expect(await counts()).toEqual(noRows);
  });
  it("refuses revoked Program authority and does not replay a prior receipt after revocation", async () => {
    const s = setup();
    await s.run(request(), signal());
    await syntheticAdmin(
      "update public.program_roles set revoked_at=now(),revoke_reason='synthetic revoke',revoked_by_participant_id=$2 where program_id=$1",
      [fixture.target.intended_program_id, fixture.grantorParticipant],
    );
    try {
      await expect(s.run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    } finally {
      await syntheticAdmin(
        "update public.program_roles set revoked_at=null,revoke_reason=null,revoked_by_participant_id=null where program_id=$1",
        [fixture.target.intended_program_id],
      );
    }
    expect(await counts()).toEqual({ audits: 1, registrations: 1, gates: 0 });
  });
  it("rejects deleted Accounts and revoked Site authority", async () => {
    const s = setup();
    await syntheticAdmin("update auth.users set deleted_at=now() where id=$1", [fixture.owner]);
    try {
      await expect(s.run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    } finally {
      await syntheticAdmin("update auth.users set deleted_at=null where id=$1", [fixture.owner]);
    }
    await syntheticAdmin(
      "update public.site_roles set status='revoked',revoked_at=now(),revoked_by_participant_id=$2,revoke_reason='synthetic revoke' where site_id=$1 and participant_id=$3",
      [fixture.target.site_id, fixture.grantorParticipant, fixture.ownerParticipant],
    );
    try {
      await expect(s.run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    } finally {
      await syntheticAdmin(
        "update public.site_roles set status='active',revoked_at=null,revoked_by_participant_id=null,revoke_reason=null where site_id=$1 and participant_id=$2",
        [fixture.target.site_id, fixture.ownerParticipant],
      );
    }
    expect(await counts()).toEqual(noRows);
  });
  it("refuses tampered M6-A/B/C material and a mismatching or superseding M1 reference", async () => {
    const material = structuredClone(fixture.material);
    material.manifests[0].manifest_digest_sha256 = "ff".repeat(32);
    await expect(setup({ material }).run(request(), signal())).rejects.toThrow(
      "m6_approval_rejected",
    );
    for (const revision of [9, 10]) {
      await admin.query(
        `insert into private.cutover_readiness_artifacts
        (survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
        values($1,$2,$3,1,$4,clock_timestamp())`,
        [fixture.target.survey_id, fixture.target.intended_program_id, revision, "ee".repeat(32)],
      );
      await expect(setup().run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    }
    expect(await counts()).toEqual(noRows);
  });
  it("rolls back both audit and ledger when the post-lock Auth check fails", async () => {
    const s = setup({ failRecheck: true });
    await expect(s.run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    expect(s.transport).toHaveBeenCalledTimes(3);
    expect(await counts()).toEqual(noRows);
  });
  it("rolls back both rows and the consumed gate on a DB error after ledger INSERT", async () => {
    await admin.query(`create function private.m6_test_fail_after_insert() returns trigger language plpgsql as $$
      begin raise exception 'synthetic fault after registration'; end $$;
      create trigger m6_test_fail_after_insert after insert on private.media_cutover_target_registrations
      for each row execute function private.m6_test_fail_after_insert();`);
    try {
      await expect(setup().run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    } finally {
      await admin.query(
        "drop trigger m6_test_fail_after_insert on private.media_cutover_target_registrations; drop function private.m6_test_fail_after_insert()",
      );
    }
    expect(await counts()).toEqual(noRows);
  });
  it("does not admit general roles, administrator connections, forged GUCs or direct zero-row DML", async () => {
    const db = await admin.connect();
    try {
      await db.query("begin");
      for (const role of ["anon", "authenticated", "service_role", "m6_approval_writer"]) {
        expect(
          (
            await db.query(
              "select has_function_privilege($1,'private.register_m6_survey_approval(jsonb,jsonb)','EXECUTE') ok",
              [role],
            )
          ).rows[0].ok,
        ).toBe(role === "m6_approval_writer");
        for (const table of [
          "media_cutover_target_registrations",
          "media_cutover_approval_audits",
          "m6_approval_insert_gate",
        ])
          for (const permission of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"])
            expect(
              (
                await db.query("select has_table_privilege($1,$2,$3) ok", [
                  role,
                  `private.${table}`,
                  permission,
                ])
              ).rows[0].ok,
            ).toBe(false);
        await db.query("savepoint role_attempt");
        await db.query(`set local role ${role}`);
        await expect(
          db.query("select private.register_m6_survey_approval('{}','{}')"),
        ).rejects.toMatchObject({ code: "42501" });
        await db.query("rollback to savepoint role_attempt");
      }
      await db.query("select set_config('satoyama.m6_approved','true',true)");
      for (const sql of [
        "insert into private.media_cutover_target_registrations select * from private.media_cutover_target_registrations where false",
        "insert into private.media_cutover_approval_audits select * from private.media_cutover_approval_audits where false",
        "update private.media_cutover_target_registrations set revision=revision where false",
        "delete from private.media_cutover_approval_audits where false",
        "truncate private.media_cutover_target_registrations cascade",
        "select private.register_m6_survey_approval('{}','{}')",
      ]) {
        await db.query("savepoint denied");
        await expect(db.query(sql)).rejects.toMatchObject({ code: "42501" });
        await db.query("rollback to savepoint denied");
      }
    } finally {
      await db.query("rollback");
      db.release();
    }
    const dedicated = new Client({ connectionString });
    try {
      await dedicated.connect();
      await dedicated.query("begin; set local role m6_approval_writer");
      await expect(
        dedicated.query("select * from private.m6_approval_insert_gate"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await dedicated.end();
    }
    expect(await counts()).toEqual(noRows);
  });
  it("rejects a LOGIN with an additional server role instead of reusing M4 credentials", async () => {
    await admin.query(`grant media_delivery_server to ${login}`);
    try {
      await expect(setup().run(request(), signal())).rejects.toThrow("m6_approval_rejected");
    } finally {
      await admin.query(`revoke media_delivery_server from ${login}`);
    }
    expect(await counts()).toEqual(noRows);
  });
});
