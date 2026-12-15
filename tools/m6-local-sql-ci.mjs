// Run only the local SQL fixtures in a NEW database on the existing CI service.
// The preceding RLS database is never reset, migrated, or used as a fixture DB.
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { captured, requireReport } from "./m6-m7-ci.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const writerMigration = "20261027005036_m6_d_atomic_approval_writer.sql";
const roleName = "m6_approval_writer";
const readerRole = "op1_cutover_reader";
const readerMigration = "20261031110724_op1_dedicated_reader.sql";
const deleteRole = "test_delete_server";
const migrationRoles = new Map([
  [writerMigration, roleName],
  [readerMigration, readerRole],
  ["20261113060524_test_delete_no_media_engine.sql", deleteRole],
]);
const ownedRoles = [roleName, readerRole, deleteRole];
const identitySql = `select current_database() name,inet_server_addr()::text host,
  inet_server_port() port,(select oid from pg_database where datname=current_database()) oid,
  (select oid from pg_roles where rolname=current_user) creator,
  (select system_identifier::text from pg_control_system()) cluster`;
const connect = async (url) => {
  const db = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30000,
  });
  db.on("error", () => undefined);
  await db.connect();
  return db;
};

export async function clusterSnapshot(db) {
  // pg_roles exposes no password hashes. Keep this in memory, never in logs.
  return JSON.stringify([
    (await db.query("select to_jsonb(r) row from pg_roles r order by oid")).rows,
    (await db.query("select to_jsonb(m) row from pg_auth_members m order by oid")).rows,
  ]);
}
export function dedicatedSqlUrl(source, name) {
  const url = new URL(source);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !url.username ||
    !url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/satoyama_rls_test" ||
    !/^m6_local_sql_[a-f0-9]{16}_test$/.test(name)
  )
    throw new Error("explicit local CI database and fresh target required");
  url.pathname = `/${name}`;
  return url.href;
}
export async function sourceSnapshot(db) {
  // Read-only, complete row digests plus schema definitions. No raw science,
  // identities, keys, credentials or assertion values are written to a report.
  await db.query("begin read only");
  try {
    const tables = (
      await db.query(`select n.nspname,c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in('public','private','auth','storage','extensions') and c.relkind='r' order by 1,2`)
    ).rows;
    const rows = [];
    for (const t of tables) {
      const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
      rows.push(
        (
          await db.query(`select count(*)::text n,md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text,'[]')) digest
        from ${quote(t.nspname)}.${quote(t.relname)} t`)
        ).rows[0],
      );
    }
    const catalog = [];
    for (const query of [
      "select oid,relname,relnamespace,relkind,relowner,relacl,relrowsecurity,relforcerowsecurity from pg_class where relnamespace in(select oid from pg_namespace where nspname in('public','private','auth','storage','extensions')) order by oid",
      "select oid,nspname,nspowner,nspacl from pg_namespace where nspname in('public','private','auth','storage','extensions') order by oid",
      "select to_jsonb(a) row from pg_attribute a where attrelid in(select oid from pg_class where relnamespace in(select oid from pg_namespace where nspname in('public','private','auth','storage','extensions'))) and attnum>0 order by attrelid,attnum",
      "select oid,pg_get_functiondef(oid) definition,proacl,proowner from pg_proc where prokind='f' and pronamespace in(select oid from pg_namespace where nspname in('public','private','auth','storage','extensions')) order by oid",
      "select to_jsonb(t) row from pg_trigger t order by oid",
      "select to_jsonb(p) row from pg_policy p order by oid",
      "select to_jsonb(c) row from pg_constraint c order by oid",
    ])
      catalog.push((await db.query(query)).rows);
    return JSON.stringify({ tables, rows, catalog });
  } finally {
    await db.query("rollback");
  }
}
// The migration's CREATE ROLE and the private provenance receipt commit in the
// SAME transaction. Absence-before / a matching name alone is not ownership.
async function prepareTarget(target, proofSchema, nonce, source, targetOid, onProof) {
  await target.query(await readFile(path.join(root, "tests/rls/supabase-shim.sql"), "utf8"));
  const files = (await readdir(path.join(root, "supabase/migrations")))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = await readFile(path.join(root, "supabase/migrations", file), "utf8");
    if (!migrationRoles.has(file)) {
      await target.query(sql);
      continue;
    }
    if (!/\bcommit;\s*$/i.test(sql)) throw new Error("m6_sql_migration_boundary");
    try {
      // Keep the checked-in BEGIN and all DDL verbatim; only defer COMMIT until
      // our disposable-target receipt is inserted. No production SQL is edited.
      await target.query(sql.replace(/\bcommit;\s*$/i, ""));
      if (file === writerMigration)
        await target.query(`create schema ${proofSchema}; revoke all on schema ${proofSchema} from public;
        create table ${proofSchema}.ownership(role_oid oid,creator_oid oid,db_oid oid,backend integer,nonce text,role_state jsonb);
        revoke all on ${proofSchema}.ownership from public`);
      const proof = (
        await target.query(
          `insert into ${proofSchema}.ownership
          select oid,(select oid from pg_roles where rolname=current_user),$1,pg_backend_pid(),$2,to_jsonb(r)
          from pg_roles r where rolname=$3 returning *`,
          [targetOid, nonce, migrationRoles.get(file)],
        )
      ).rows[0];
      if (!proof || proof.creator_oid !== source.creator)
        throw new Error("m6_sql_role_provenance_missing");
      onProof(proof); // Also retain the expected OID if COMMIT acknowledgement is lost.
      await target.query("commit");
    } catch (error) {
      await target.query("rollback").catch(() => undefined);
      throw error;
    }
  }
}

export async function verifyOwnedRole(db, proof, expected, targetOid) {
  if (
    !proof ||
    JSON.stringify(proof) !== JSON.stringify(expected) ||
    (targetOid !== null && proof.db_oid !== targetOid)
  )
    throw new Error("m6_sql_role_provenance_mismatch");
  const ownedName = proof.role_state?.rolname;
  if (!ownedRoles.includes(ownedName)) throw new Error("m6_sql_role_identity_mismatch");
  const role = (
    await db.query("select to_jsonb(r) state from pg_roles r where rolname=$1", [ownedName])
  ).rows[0]?.state;
  if (
    !role ||
    JSON.stringify(role) !== JSON.stringify(proof.role_state) ||
    Number(role.oid) !== proof.role_oid ||
    role.rolcanlogin ||
    role.rolinherit ||
    role.rolsuper ||
    role.rolcreatedb ||
    role.rolcreaterole ||
    role.rolreplication ||
    role.rolbypassrls
  )
    throw new Error("m6_sql_role_identity_mismatch");
  if (
    (
      await db.query("select 1 from pg_auth_members where roleid=$1 or member=$1 or grantor=$1", [
        role.oid,
      ])
    ).rowCount
  )
    throw new Error("m6_sql_role_membership_conflict");
  if (
    (
      await db.query(
        `select 1 from pg_shdepend where refclassid='pg_authid'::regclass
    and refobjid=$1 and ($2::oid is null or (dbid<>$2::oid and not
      (classid='pg_database'::regclass and objid=$2::oid and deptype='a')))`,
        [role.oid, targetOid],
      )
    ).rowCount
  )
    throw new Error("m6_sql_role_dependency_conflict");
}

export async function dropOwnedRole(db, proof, expected) {
  await db.query("begin");
  try {
    // Prevent role/membership changes between the final check and DROP.
    await db.query("lock table pg_authid,pg_auth_members in share row exclusive mode");
    await verifyOwnedRole(db, proof, expected, null);
    const dropSql = {
      m6_approval_writer: "drop role m6_approval_writer",
      op1_cutover_reader: "drop role op1_cutover_reader",
      test_delete_server: "drop role test_delete_server",
    }[proof.role_state.rolname];
    if (!dropSql) throw new Error("m6_sql_role_identity_mismatch");
    await db.query(dropSql);
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}

// Export the lifecycle for real PostgreSQL regressions; the callback is always
// awaited and must release all child clients before returning or throwing.
export async function withSqlDatabase(sourceUrl, run) {
  const name = `m6_local_sql_${randomBytes(8).toString("hex")}_test`;
  const nonce = randomBytes(16).toString("hex"),
    proofSchema = `m6_ci_${randomBytes(8).toString("hex")}`;
  let db,
    targetOid,
    before,
    rolesBefore,
    proof,
    source,
    locked = false,
    failed = false;
  const proofs = new Map();
  try {
    const target = dedicatedSqlUrl(sourceUrl, name);
    db = await connect(sourceUrl);
    source = (await db.query(identitySql)).rows[0];
    if (source.name !== "satoyama_rls_test") throw new Error("wrong source database");
    // Advisory locks are database-scoped. Every runner is restricted to this
    // exact source DB, hence the same lock serializes the whole service lifecycle.
    locked = (await db.query("select pg_try_advisory_lock(674216,60327) locked")).rows[0].locked;
    if (!locked) throw new Error("m6_sql_runner_busy");
    rolesBefore = await clusterSnapshot(db);
    if (
      (await db.query("select 1 from pg_roles where rolname=any($1::text[])", [ownedRoles]))
        .rowCount
    )
      throw new Error("m6_sql_existing_role_refused");
    before = await sourceSnapshot(db);
    if ((await db.query("select 1 from pg_database where datname=$1", [name])).rowCount)
      throw new Error("target database exists");
    // Fixed generated identifier; no DROP/IF EXISTS, source schema manipulation,
    // inherited target name or URL-provided SQL identifiers are accepted.
    await db.query(`create database "${name}" template template0`);
    targetOid = (await db.query("select oid from pg_database where datname=$1", [name])).rows[0]
      .oid;
    const check = await connect(target);
    try {
      const actual = (await check.query(identitySql)).rows[0];
      const empty = (
        await check.query(
          "select count(*)::int n from pg_class where relnamespace in(select oid from pg_namespace where nspname in('public','private','auth','storage','extensions')) and relkind='r'",
        )
      ).rows[0].n;
      if (
        actual.name !== name ||
        actual.oid !== targetOid ||
        actual.oid === source.oid ||
        actual.host !== source.host ||
        actual.port !== source.port ||
        actual.cluster !== source.cluster ||
        actual.creator !== source.creator ||
        empty !== 0
      )
        throw new Error("fresh same-service target verification failed");
      await prepareTarget(check, proofSchema, nonce, source, targetOid, (p) => {
        proofs.set(p.role_state.rolname, p);
        if (p.role_state.rolname === roleName) proof = p;
      });
    } finally {
      await check.end();
    }
    await run(target, proof);
  } catch {
    failed = true;
  } finally {
    try {
      if (targetOid) {
        const actual = (await db.query("select oid from pg_database where datname=$1", [name]))
          .rows[0];
        if (actual?.oid !== targetOid || name === source.name)
          throw new Error("cleanup identity mismatch");
        const roles = (
          await db.query("select rolname,oid from pg_roles where rolname=any($1::text[])", [
            ownedRoles,
          ])
        ).rows;
        if (roles.length) {
          const check = await connect(dedicatedSqlUrl(sourceUrl, name));
          try {
            const stored = (await check.query(`select * from ${proofSchema}.ownership`)).rows;
            if (stored.length !== roles.length || stored.length !== proofs.size)
              throw new Error("m6_sql_role_provenance_missing");
            for (const role of roles) {
              const receipt = stored.find((p) => p.role_oid === role.oid);
              await verifyOwnedRole(db, receipt, proofs.get(role.rolname), targetOid);
            }
          } finally {
            await check.end();
          }
        } else if (proofs.size) throw new Error("m6_sql_owned_role_disappeared");
        // No FORCE, no backend termination, only the exact DB created here.
        await db.query(`drop database "${name}"`);
        for (const role of roles)
          await dropOwnedRole(db, proofs.get(role.rolname), proofs.get(role.rolname));
      }
    } catch {
      failed = true;
    }
    try {
      if (before && (await sourceSnapshot(db)) !== before) throw new Error("source changed");
      if (rolesBefore && (await clusterSnapshot(db)) !== rolesBefore)
        throw new Error("cluster roles changed");
    } catch {
      failed = true;
    }
    await db?.end().catch(() => {
      failed = true;
    }); // Releases the session lock.
  }
  if (failed) throw new Error("m6_sql_run_or_cleanup_failed");
}

export async function runSqlTests(target) {
  let temp;
  try {
    temp = await mkdtemp(path.join(tmpdir(), "satoyama-m6-sql-report-"));
    const output = path.join(temp, "results.json");
    await captured(
      process.execPath,
      [
        path.join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "--project",
        "m6-local-sql",
        "--reporter=json",
        `--outputFile=${output}`,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          CI: "true",
          DATABASE_URL: target,
          RLS_M4_DATABASE_URL: target,
          RLS_TEST_MODE: "shim",
          RLS_CONTRACT_PHASE: "after-m6",
        },
        timeout: 300000,
      },
    );
    requireReport(
      JSON.parse(await readFile(output, "utf8")),
      23,
      ["tests/rls/first-survey-preflight.test.ts", "tests/rls/m6-atomic-writer.test.ts"].map((f) =>
        path.join(root, f),
      ),
    );
    console.log("m6-local-sql: PASS 23, FAIL 0, SKIP 0");
  } finally {
    if (temp) {
      if (
        path.dirname(temp) !== path.resolve(tmpdir()) ||
        !path.basename(temp).startsWith("satoyama-m6-sql-report-")
      )
        throw new Error("unsafe report cleanup");
      await rm(temp, { recursive: true, force: true });
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await withSqlDatabase(process.env.DATABASE_URL, runSqlTests).then(
    () =>
      console.log(
        "M6 SQL: dedicated DB/role removed; source rows/schema and cluster roles/memberships unchanged",
      ),
    () => {
      console.error(
        "M6 SQL run/cleanup FAILED; private output withheld; unproven resources are never dropped",
      );
      process.exitCode = 1;
    },
  );
