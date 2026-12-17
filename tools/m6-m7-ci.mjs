// Disposable CI/local runner only. No linked project, Hosted credential, public
// operator interface, persistent LOGIN, or changes to cutover/migration logic.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "pg";

const root = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
export async function captured(command, args, options = {}) {
  try {
    return (await exec(command, args, { maxBuffer: 8 * 1024 * 1024, ...options })).stdout;
  } catch {
    // Never forward child logs, command arguments, URLs or credential-bearing
    // error objects to Actions logs/artifacts, even on setup/test/cleanup failure.
    throw new Error("m6_ci_child_failed");
  }
}
export function requireReport(report, expected, files) {
  if (
    report.success !== true ||
    report.numTotalTests !== expected ||
    report.numPassedTests !== expected ||
    report.numFailedTests !== 0 ||
    report.numPendingTests !== 0 ||
    report.numTodoTests !== 0 ||
    report.numFailedTestSuites !== 0 ||
    report.numPendingTestSuites !== 0 ||
    report.testResults?.length !== files.length ||
    report.testResults.some(
      (r) =>
        r.status !== "passed" ||
        !files.includes(path.resolve(r.name)) ||
        r.assertionResults.some((a) => a.status !== "passed"),
    ) ||
    new Set(report.testResults.map((r) => path.resolve(r.name))).size !== files.length ||
    report.testResults.reduce((n, r) => n + r.assertionResults.length, 0) !== expected
  )
    throw new Error("m6_ci_test_count_or_skip_rejected");
}
export function requireLocalStatus(status) {
  const api = new URL(status.API_URL),
    db = new URL(status.DB_URL);
  if (
    api.href !== "http://127.0.0.1:55521/" ||
    db.hostname !== "127.0.0.1" ||
    db.port !== "55522" ||
    db.pathname !== "/postgres" ||
    db.search ||
    db.hash ||
    !["postgres:", "postgresql:"].includes(db.protocol) ||
    !status.ANON_KEY ||
    !status.SERVICE_ROLE_KEY
  )
    throw new Error("m6_ci_loopback_required");
}

async function main() {
  const projectId = `satoyama-m6m7-ci-${randomBytes(6).toString("hex")}`;
  const temp = await mkdtemp(path.join(tmpdir(), "satoyama-m6m7-ci-"));
  const ownedTemp = await realpath(temp);
  // Strip inherited Supabase/DB credentials. CLI cwd is a fresh private temp
  // project with no .env or remote link; commands always name that project.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/SUPABASE|DATABASE_URL|M6_M7_RUNTIME_FILE|^OP[12]_|^PG|^RLS_/i.test(key),
    ),
  );
  const cli = path.join(root, "node_modules/supabase/dist/supabase.js");
  const cliRun = (args) =>
    captured(process.execPath, [cli, ...args, "--workdir", temp], {
      cwd: temp,
      env,
      timeout: 300000,
    });
  let stage = "setup",
    started = false,
    success = false;
  try {
    await cp(path.join(root, "supabase/migrations"), path.join(temp, "supabase/migrations"), {
      recursive: true,
    });
    let config = await readFile(path.join(root, "supabase/config.toml"), "utf8");
    config = config
      .replace(/^project_id = .*$/m, `project_id = "${projectId}"`)
      .replace(/\b5432([0-9])\b/g, "5552$1")
      .replace(/^sql_paths = \["\.\/seed\.sql"\]$/m, "sql_paths = []");
    if (config.match(/^project_id = "([^"]+)"$/m)?.[1] !== projectId)
      throw new Error("isolated project configuration required");
    await writeFile(path.join(temp, "supabase/config.toml"), config, { mode: 0o600 });
    stage = "local Supabase start";
    started = true; // Also clean up a partially started project on failure.
    await cliRun([
      "start",
      "--exclude",
      "studio,postgres-meta,realtime,imgproxy,logflare,vector,edge-runtime,supavisor",
    ]);
    const status = JSON.parse(await cliRun(["status", "-o", "json"]));
    requireLocalStatus(status);
    stage = "synthetic roles";
    const suffix = randomBytes(6).toString("hex");
    const admin = `m6_ci_admin_${suffix}`,
      writer = `m6_ci_writer_${suffix}`;
    const adminPassword = randomBytes(24).toString("hex"),
      writerPassword = randomBytes(24).toString("hex");
    // Fixture administrator only; the operation LOGIN has exactly the existing
    // NOLOGIN writer membership and no inheritance, admin flags or direct DML.
    const sql = `create role ${admin} login superuser password '${adminPassword}';
      create role ${writer} login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password '${writerPassword}';
      grant m6_approval_writer to ${writer};`;
    await new Promise((resolve, reject) => {
      const child = execFile(
        "docker",
        [
          "exec",
          "-i",
          `supabase_db_${projectId}`,
          "psql",
          "-v",
          "ON_ERROR_STOP=1",
          "-U",
          "supabase_admin",
          "-d",
          "postgres",
        ],
        { env, timeout: 30000 },
        (error) => (error ? reject(new Error("m6_ci_provision_failed")) : resolve()),
      );
      child.stdin.end(sql);
    });
    const dbUrl = (user, password, database = "postgres") =>
      `postgresql://${user}:${password}@127.0.0.1:55522/${database}`;
    const adminUrl = dbUrl(admin, adminPassword),
      writerUrl = dbUrl(writer, writerPassword);
    const db = new Client({ connectionString: adminUrl });
    await db.connect();
    try {
      const role = (
        await db.query(
          `select rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
        (select array_agg(r.rolname::text order by r.rolname) from pg_auth_members m join pg_roles r on r.oid=m.roleid where m.member=p.oid) memberships,
        has_table_privilege(p.oid,'private.media_cutover_target_registrations','INSERT') ledger_write
        from pg_roles p where rolname=$1`,
          [writer],
        )
      ).rows[0];
      if (
        !role.rolcanlogin ||
        role.rolinherit ||
        role.rolsuper ||
        role.rolcreatedb ||
        role.rolcreaterole ||
        role.rolreplication ||
        role.rolbypassrls ||
        role.ledger_write ||
        JSON.stringify(role.memberships) !== JSON.stringify(["m6_approval_writer"])
      )
        throw new Error("unsafe writer role");
    } finally {
      await db.end();
    }
    console.log("M6/M7: loopback-only runtime and least-privilege writer verified");
    const runtimeFile = path.join(temp, "runtime.json");
    await writeFile(
      runtimeFile,
      JSON.stringify({
        projectUrl: status.API_URL,
        publishableKey: status.ANON_KEY,
        serviceKey: status.SERVICE_ROLE_KEY,
        adminUrl,
        writerUrl,
      }),
      { mode: 0o600 },
    );
    const runTests = async (project, expected, files, extraEnv) => {
      const output = path.join(temp, `${project}.json`);
      let childFailed = false;
      await captured(
        process.execPath,
        [
          path.join(root, "node_modules/vitest/vitest.mjs"),
          "run",
          "--project",
          project,
          "--reporter=json",
          `--outputFile=${output}`,
        ],
        { cwd: root, env: { ...env, CI: "true", ...extraEnv }, timeout: 300000 },
      ).catch(() => {
        childFailed = true;
      });
      const report = JSON.parse(await readFile(output, "utf8"));
      if (childFailed) {
        // Static test titles and numeric counts only, never assertion values,
        // stack traces, child streams or database errors containing credentials.
        console.error(
          `${project}: passed=${report.numPassedTests}, failed=${report.numFailedTests}, skipped=${report.numPendingTests}`,
        );
        for (const result of report.testResults ?? [])
          for (const assertion of result.assertionResults ?? [])
            if (assertion.status === "failed") {
              console.error(`Failed test: ${assertion.title}`);
              // OP-1 test diagnostics consist solely of closed enum/probe names.
              const probe = assertion.failureMessages?.join("\n").match(/OP[12]_PROBE_[A-Z_a-z]+/);
              if (probe) console.error(probe[0]);
            }
        throw new Error("m6_ci_tests_failed");
      }
      requireReport(
        report,
        expected,
        files.map((f) => path.join(root, f)),
      );
      console.log(`${project}: PASS ${expected}, FAIL 0, SKIP 0, TODO 0`);
    };
    stage = "M6/M7 integration";
    await runTests("m6m7", 17, ["tests/m6m7/cutover.test.ts"], { M6_M7_RUNTIME_FILE: runtimeFile });
    stage = "media disposal exact Storage and fixed DB closure";
    await runTests("media-disposal", 3, ["tests/m6m7/media-disposal.test.ts"], {
      M6_M7_RUNTIME_FILE: runtimeFile,
    });
    success = true;
  } catch {
    console.error(`M6/M7 CI FAILED during ${stage}; private child output withheld`);
  } finally {
    try {
      if (started) await cliRun(["stop", "--no-backup"]);
    } catch {
      success = false;
      console.error("M6/M7 disposable project cleanup FAILED");
    }
    try {
      // Remove only the exact directory created by this invocation, never a
      // repository, attachment directory, inherited path or existing project.
      if (
        (await realpath(temp)) !== ownedTemp ||
        path.dirname(temp) !== path.resolve(tmpdir()) ||
        !path.basename(temp).startsWith("satoyama-m6m7-ci-")
      )
        throw new Error("unsafe cleanup path");
      await rm(temp, { recursive: true, force: true });
      console.log("M6/M7: disposable project, runtime and reports removed");
    } catch {
      success = false;
      console.error("M6/M7 CI cleanup FAILED; no private output emitted");
    }
  }
  if (!success) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    console.error("Unexpected arguments for the local M6/M7 checks");
    process.exitCode = 2;
  } else {
    await main();
  }
}
