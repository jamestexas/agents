// hud remote restore: bring a host's pushed tree back into a directory, the
// first-boot case for a machine whose home disk is new. Unlike pull, the
// target is a real working tree, so the cases that matter are the ones that
// would destroy local work: restoring over a non-empty tree, and a restore
// that dies half-way and leaves a mix nobody can tell apart from a real tree.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBackend } from "../remote/backend.mjs";
import { push, restore } from "../remote/sync.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url)).replace(/\/test$/, "");
const HUD_CLI = path.join(MACHINERY, "hud");

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-restore-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function write(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
}

function read(root) {
  const out = {};
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(path.join(dir, d.name), r);
      else out[r] = fs.readFileSync(path.join(dir, d.name), "utf8");
    }
  };
  walk(root, "");
  return out;
}

async function pushed(t, files, host = "w") {
  const bucket = tmp(t, "bucket");
  const backend = openBackend(`file://${bucket}`);
  const src = tmp(t, "src");
  write(src, files);
  await push({ root: src, backend, host });
  return { bucket, backend };
}

test("restore fills an empty directory with the host's tree", async (t) => {
  const { backend } = await pushed(t, { "inbox/a.md": "a", "projects/p/CONTEXT.md": "p" });
  const dest = path.join(tmp(t, "dest"), "hud");
  const r = await restore({ backend, host: "w", dest });
  assert.equal(r.restored, 2);
  assert.deepEqual(read(dest), { "inbox/a.md": "a", "projects/p/CONTEXT.md": "p" });
});

test("restore refuses a directory that already holds a tree", async (t) => {
  const { backend } = await pushed(t, { "a.md": "remote" });
  const dest = tmp(t, "dest");
  write(dest, { "mine.md": "local work" });
  await assert.rejects(restore({ backend, host: "w", dest }), /not empty.*--force/);
  assert.deepEqual(read(dest), { "mine.md": "local work" });
});

test("hud.local.toml and dotfiles alone do not count as a tree", async (t) => {
  // On a fresh disk, setup writes hud.local.toml first: restore needs it to
  // find the remote at all.
  const { backend } = await pushed(t, { "a.md": "remote" });
  const dest = tmp(t, "dest");
  write(dest, { "hud.local.toml": "[remote]\n", ".gitignore": "x\n" });
  await restore({ backend, host: "w", dest });
  assert.equal(fs.readFileSync(path.join(dest, "a.md"), "utf8"), "remote");
  assert.equal(fs.readFileSync(path.join(dest, "hud.local.toml"), "utf8"), "[remote]\n");
});

test("--force restores into a non-empty tree, replacing what differs and never deleting", async (t) => {
  const { backend } = await pushed(t, { "a.md": "remote a", "b.md": "remote b" });
  const dest = tmp(t, "dest");
  write(dest, { "a.md": "local a", "only-local.md": "keep me" });
  const r = await restore({ backend, host: "w", dest, force: true });
  assert.deepEqual(read(dest), { "a.md": "remote a", "b.md": "remote b", "only-local.md": "keep me" });
  assert.deepEqual({ restored: r.restored, unchanged: r.unchanged }, { restored: 2, unchanged: 0 });
});

test("a restore that fails part-way changes nothing in the tree, and the rerun reuses what it fetched", async (t) => {
  const { backend } = await pushed(t, { "a.md": "1", "b.md": "2", "c.md": "3" });
  const dest = tmp(t, "dest");
  const gets = [];
  const flaky = {
    list: (p) => backend.list(p),
    get: async (n) => {
      gets.push(n);
      if (n.endsWith("c.md")) throw new Error("network down");
      return backend.get(n);
    },
  };
  await assert.rejects(restore({ backend: flaky, host: "w", dest, concurrency: 1 }), /network down/);
  assert.deepEqual(
    Object.keys(read(dest)).filter((k) => !k.startsWith(".hud-restore/")),
    [],
    "a failed restore must not leave a partial tree in place",
  );

  const r = await restore({ backend, host: "w", dest, concurrency: 1 });
  assert.deepEqual({ fetched: r.fetched, reused: r.reused }, { fetched: 1, reused: 2 });
  assert.deepEqual(read(dest), { "a.md": "1", "b.md": "2", "c.md": "3" });
});

test("restore of a host that never pushed is an error", async (t) => {
  const { backend } = await pushed(t, { "a.md": "1" });
  await assert.rejects(restore({ backend, host: "ghost", dest: tmp(t, "dest") }), /nothing under hosts\/ghost\//);
});

test("restore refuses an object name that would escape the target", async (t) => {
  const { backend } = await pushed(t, { "a.md": "1" });
  const evil = {
    list: async (p) => [...(await backend.list(p)), { name: "hosts/w/../../x.md", size: 1, md5: "x" }],
    get: (n) => backend.get(n),
  };
  await assert.rejects(restore({ backend: evil, host: "w", dest: tmp(t, "dest") }), /unsafe object name/);
});

test("restore takes an object rewritten mid-restore at its newer version, and refuses bytes that match nothing", async (t) => {
  const { backend } = await pushed(t, { "state.json": "tick 1", "a.md": "a" });
  const racing = {
    list: (p) => backend.list(p),
    get: async (n) => {
      if (n === "hosts/w/state.json") await backend.put(n, Buffer.from("tick 2"));
      return backend.get(n);
    },
  };
  const dest = path.join(tmp(t, "dest"), "hud");
  await restore({ backend: racing, host: "w", dest });
  assert.deepEqual(read(dest), { "state.json": "tick 2", "a.md": "a" });

  const lying = { list: (p) => backend.list(p), get: async () => Buffer.from("tampered") };
  await assert.rejects(restore({ backend: lying, host: "w", dest: path.join(tmp(t, "dest2"), "hud") }), /restore: md5 mismatch/);
});

// ------------------------------------------------------------------ the verb

function hud(root, args, env = {}) {
  return spawnSync("bash", [HUD_CLI, ...args], { encoding: "utf8", env: { ...process.env, HUD_ROOT: root, HUD_PORT: "1", ...env } });
}

test("hud remote restore <host> fills HUD_ROOT from the remote, then says the tree has no git history", async (t) => {
  const { bucket } = await pushed(t, { "inbox/a.md": "a" }, "workspace");
  const root = tmp(t, "root");
  write(root, { "hud.local.toml": `[remote]\nurl = "file://${bucket}"\nhost = "workspace"\n` });
  const r = hud(root, ["remote", "restore", "workspace"], { HUD_REMOTE_CACHE: tmp(t, "cache") });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /restored workspace: 1 file/);
  assert.match(r.stdout, /not a git repository/);
  assert.equal(fs.readFileSync(path.join(root, "inbox/a.md"), "utf8"), "a");
});

test("hud remote restore --to writes elsewhere, and refuses a non-empty target without --force", async (t) => {
  const { bucket } = await pushed(t, { "a.md": "a" }, "laptop");
  const root = tmp(t, "root");
  write(root, { "hud.local.toml": `[remote]\nurl = "file://${bucket}"\nhost = "workspace"\n`, "mine.md": "x" });
  const env = { HUD_REMOTE_CACHE: tmp(t, "cache") };

  const refused = hud(root, ["remote", "restore", "laptop"], env);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /not empty/);

  const elsewhere = path.join(tmp(t, "out"), "laptop-copy");
  const ok = hud(root, ["remote", "restore", "laptop", "--to", elsewhere], env);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(fs.readFileSync(path.join(elsewhere, "a.md"), "utf8"), "a");
});

test("hud remote restore with no host is a usage error", (t) => {
  const r = hud(tmp(t, "root"), ["remote", "restore"], { HUD_REMOTE_CACHE: tmp(t, "cache") });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /restore <host>/);
});
