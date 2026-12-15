import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const shaPattern = /^[0-9a-f]{40}$/;
const zeroSha = "0".repeat(40);
const absent = "0".repeat(40);

// Git refusals (missing history, unreadable objects, etc.) are expected full-CI
// fallbacks. Process launch errors/signals and programming errors must fail the job.
function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`git terminated by ${result.signal}`);
  return result.status === 0 ? result.stdout : null;
}

function isMarkdown(path) {
  return /^(?:[^/]+\.md|docs\/(?:[^/]+\/)*[^/]+\.md)$/.test(path);
}

function isText(bytes) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && !text.startsWith("#!");
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

function changeRange({ cwd, eventName, event, sha, ref }) {
  const unavailable = (reason) => ({ reason });
  let base;
  let head;
  if (eventName === "pull_request") {
    base = event.pull_request?.base?.sha;
    head = event.pull_request?.head?.sha;
  } else if (eventName === "push" && ref === "refs/heads/main") {
    if (event.forced !== false) return unavailable("forced or unknown push state");
    base = event.before;
    head = sha;
    if (event.after !== head) return unavailable("push after does not match github.sha");
  } else {
    return unavailable("unsupported event/ref");
  }
  if (
    !shaPattern.test(base ?? "") ||
    !shaPattern.test(head ?? "") ||
    base === zeroSha ||
    head === zeroSha
  ) {
    return unavailable("invalid or zero SHA");
  }
  const shallow = git(cwd, ["rev-parse", "--is-shallow-repository"]);
  if (!shallow || shallow.toString().trim() !== "false") {
    return unavailable("incomplete history");
  }
  for (const commit of [base, head]) {
    if (!git(cwd, ["cat-file", "-e", `${commit}^{commit}`])) {
      return unavailable("missing commit");
    }
  }
  if (eventName === "pull_request") {
    const ancestors = git(cwd, ["merge-base", "--all", base, head]);
    const bases = ancestors?.toString().trim().split("\n");
    if (bases?.length !== 1 || !shaPattern.test(bases[0])) {
      return unavailable("missing or ambiguous merge base");
    }
    base = bases[0];
  }
  if (!git(cwd, ["merge-base", "--is-ancestor", base, head])) {
    return unavailable("non-fast-forward or unverifiable ancestry");
  }

  // Raw, NUL-delimited records preserve whitespace/special characters. Disabling
  // renames/copies exposes both the deleted old path and the added new path.
  const diff = git(cwd, [
    "diff",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "-z",
    base,
    head,
    "--",
  ]);
  if (!diff?.length) return unavailable("empty or unavailable diff");
  let fields;
  try {
    fields = new TextDecoder("utf-8", { fatal: true }).decode(diff).split("\0");
  } catch (error) {
    if (error instanceof TypeError) return unavailable("invalid UTF-8 diff");
    throw error;
  }
  if (fields.pop() !== "" || fields.length % 2 !== 0) {
    return unavailable("unrecognized diff records");
  }
  const records = [];
  for (let i = 0; i < fields.length; i += 2) {
    const record = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMD])$/.exec(fields[i]);
    if (!record || !fields[i + 1]) return unavailable("unrecognized change");
    const [, oldMode, newMode, oldOid, newOid, status] = record;
    const validSide = (mode, oid) =>
      (mode === "000000" && oid === absent) || (mode === "100644" && oid !== absent);
    if (
      !validSide(oldMode, oldOid) ||
      !validSide(newMode, newOid) ||
      (status === "A" && (oldMode !== "000000" || newMode !== "100644")) ||
      (status === "D" && (oldMode !== "100644" || newMode !== "000000")) ||
      (status === "M" && (oldMode !== "100644" || newMode !== "100644"))
    ) {
      return unavailable("unsupported file type or mode");
    }
    records.push({ path: fields[i + 1], oldOid, newOid });
  }
  return { base, head, records };
}

function classifyDocs(cwd, { base, head, records, reason }) {
  const full = (reason) => ({ docs_only: false, reason });
  if (!records) return full(reason);
  for (const { path, oldOid, newOid } of records) {
    if (!isMarkdown(path)) return full("non-Markdown path");
    for (const oid of [oldOid, newOid]) {
      if (oid === absent) continue;
      const blob = git(cwd, ["cat-file", "blob", oid]);
      if (!blob || !isText(blob)) return full("binary or unreadable Markdown");
    }
  }
  return { docs_only: true, diff_base: base, diff_head: head, reason: "Markdown only" };
}

function isStagedDraft({ cwd, eventName, event, sha, ref }, { base, head, records }) {
  const pr = event.pull_request;
  if (
    eventName !== "pull_request" ||
    pr?.draft !== true ||
    ref !== `refs/pull/${event.number}/merge` ||
    !shaPattern.test(sha ?? "") ||
    !records ||
    records.some(({ path }) => !/^(src|tests)\//.test(path)) ||
    base !== pr.base.sha
  )
    return false;

  // The PR diff is safe to stage only when it covers the same snapshot as
  // the synthetic merge commit and the PR head includes the current base.
  const merge = git(cwd, ["rev-list", "--parents", "-n", "1", sha]);
  if (merge?.toString().trim() !== `${sha} ${base} ${head}`) return false;
  const trailer = git(cwd, [
    "log",
    "-1",
    "--format=%(trailers:key=CI-Stage,valueonly,unfold=true)",
    head,
  ]);
  return trailer?.toString().trim() === "true";
}

export function classifyChanges(input) {
  const range = changeRange(input);
  const docs = classifyDocs(input.cwd, range);
  if (!docs.docs_only && isStagedDraft(input, range)) return { ...docs, draft_staged: true };
  return docs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = classifyChanges({
    cwd: process.cwd(),
    eventName: process.env.GITHUB_EVENT_NAME,
    event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
    sha: process.env.GITHUB_SHA,
    ref: process.env.GITHUB_REF,
  });
  console.log(JSON.stringify(result));
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `docs_only=${result.docs_only}\ndiff_base=${result.diff_base ?? ""}\ndiff_head=${result.diff_head ?? ""}\ndraft_staged=${result.draft_staged === true}\n`,
  );
}
