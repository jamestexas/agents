// The `hud remote` verbs and the two existing verbs that call them: `hud sync`
// pushes when [remote] is set, and `hud pull` pulls every remote read store.
// Every case runs against a file:// remote and a tmp cache.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const HUD_CLI = path.join(MACHINERY, "hud");

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-rcli-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function hud(root, args, env = {}) {
  return spawnSync("bash", [HUD_CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, HUD_ROOT: root, HUD_PORT: "1", ...env },
  });
}

/** Two machines sharing one file:// remote: `a` writes, `b` reads a's prefix. */
function machines(t) {
  const bucket = tmp(t, "bucket");
  const cache = tmp(t, "cache");
  const a = tmp(t, "a");
  const b = tmp(t, "b");
  fs.mkdirSync(path.join(a, "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(a, "projects", "p", "CONTEXT.md"), "---\ntitle: from a\ntype: context\nstatus: active\n---\n");
  fs.writeFileSync(path.join(a, "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\nhost = "a"\n`);
  fs.mkdirSync(path.join(b, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(b, "hud.toml"), `[read.a]\nremote = "a"\n`);
  fs.writeFileSync(path.join(b, "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\nhost = "b"\n`);
  return { bucket, cache, a, b, env: { HUD_REMOTE_CACHE: cache } };
}

test("hud remote push, then hud remote pull on the other machine, makes a's tree readable on b", (t) => {
  const m = machines(t);
  const p = hud(m.a, ["remote", "push"], m.env);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /pushed a: 1 sent/);
  assert.equal(fs.existsSync(path.join(m.bucket, "hosts", "a", "hud.local.toml")), false);

  const q = hud(m.b, ["remote", "pull"], m.env);
  assert.equal(q.status, 0, q.stderr);
  assert.match(q.stdout, /pulled a: 1 fetched/);
  assert.equal(
    fs.readFileSync(path.join(m.cache, "a", "current", "projects", "p", "CONTEXT.md"), "utf8").includes("from a"),
    true,
  );
});

test("hud remote with no [remote] says how to set it up and exits 0", (t) => {
  const root = tmp(t, "root");
  const r = hud(root, ["remote", "push"], { HUD_REMOTE_CACHE: tmp(t, "cache") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no \[remote\] url/);
});

test("hud remote push --dry-run sends nothing", (t) => {
  const m = machines(t);
  const r = hud(m.a, ["remote", "push", "--dry-run"], m.env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would push a: 1 to send/);
  assert.deepEqual(fs.readdirSync(m.bucket), []);
});

test("a failed pull exits 1, names the store and keeps going for the rest", (t) => {
  const m = machines(t);
  fs.writeFileSync(path.join(m.b, "hud.toml"), `[read.a]\nremote = "a"\n\n[read.ghost]\nremote = "ghost"\n`);
  hud(m.a, ["remote", "push"], m.env);
  const r = hud(m.b, ["remote", "pull"], m.env);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /pulled a: 1 fetched/);
  assert.match(r.stdout, /failed ghost: .*nothing under hosts\/ghost\//);
});

test("hud remote run --once pushes, pulls and records each result for hud remote status", (t) => {
  const m = machines(t);
  hud(m.a, ["remote", "push"], m.env);
  const r = hud(m.b, ["remote", "run", "--once"], m.env);
  assert.equal(r.status, 0, r.stderr);

  const s = hud(m.b, ["remote", "status", "--json"], m.env);
  assert.equal(s.status, 0, s.stderr);
  const st = JSON.parse(s.stdout);
  assert.equal(st.push.ok, true);
  assert.equal(st.pull.a.ok, true);
  assert.equal(typeof st.pull.a.at, "string");
});

test("hud pull pulls remote stores and does not try to git-pull their cache", (t) => {
  const m = machines(t);
  hud(m.a, ["remote", "push"], m.env);
  const r = hud(m.b, ["pull"], m.env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /pulled a: 1 fetched/);
  assert.doesNotMatch(r.stdout, /not a git repository/);
});

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "hud test",
  GIT_AUTHOR_EMAIL: "hud-test@example.invalid",
  GIT_COMMITTER_NAME: "hud test",
  GIT_COMMITTER_EMAIL: "hud-test@example.invalid",
};

function gitTree(t, m) {
  spawnSync("git", ["-C", m.a, "init", "-q", "-b", "main"], { env: { ...process.env, ...GIT_ENV } });
  fs.writeFileSync(path.join(m.a, ".gitignore"), ".generated/\n_hud\nhud.local.toml\n");
}

test("hud sync pushes to the remote after committing, and is not local-only", (t) => {
  const m = machines(t);
  gitTree(t, m);
  const r = hud(m.a, ["sync"], { ...m.env, ...GIT_ENV });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /pushed a: 1 sent/); // .gitignore is a dotfile, so not sent
  assert.doesNotMatch(r.stdout, /local-only/);
  assert.equal(fs.existsSync(path.join(m.bucket, "hosts", "a", "projects", "p", "CONTEXT.md")), true);
});

test("hud sync --dry-run names the push and sends nothing", (t) => {
  const m = machines(t);
  gitTree(t, m);
  const r = hud(m.a, ["sync", "--dry-run"], { ...m.env, ...GIT_ENV });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /would push a:/);
  assert.deepEqual(fs.readdirSync(m.bucket), []);
});

test("a failed push makes hud sync exit 1 and keeps the commit", (t) => {
  const m = machines(t);
  gitTree(t, m);
  fs.writeFileSync(path.join(m.a, "hud.local.toml"), `[remote]\nurl = "nope://x"\nhost = "a"\n`);
  const r = hud(m.a, ["sync"], { ...m.env, ...GIT_ENV });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /failed push a: .*not supported/);
  const log = spawnSync("git", ["-C", m.a, "log", "--oneline"], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  assert.notEqual(log.stdout.trim(), "");
});

test("hud status lists a remote store with its host and its last pull", (t) => {
  const m = machines(t);
  hud(m.a, ["remote", "push"], m.env);
  hud(m.b, ["remote", "pull"], m.env);
  const r = hud(m.b, ["status"], m.env);
  assert.match(r.stdout, /a\s+remote\s+hosts\/a\/ — pulled ok at \S+/);

  const j = JSON.parse(hud(m.b, ["status", "--json"], m.env).stdout);
  const st = j.stores.find((s) => s.name === "a");
  assert.equal(st.remote, "a");
  assert.equal(st.status, "ok");
});

test("hud status shows a remote store that has never been pulled as not pulled", (t) => {
  const m = machines(t);
  const j = JSON.parse(hud(m.b, ["status", "--json"], m.env).stdout);
  const st = j.stores.find((s) => s.name === "a");
  assert.equal(st.status, "not pulled");
  assert.equal(j.stores.filter((s) => s.status === "ignored").length, 0);
});

// A tree that is not a git repository is skipped, not archived. status said
// "ok" and named a bundle that was never made, and the loop treated the skip
// as the day's archive, so a tree made a repository that day waited for the
// next one.
test("a skipped archive reads as skipped in status, with no bundle named", (t) => {
  const m = machines(t);
  const r = hud(m.a, ["remote", "run", "--once"], m.env);
  assert.equal(r.status, 0, r.stderr + r.stdout);

  const s = hud(m.a, ["remote", "status"], m.env);
  assert.match(s.stdout, /archive\s+skipped\s.*not a git repository/);
  assert.doesNotMatch(s.stdout, /\.bundle/);
  const j = JSON.parse(hud(m.a, ["remote", "status", "--json"], m.env).stdout);
  assert.match(j.archive.skipped, /not a git repository/);
  assert.equal(j.archive.name, undefined);
});

test("a skip is not the day's archive: the next cycle archives once the tree has a commit", (t) => {
  const m = machines(t);
  assert.equal(hud(m.a, ["remote", "run", "--once"], m.env).status, 0);
  assert.equal(fs.existsSync(path.join(m.bucket, "archive")), false);

  const git = (...args) => spawnSync("git", ["-C", m.a, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  assert.equal(git("commit", "-qm", "first").status, 0);

  const r = hud(m.a, ["remote", "run", "--once"], m.env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(fs.readdirSync(path.join(m.bucket, "archive", "a")).filter((f) => f.endsWith(".bundle")).length, 1);
  const s = hud(m.a, ["remote", "status"], m.env);
  assert.match(s.stdout, /archive\s+ok\s.*archive\/a\/\d{4}-\d{2}-\d{2}\.bundle/);
});
