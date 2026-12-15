import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captured, requireLocalStatus, requireReport } from "./m6-m7-ci.mjs";
import { dedicatedSqlUrl } from "./m6-local-sql-ci.mjs";

test("SQL routing accepts only the explicit local source and generated dedicated database", () => {
  const source = "postgresql://fixture:dummy@127.0.0.1:55594/satoyama_rls_test";
  const name = "m6_local_sql_0123456789abcdef_test";
  const target = new URL(dedicatedSqlUrl(source, name));
  assert.equal(target.host, new URL(source).host);
  assert.equal(target.pathname, `/${name}`);
  for (const invalid of [
    source.replace("127.0.0.1", "example.invalid"),
    source.replace("satoyama_rls_test", "postgres"),
    `${source}?host=example.invalid`,
  ])
    assert.throws(() => dedicatedSqlUrl(invalid, name));
  for (const invalid of [
    "satoyama_rls_test",
    "postgres",
    "m6_local_sql_test",
    `${name};drop database postgres`,
  ])
    assert.throws(() => dedicatedSqlUrl(source, invalid));
});

const root = fileURLToPath(new URL("../", import.meta.url));
const file = path.join(root, "tests/m6m7/cutover.test.ts");
const report = () => ({
  success: true,
  numTotalTests: 13,
  numPassedTests: 13,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
  numFailedTestSuites: 0,
  numPendingTestSuites: 0,
  testResults: [
    {
      name: file,
      status: "passed",
      assertionResults: Array.from({ length: 13 }, () => ({ status: "passed" })),
    },
  ],
});
test("requires exact successful assertions, zero skips/todos and the intended file", () => {
  requireReport(report(), 13, [file]);
  for (const modify of [
    (r) => {
      r.numTotalTests = 0;
      r.numPassedTests = 0;
    },
    (r) => {
      r.numPendingTests = 13;
    },
    (r) => {
      r.numTodoTests = 1;
    },
    (r) => {
      r.numFailedTests = 1;
    },
    (r) => {
      r.testResults[0].assertionResults[0].status = "pending";
    },
    (r) => {
      r.testResults[0].name = path.join(root, "unrelated.test.ts");
    },
    (r) => {
      r.testResults = [];
    },
    (r) => {
      r.testResults[0].assertionResults.pop();
    },
  ]) {
    const changed = report();
    modify(changed);
    assert.throws(() => requireReport(changed, 13, [file]));
  }
});
test("rejects remote or mismatched Auth/Storage/DB status before any login", () => {
  const status = {
    API_URL: "http://127.0.0.1:55521",
    DB_URL: "postgresql://fixture:dummy@127.0.0.1:55522/postgres",
    ANON_KEY: "dummy",
    SERVICE_ROLE_KEY: "dummy",
  };
  requireLocalStatus(status);
  for (const changed of [
    { ...status, API_URL: "https://example.invalid" },
    { ...status, API_URL: "http://127.0.0.1:54321" },
    { ...status, DB_URL: "postgresql://fixture:dummy@example.invalid:55522/postgres" },
    { ...status, DB_URL: `${status.DB_URL}?host=example.invalid` },
    { ...status, SERVICE_ROLE_KEY: "" },
  ])
    assert.throws(() => requireLocalStatus(changed));
});
test("failed children cannot forward credential-bearing output", async () => {
  await assert.rejects(
    captured(process.execPath, ["-e", "console.error('synthetic-secret-marker');process.exit(7)"]),
    (error) => error.message === "m6_ci_child_failed" && error.cause === undefined,
  );
});
test("CI without runtime fails collection instead of silently skipping", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "satoyama-m6m7-ci-guard-"));
  try {
    const output = path.join(temp, "missing.json");
    const env = { ...process.env, CI: "true" };
    delete env.M6_M7_RUNTIME_FILE;
    await assert.rejects(
      captured(
        process.execPath,
        [
          path.join(root, "node_modules/vitest/vitest.mjs"),
          "run",
          "--project",
          "m6m7",
          "--reporter=json",
          `--outputFile=${output}`,
        ],
        { cwd: root, env },
      ),
    );
    const result = JSON.parse(await readFile(output, "utf8"));
    assert.equal(result.success, false);
    assert.equal(result.numPassedTests, 0);
    assert.match(result.testResults[0].message, /M6_M7_RUNTIME_FILE is required in CI/);
  } finally {
    assert.equal(path.dirname(temp), path.resolve(tmpdir()));
    await rm(temp, { recursive: true, force: true });
  }
});
