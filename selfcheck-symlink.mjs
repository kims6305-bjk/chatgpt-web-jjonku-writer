#!/usr/bin/env node
// Symlink guard check for server.mjs, in its own throwaway repo. Your repo and config are not touched.
// usage: node selfcheck-symlink.mjs
import { spawnSync } from "node:child_process";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = path.dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), "writer-symlink-"));
try {
  const repo = path.join(dir, "repo");
  const outside = path.join(dir, "outside");
  mkdirSync(path.join(repo, "docs"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, "private.txt"), "private");
  writeFileSync(path.join(repo, "docs/ok.md"), "fine");
  const git = (...a) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo }).status, 0, `git ${a[0]}`);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  git("checkout", "-qb", "chatgpt/probe");
  symlinkSync(outside, path.join(repo, "out"));
  symlinkSync(path.join(outside, "missing.txt"), path.join(repo, "dangling"));
  symlinkSync(".git", path.join(repo, "gitlink"));
  symlinkSync("docs", path.join(repo, "inside"));
  const config = path.join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ repo_root: repo, base_branch: "main", checks: {} }));

  // [tool, path, expected error] — null means the call must succeed
  const cases = [
    ["repo_read", "out/private.txt", /escapes repo/],
    ["repo_write", "out/new.txt", /escapes repo/],
    ["repo_write", "out/new/deep.txt", /escapes repo/],
    ["repo_write", "dangling", /ENOENT/],
    ["repo_read", "gitlink/config", /protected path/],
    ["repo_read", "inside/ok.md", null],
    ["repo_write", "new/deep.md", null],
  ];
  const input = cases.map(([name, p], id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { path: p, content: "x" } } })).join("\n") + "\n";
  const r = spawnSync("node", [path.join(HOME, "server.mjs")], { input, encoding: "utf8", env: { ...process.env, WRITER_CONFIG: config } });
  const replies = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(replies.length, cases.length, `missing replies: ${r.stderr}`);
  cases.forEach(([name, p, want], i) => {
    const got = replies[i].error?.message;
    if (want) assert.match(got ?? "(allowed)", want, `${name} ${p} must be refused`);
    else assert.equal(got, undefined, `${name} ${p} must work`);
  });
  for (const f of ["new.txt", "new", "missing.txt"]) assert.ok(!existsSync(path.join(outside, f)), `${f} was created outside the repo`);
  console.log(`SYMLINK PASS (${cases.length} cases): links cannot leave the repo or reach .git`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
