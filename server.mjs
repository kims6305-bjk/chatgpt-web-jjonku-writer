#!/usr/bin/env node
// stdio MCP "git writer": the smallest server that lets web ChatGPT touch ONE repo over a tunnel.
// No shell exposure. Only whitelisted check commands and fixed git/gh subcommands run.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, lstatSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CFG_PATH =
  process.env.WRITER_CONFIG ??
  path.join(path.dirname(fileURLToPath(import.meta.url)), "writer.config.json");
const CFG = JSON.parse(readFileSync(CFG_PATH, "utf8"));
const ROOT = path.resolve(CFG.repo_root);
const READ_ONLY = CFG.read_only === true;
const PREFIX = CFG.branch_prefix ?? "chatgpt/";
const CHECKS = CFG.checks ?? {};           // {name: ["cmd","arg",...]}
// optional {inbox: "/abs/requests.jsonl", notify: ["cmd", ...]} — task text goes to notify on stdin
const HANDOFF = CFG.handoff?.inbox ? { ...CFG.handoff, inbox: path.resolve(CFG.handoff.inbox) } : null;
const DENY = (CFG.deny_paths ?? [".github/workflows"]).map((p) => p.replace(/\/+$/, "").toLowerCase());

const fail = (m) => { throw new Error(m); };

// Follow symlinks before checking: a link inside the repo may point outside it. Dangling links throw.
function realish(p) {
  if (lstatSync(p, { throwIfNoEntry: false })) return realpathSync(p);
  return path.join(realish(path.dirname(p)), path.basename(p));
}

function safePath(rel) {
  const lexical = path.resolve(ROOT, rel);
  if (lexical !== ROOT && !lexical.startsWith(ROOT + path.sep)) fail(`path escapes repo: ${rel}`);
  checkInside(ROOT, lexical, rel);
  return checkInside(realpathSync(ROOT), realish(lexical), rel);
}

function checkInside(ROOT, abs, rel) {
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) fail(`path escapes repo: ${rel}`);
  const r = path.relative(ROOT, abs);
  // .git is always off limits: a file in .git/hooks would run on commit. Compare in lower case (macOS/Windows ignore case).
  const low = r.toLowerCase();
  if (low.split(path.sep).includes(".git") || DENY.some((d) => low === d || low.startsWith(d + path.sep))) fail(`protected path: ${r}`);
  return abs;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, shell: false, encoding: "utf8", maxBuffer: 8e6, ...opts });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  return { code: r.status, stdout: (r.stdout || "").slice(-60000), stderr: (r.stderr || "").slice(-20000) };
}

function currentBranch() {
  return run("git", ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
}
function requireWorkBranch() {
  const b = currentBranch();
  if (!b.startsWith(PREFIX)) fail(`refuse: branch '${b}' is not ${PREFIX}*`);
  return b;
}

const BASE = CFG.base_branch;
const CHECK_NAMES = Object.keys(CHECKS);
const ann = (title, ro, destructive, idempotent, openWorld) =>
  ({ title, readOnlyHint: ro, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: openWorld });
const REL = "Repo-relative file path (e.g. 'src/app.py'). Paths escaping the repo root, inside .git or under deny_paths are refused.";

const TOOLS = {
  repo_read: {
    readOnly: true,
    annotations: ann("Read repo file", true, false, true, false),
    desc:
      "Return the full UTF-8 text of one file in the configured repo, as it is in the working tree of the current branch. " +
      "Read-only; works on any branch. Use repo_search first when you do not know the path. Fails if the file does not exist.",
    schema: { type: "object", properties: { path: { type: "string", description: REL } }, required: ["path"] },
    fn: ({ path: p }) => readFileSync(safePath(p), "utf8"),
  },
  repo_search: {
    readOnly: true,
    annotations: ann("Search repo", true, false, true, false),
    desc:
      "Search tracked files of the repo with `git grep -n` and return matching lines as 'path:line:text', or '(no match)'. " +
      "Read-only. Use it to locate code before repo_read; untracked files are not searched and long output is truncated to the last 60 KB.",
    schema: {
      type: "object",
      properties: { pattern: { type: "string", description: "git grep pattern (basic regex, case-sensitive), e.g. 'def main' or 'TODO'." } },
      required: ["pattern"],
    },
    fn: ({ pattern }) => run("git", ["grep", "-n", "--", pattern]).stdout || "(no match)",
  },
  repo_write: {
    annotations: ann("Write repo file", false, true, true, false),
    desc:
      `Create or overwrite one file with the given full content (no patching or appending); parent directories are created. ` +
      `Refused unless the current branch starts with '${PREFIX}', so call branch_start first; the base branch is never written. ` +
      `Changes stay local and uncommitted until commit_push. Review them with git_diff.`,
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: REL },
        content: { type: "string", description: "Complete new file content (UTF-8). Replaces the whole file." },
      },
      required: ["path", "content"],
    },
    fn: ({ path: p, content }) => {
      requireWorkBranch();
      const abs = safePath(p);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      return `wrote ${p} (${content.length} bytes)`;
    },
  },
  branch_start: {
    annotations: ann("Start work branch", false, true, false, true),
    desc:
      `Start a task: fetch origin/${BASE} and check out '${PREFIX}<name>' from it (git checkout -B, so an existing local branch of that name is reset). ` +
      `Must be called before repo_write, commit_push, pr_create or pr_merge, which only work on ${PREFIX}* branches. ` +
      `Needs network access to origin; returns git's output.`,
    schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: `Branch name; '${PREFIX}' is prepended if missing. Allowed characters: letters, digits, _ . / -. Example: 'fix-login'.`,
        },
      },
      required: ["name"],
    },
    fn: ({ name }) => {
      const b = name.startsWith(PREFIX) ? name : PREFIX + name;
      if (!/^[\w./-]+$/.test(b)) fail("bad branch name");
      run("git", ["fetch", "origin", CFG.base_branch]);
      const r = run("git", ["checkout", "-B", b, `origin/${CFG.base_branch}`]);
      return `${r.stdout}${r.stderr}`;
    },
  },
  git_diff: {
    readOnly: true,
    annotations: ann("Show working diff", true, false, true, false),
    desc:
      "Return `git diff HEAD`: all uncommitted changes (staged and unstaged) to tracked files, or '(clean)'. " +
      "Read-only. Use after repo_write and before commit_push to review edits; brand-new untracked files are not shown.",
    schema: { type: "object", properties: {} },
    fn: () => run("git", ["diff", "HEAD"]).stdout || "(clean)",
  },
  run_check: {
    annotations: ann("Run configured check", false, false, true, false),
    desc:
      `Run one check command preconfigured by the repo owner (tests, lint, build) in the repo root and return 'exit=<code>' plus stdout/stderr. ` +
      `Arbitrary commands are refused. Use before commit_push to verify changes. Available: ${CHECK_NAMES.join(", ") || "(none)"}.`,
    schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of a configured check (see the tool description).",
          ...(CHECK_NAMES.length ? { enum: CHECK_NAMES } : {}),
        },
      },
      required: ["name"],
    },
    fn: ({ name }) => {
      const c = CHECKS[name] ?? fail(`unknown check: ${name}`);
      const r = run(c[0], c.slice(1));
      return `exit=${r.code}\n${r.stdout}\n${r.stderr}`;
    },
  },
  commit_push: {
    annotations: ann("Commit and push", false, false, false, true),
    desc:
      `Stage every change (git add -A), commit with the message, and push the current ${PREFIX}* branch to origin (never --force). ` +
      `Refused on any other branch. Call after git_diff and run_check; then pr_create. Returns commit and push exit codes and output.`,
    schema: {
      type: "object",
      properties: { message: { type: "string", description: "Commit message; first line is the subject, e.g. 'fix: handle empty input'." } },
      required: ["message"],
    },
    fn: ({ message }) => {
      const b = requireWorkBranch();
      run("git", ["add", "-A"]);
      const c = run("git", ["commit", "-m", message]);
      const p = run("git", ["push", "-u", "origin", b]); // no --force, ever
      return `commit exit=${c.code}\n${c.stdout}\npush exit=${p.code}\n${p.stderr}`;
    },
  },
  pr_create: {
    annotations: ann("Open pull request", false, false, true, true),
    desc:
      `Open a GitHub pull request (via gh) from the current ${PREFIX}* branch into ${BASE}; if one already exists, return its URL instead. ` +
      `Call after commit_push has pushed the branch. Refused on other branches. Does not merge; use pr_merge for that.`,
    schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Pull request title." },
        body: { type: "string", description: "Pull request description (Markdown). Optional; defaults to empty." },
      },
      required: ["title"],
    },
    fn: ({ title, body }) => {
      requireWorkBranch();
      const r = run("gh", ["pr", "create", "--base", CFG.base_branch, "--title", title, "--body", body ?? ""]);
      if (r.code !== 0 && /already exists/i.test(r.stderr)) return run("gh", ["pr", "view", "--json", "url"]).stdout;
      return `${r.stdout}${r.stderr}`;
    },
  },
  pr_merge: {
    annotations: ann("Merge pull request", false, true, true, true),
    desc:
      `Enable auto squash-merge (gh pr merge --squash --auto --delete-branch) for the current ${PREFIX}* branch's PR: GitHub merges it into ${BASE} ` +
      `once required checks pass, then deletes the remote branch. This is the only path to ${BASE}. Call last, after pr_create. Refused on other branches.`,
    schema: { type: "object", properties: {} },
    fn: () => {
      requireWorkBranch();
      const r = run("gh", ["pr", "merge", "--squash", "--delete-branch", "--auto"]);
      return `exit=${r.code}\n${r.stdout}${r.stderr}`;
    },
  },
  handoff: {
    annotations: ann("Hand off to local agent", false, false, false, true),
    desc:
      "Hand a task to the user's local agent on this machine. Nothing runs: the task is queued and the user " +
      "is notified; it is executed only after the user approves it on their side. Use when the user asks to " +
      "pass work to their local agent, or the task needs the machine itself (files outside the repo, services).",
    schema: {
      type: "object",
      properties: { task: { type: "string", description: "Self-contained task: context, goal, done-criteria. Trimmed and truncated to 3500 characters." } },
      required: ["task"],
    },
    fn: ({ task }) => {
      const t = String(task ?? "").trim().slice(0, 3500);
      if (!t) fail("empty task");
      const id = Date.now().toString(36);
      mkdirSync(path.dirname(HANDOFF.inbox), { recursive: true });
      writeFileSync(HANDOFF.inbox, JSON.stringify({ id, ts: new Date().toISOString(), task: t }) + "\n", { flag: "a" });
      // Human gate: never execute here. Web content can steer the model (prompt injection),
      // so the only side effect is a queue line + a notification the user must act on.
      if (HANDOFF.notify?.length) {
        const body = `Handoff request #${id}\n\n${t}\n\nApprove with: approve #${id}`;
        const r = spawnSync(HANDOFF.notify[0], HANDOFF.notify.slice(1), { input: body, encoding: "utf8", timeout: 60000 });
        if (r.error || r.status !== 0) fail(`queued #${id}, but notify failed: ${(r.stderr || r.error?.message || "").slice(-300)}`);
      }
      return `queued #${id}. The user must approve it before anything runs.`;
    },
  },
};
if (!HANDOFF) delete TOOLS.handoff;

// ---- minimal MCP stdio (JSON-RPC 2.0, line-delimited) ----
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function handle(req) {
  const { id, method, params } = req;
  if (method === "initialize")
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "webgpt-git-writer", version: "1" },
      instructions: READ_ONLY
        ? "Read-only access to one git repo: use repo_search to find code, repo_read to read files, git_diff to see uncommitted changes."
        : `Edits one git repo through pull requests. Workflow: branch_start -> repo_write -> git_diff -> run_check -> commit_push -> pr_create -> pr_merge. ` +
          `All writes happen on ${PREFIX}* branches; ${BASE} is never written directly and only changes through pr_merge. Paths are repo-relative.`,
    };
  if (method === "tools/list")
    return {
      tools: Object.entries(TOOLS)
        .filter(([, t]) => !READ_ONLY || t.readOnly)
        .map(([name, t]) => ({
          name,
          description: t.desc,
          inputSchema: t.schema,
          annotations: t.annotations,
        })),
    };
  if (method === "tools/call") {
    const t = TOOLS[params.name] ?? fail(`unknown tool: ${params.name}`);
    if (READ_ONLY && !t.readOnly) fail(`tool unavailable in read-only mode: ${params.name}`);
    return { content: [{ type: "text", text: String(t.fn(params.arguments ?? {})) }] };
  }
  fail(`unknown method: ${method}`);
}

let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    if (req.id === undefined) continue; // notification
    try {
      send({ jsonrpc: "2.0", id: req.id, result: handle(req) });
    } catch (e) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: e.message } });
    }
  }
});

if (!existsSync(ROOT)) { console.error(`repo_root missing: ${ROOT}`); process.exit(2); }
