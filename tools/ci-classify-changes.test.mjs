import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { classifyChanges } from "./ci-classify-changes.mjs";

const cwd = mkdtempSync(join(tmpdir(), "ci-classifier-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const identity = {
  GIT_AUTHOR_NAME: "CI test",
  GIT_AUTHOR_EMAIL: "ci@example.invalid",
  GIT_COMMITTER_NAME: "CI test",
  GIT_COMMITTER_EMAIL: "ci@example.invalid",
};
function git(args, input) {
  const result = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, ...identity },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
git(["init", "--quiet"]);
git(["config", "core.autocrlf", "false"]);
// These fixtures never check files out; permit Git tree names forbidden by NTFS.
git(["config", "core.protectNTFS", "false"]);
// Build actual trees/commits without depending on OS symlink/chmod support.
function commit(files, parent, message = "fixture\n") {
  git(["read-tree", "--empty"]);
  for (const [path, value] of Object.entries(files)) {
    const {
      mode = "100644",
      content = "text\n",
      oid,
    } = typeof value === "string" ? { content: value } : value;
    const object = oid ?? git(["hash-object", "-w", "--stdin"], content);
    git(["update-index", "--add", "--cacheinfo", mode, object, path]);
  }
  const tree = git(["write-tree"]);
  return git(["commit-tree", tree, ...(parent ? ["-p", parent] : [])], message);
}
const original = { "README.md": "old\n", "src/a.ts": "code\n" };
const base = commit(original);
const docs = commit({ ...original, "README.md": "updated\n" }, base);
function classify(head, options = {}) {
  const { eventName = "push", before = base, event = {}, ...rest } = options;
  return classifyChanges({
    cwd,
    eventName,
    sha: head,
    ref: "refs/heads/main",
    event: {
      before,
      after: head,
      forced: false,
      pull_request: { base: { sha: before }, head: { sha: head } },
      ...event,
    },
    ...rest,
  });
}

test("PR Markdown and main push Markdown use the verified range", () => {
  for (const eventName of ["pull_request", "push"]) {
    assert.deepEqual(classify(docs, { eventName }), {
      docs_only: true,
      diff_base: base,
      diff_head: docs,
      reason: "Markdown only",
    });
  }
});

test("PR uses merge-base, excluding unrelated changes on the base branch", () => {
  const advancedBase = commit({ ...original, "src/new.ts": "new code\n" }, base);
  assert.equal(classify(docs, { eventName: "pull_request", before: advancedBase }).diff_base, base);
});

test("CRLF Markdown is ordinary text", () => {
  assert.equal(classify(commit({ ...original, "README.md": "new\r\n" }, base)).docs_only, true);
});

test("multi-commit push covers first before through final after", () => {
  const final = commit({ ...original, "docs/nested/a.md": "new\n" }, docs);
  assert.equal(classify(final).docs_only, true);
  assert.equal(classify(final).diff_base, base);
  const code = commit({ ...original, "src/a.ts": "changed\n" }, base);
  const mixed = commit({ ...original, "src/a.ts": "changed\n", "a.md": "doc\n" }, code);
  assert.equal(classify(mixed).docs_only, false);
});

for (const path of [
  "src/a.ts",
  ".github/workflows/ci.yml",
  "docs/test.mjs",
  "docs/input.sql",
  "docs/input.csv",
  "nested/a.md",
  "pnpm-lock.yaml",
]) {
  test(`non-doc path forces full CI: ${path}`, () => {
    const head = commit({ ...original, [path]: "changed\n" }, base);
    assert.equal(classify(head).docs_only, false);
  });
}

test("Markdown rename/delete and special filenames are safely delimited", () => {
  const oddName = "docs/space tab\tline\n[日本語] $name.md";
  const head = commit({ "src/a.ts": "code\n", [oddName]: "old\n" }, base);
  assert.equal(classify(head).docs_only, true);
});

test("code renamed to Markdown retains the old path and forces full CI", () => {
  const head = commit({ "README.md": "old\n", "docs/a.md": "code\n" }, base);
  assert.equal(classify(head).docs_only, false);
});

for (const [name, value] of [
  ["executable mode", { mode: "100755" }],
  ["symlink", { mode: "120000", content: "../src/a.ts" }],
  ["submodule", { mode: "160000", oid: base }],
  ["NUL binary", { content: Buffer.from([0, 1, 2]) }],
  ["invalid UTF-8 binary", { content: Buffer.from([255, 254]) }],
  ["script shebang", { content: "#!/bin/sh\necho test\n" }],
]) {
  test(`${name} under a Markdown path forces full CI`, () => {
    assert.equal(classify(commit({ ...original, "docs/a.md": value }, base)).docs_only, false);
  });
}

test("old file mode/content also checked when deleting or replacing", () => {
  for (const value of [
    { mode: "100755" },
    { mode: "120000", content: "target" },
    { content: Buffer.from([0, 1]) },
  ]) {
    const old = commit({ ...original, "docs/a.md": value }, base);
    assert.equal(classify(commit(original, old), { before: old }).docs_only, false);
    const regular = commit({ ...original, "docs/a.md": "text\n" }, old);
    assert.equal(classify(regular, { before: old }).docs_only, false);
  }
});

test("empty, zero/invalid/missing SHA, forced/divergent pushes and unknown events close", () => {
  const unrelated = commit({ "a.md": "unrelated\n" });
  for (const [head, options] of [
    [base, {}],
    [docs, { before: "0".repeat(40) }],
    [docs, { before: "--help" }],
    [docs, { before: "f".repeat(40) }],
    ["invalid", {}],
    [docs, { event: { after: base } }],
    [docs, { event: { forced: true } }],
    [docs, { event: { forced: undefined } }],
    [unrelated, {}],
    [unrelated, { eventName: "pull_request" }],
    [docs, { eventName: "workflow_dispatch" }],
    [docs, { ref: "refs/heads/claude/test" }],
  ]) {
    assert.equal(classify(head, options).docs_only, false);
  }
});

test("shallow history falls back to full CI", () => {
  writeFileSync(join(cwd, ".git", "shallow"), `${docs}\n`);
  try {
    assert.equal(classify(docs).docs_only, false);
  } finally {
    rmSync(join(cwd, ".git", "shallow"));
  }
});

test("missing tree makes diff unavailable and falls back to full CI", () => {
  const head = commit({ ...original, "missing.md": "unique tree\n" }, base);
  const tree = git(["rev-parse", `${head}^{tree}`]);
  rmSync(join(cwd, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
  assert.equal(classify(head).docs_only, false);
});

const stageTrailer = "checkpoint\n\nCI-Stage: true\n";

function classifyDraft(head, { before = base, draft = true, sha } = {}) {
  const tree = git(["merge-tree", "--write-tree", before, head]);
  const merge = sha ?? git(["commit-tree", tree, "-p", before, "-p", head], "PR merge\n");
  return classify(head, {
    eventName: "pull_request",
    sha: merge,
    ref: "refs/pull/1/merge",
    event: {
      number: 1,
      pull_request: { draft, base: { sha: before }, head: { sha: head } },
    },
  });
}

test("Draft can stage a marked checkpoint and runs full CI on the final unmarked HEAD", () => {
  const files = { ...original, "src/a.ts": "revised\n", "tests/a.test.ts": "test\n" };
  const staged = commit(files, base, stageTrailer);
  const final = commit(files, staged, "final\n");
  assert.equal(classifyDraft(staged).docs_only, false);
  assert.equal(classifyDraft(staged).draft_staged, true);
  assert.equal(classifyDraft(final).docs_only, false);
  assert.equal(classifyDraft(final).draft_staged, undefined);
  assert.equal(classifyDraft(staged, { draft: false }).draft_staged, undefined);
  assert.equal(classifyDraft(staged, { sha: staged }).draft_staged, undefined);
  assert.equal(classifyDraft(docs).docs_only, true);
});

test("an advanced base requires full CI until it is included in the Draft HEAD", () => {
  const files = { ...original, "src/a.ts": "revised\n" };
  const baseFiles = { ...original, "src/from-base.ts": "new base code\n" };
  const staged = commit(files, base, stageTrailer);
  const newerBase = commit(baseFiles, base);
  const stale = classifyDraft(staged, { before: newerBase });
  assert.equal(stale.docs_only, false);
  assert.equal(stale.draft_staged, undefined);
  const updatedHead = commit({ ...baseFiles, "src/a.ts": "revised\n" }, newerBase, stageTrailer);
  assert.equal(classifyDraft(updatedHead, { before: newerBase }).draft_staged, true);
});

test("workflow, configuration, outside paths and special file modes keep Draft CI full", () => {
  for (const [path, content] of [
    [".github/workflows/ci.yml", "workflow\n"],
    ["pnpm-lock.yaml", "dependencies\n"],
    ["README.md", "documentation\n"],
    ["src/executable", { mode: "100755" }],
  ]) {
    const head = commit(
      { ...original, "src/a.ts": "revised\n", [path]: content },
      base,
      stageTrailer,
    );
    const result = classifyDraft(head);
    assert.equal(result.docs_only, false, path);
    assert.equal(result.draft_staged, undefined, path);
  }
});

const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const docsCommand = workflow.match(/        run: (git diff .*--check.*)/)[1];
const gateSection = workflow.split("  ci-gate:\n")[1];
const gate = gateSection.split("        run: |\n")[1].replace(/^          /gm, "");
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
function shell(script, env) {
  const result = spawnSync(bash, ["-c", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  return result;
}
const success = {
  CLASSIFY_RESULT: "success",
  DOCS_ONLY: "false",
  DRAFT_STAGED: "false",
  DOCS_RESULT: "skipped",
  CHECKS_RESULT: "success",
  RLS_SUPABASE_RESULT: "success",
  RLS_POSTGRES_RESULT: "success",
};

test("staged Draft skips full jobs and the actual gate fails with a checkpoint summary", () => {
  for (const job of ["checks", "rls-supabase", "rls-postgres"]) {
    const section = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
    assert.match(section, /if: .*outputs\.draft_staged != 'true'/);
  }
  const result = shell(gate, {
    ...success,
    DRAFT_STAGED: "true",
    CHECKS_RESULT: "skipped",
    RLS_SUPABASE_RESULT: "skipped",
    RLS_POSTGRES_RESULT: "skipped",
    GITHUB_STEP_SUMMARY: "draft-summary.md",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(readFileSync(join(cwd, "draft-summary.md"), "utf8"), /Draft checkpoint only/);
  assert.notEqual(shell(gate, { ...success, DRAFT_STAGED: "true" }).status, 0);
});
test("actual docs-check command uses classifier outputs and rejects whitespace errors", () => {
  assert.match(workflow, /BASE_SHA: \$\{\{ needs.classify-changes.outputs.diff_base \}\}/);
  assert.match(workflow, /HEAD_SHA: \$\{\{ needs.classify-changes.outputs.diff_head \}\}/);
  for (const eventName of ["pull_request", "push"]) {
    const bad = commit({ ...original, "README.md": "bad trailing space \n" }, base);
    const result = classify(bad, { eventName });
    assert.equal(result.docs_only, true);
    const checked = shell(docsCommand, { BASE_SHA: result.diff_base, HEAD_SHA: result.diff_head });
    assert.notEqual(checked.status, 0, checked.stdout);
    assert.notEqual(
      shell(gate, { ...success, DOCS_ONLY: "true", DOCS_RESULT: "failure" }).status,
      0,
    );
  }
});

test("actual always() gate requires classification and every required job to succeed", () => {
  assert.match(gateSection, /    if: always\(\)/);
  assert.equal(shell(gate, success).status, 0);
  const docsSuccess = {
    ...success,
    DOCS_ONLY: "true",
    DOCS_RESULT: "success",
    CHECKS_RESULT: "skipped",
    RLS_SUPABASE_RESULT: "skipped",
    RLS_POSTGRES_RESULT: "skipped",
  };
  assert.equal(shell(gate, docsSuccess).status, 0);
  for (const status of ["failure", "cancelled", "skipped", ""]) {
    for (const env of [success, docsSuccess]) {
      assert.notEqual(shell(gate, { ...env, CLASSIFY_RESULT: status }).status, 0);
    }
    assert.notEqual(shell(gate, { ...docsSuccess, DOCS_RESULT: status }).status, 0);
    for (const job of ["CHECKS_RESULT", "RLS_SUPABASE_RESULT", "RLS_POSTGRES_RESULT"]) {
      assert.notEqual(shell(gate, { ...success, [job]: status }).status, 0);
    }
  }
});

test("classifier CLI emits outputs; unexpected errors fail without a fallback output", () => {
  const script = fileURLToPath(new URL("./ci-classify-changes.mjs", import.meta.url));
  const eventPath = join(cwd, "event.json");
  const output = join(cwd, "output");
  const env = {
    ...process.env,
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: docs,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: output,
  };
  writeFileSync(eventPath, JSON.stringify({ before: base, after: docs, forced: false }));
  const run = (overrides = {}) =>
    spawnSync(process.execPath, [script], { cwd, env: { ...env, ...overrides }, encoding: "utf8" });
  assert.equal(run().status, 0);
  assert.equal(
    readFileSync(output, "utf8"),
    `docs_only=true\ndiff_base=${base}\ndiff_head=${docs}\ndraft_staged=false\n`,
  );
  writeFileSync(output, "");
  assert.notEqual(run({ PATH: "", Path: "" }).status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
  writeFileSync(eventPath, "invalid JSON");
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
});
