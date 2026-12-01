// Remote sync: one machine pushes its writable tree to hosts/<host>/ under a
// remote; another pulls that prefix into a local cache it then reads as a
// store. Everything here runs against the file:// backend, so no network.
//
// The cases that matter most are the ones that would fail quietly: a pull
// that leaves a half-written tree where readers can see it, a push that
// empties the remote because the local tree went missing, and an object name
// that escapes the cache directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBackend } from "../remote/backend.mjs";
import { localFiles, pull, push } from "../remote/sync.mjs";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-remote-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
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

function setup(t) {
  const bucket = tmp(t, "bucket");
  const backend = openBackend(`file://${bucket}`);
  return { bucket, backend };
}

test("localFiles skips dotfiles, machinery, symlinks and the private overlay", (t) => {
  const root = tmp(t, "root");
  write(root, {
    "inbox/a.md": "a",
    "projects/p/prs/PR-1/raw/state.json": "{}",
    ".git/config": "x",
    ".generated/snap.json": "x",
    "inbox/.hidden.md": "x",
    "hud.local.toml": "[remote]\nurl = \"gs://private\"\n",
    "hud.toml": "x = 1\n",
  });
  fs.symlinkSync("/nonexistent", path.join(root, "_hud"));
  fs.symlinkSync(path.join(root, "inbox/a.md"), path.join(root, "inbox/link.md"));

  assert.deepEqual(
    localFiles(root).map((f) => f.rel).sort(),
    ["hud.toml", "inbox/a.md", "projects/p/prs/PR-1/raw/state.json"],
  );
});

test("push uploads the tree under hosts/<host>/ and pull reproduces it", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "inbox/a.md": "alpha", "projects/p/notes.md": "beta" });

  const pushed = await push({ root, backend, host: "laptop" });
  assert.deepEqual({ put: pushed.put, deleted: pushed.deleted }, { put: 2, deleted: 0 });

  const cache = tmp(t, "cache");
  const pulled = await pull({ backend, host: "laptop", cacheDir: cache });
  assert.equal(pulled.fetched, 2);
  assert.deepEqual(read(path.join(cache, "current")), { "inbox/a.md": "alpha", "projects/p/notes.md": "beta" });
});

test("a second push sends only what changed, and deletes what was removed", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1", "b.md": "2", "c.md": "3" });
  await push({ root, backend, host: "h" });

  write(root, { "b.md": "two" });
  fs.rmSync(path.join(root, "c.md"));
  const r = await push({ root, backend, host: "h" });

  assert.deepEqual({ put: r.put, deleted: r.deleted, unchanged: r.unchanged }, { put: 1, deleted: 1, unchanged: 1 });
  const names = (await backend.list("hosts/h/")).map((o) => o.name).sort();
  assert.deepEqual(names, ["hosts/h/a.md", "hosts/h/b.md"]);
});

test("push never touches another host's prefix", async (t) => {
  const { backend } = setup(t);
  await backend.put("hosts/other/keep.md", Buffer.from("theirs"));
  const root = tmp(t, "root");
  write(root, { "mine.md": "x" });

  await push({ root, backend, host: "me" });
  assert.deepEqual((await backend.list("hosts/other/")).map((o) => o.name), ["hosts/other/keep.md"]);
});

test("push refuses an empty or missing tree rather than deleting the remote copy", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1" });
  await push({ root, backend, host: "h" });

  fs.rmSync(path.join(root, "a.md"));
  await assert.rejects(push({ root, backend, host: "h" }), /no files/);
  await assert.rejects(push({ root: path.join(root, "gone"), backend, host: "h" }), /not a directory/);
  assert.equal((await backend.list("hosts/h/")).length, 1);
});

test("pull swaps a complete tree into place, and a failed pull leaves the last good copy", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "v1" });
  await push({ root, backend, host: "h" });
  const cache = tmp(t, "cache");
  await pull({ backend, host: "h", cacheDir: cache });

  write(root, { "a.md": "v2", "b.md": "new" });
  await push({ root, backend, host: "h" });
  const broken = {
    list: (p) => backend.list(p),
    get: async (name) => {
      if (name.endsWith("b.md")) throw new Error("network down");
      return backend.get(name);
    },
  };
  await assert.rejects(pull({ backend: broken, host: "h", cacheDir: cache }), /network down/);
  assert.deepEqual(read(path.join(cache, "current")), { "a.md": "v1" });

  const ok = await pull({ backend, host: "h", cacheDir: cache });
  assert.deepEqual(read(path.join(cache, "current")), { "a.md": "v2", "b.md": "new" });
  assert.equal(ok.fetched, 2);
});

test("pull reuses unchanged files from the current copy instead of downloading them", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "same", "b.md": "old" });
  await push({ root, backend, host: "h" });
  const cache = tmp(t, "cache");
  await pull({ backend, host: "h", cacheDir: cache });

  write(root, { "b.md": "new" });
  await push({ root, backend, host: "h" });
  const r = await pull({ backend, host: "h", cacheDir: cache });
  assert.deepEqual({ fetched: r.fetched, reused: r.reused }, { fetched: 1, reused: 1 });
});

test("pull refuses an object name that would escape the cache", async (t) => {
  const { backend } = setup(t);
  await backend.put("hosts/h/ok.md", Buffer.from("x"));
  const evil = {
    list: async () => [
      ...(await backend.list("hosts/h/")),
      { name: "hosts/h/../../escape.md", size: 1, md5: "x" },
    ],
    get: (n) => backend.get(n),
  };
  const cache = tmp(t, "cache");
  await assert.rejects(pull({ backend: evil, host: "h", cacheDir: cache }), /unsafe object name/);
  assert.equal(fs.existsSync(path.join(cache, "current")), false);
});

test("pull rejects a download whose bytes do not match the listed md5", async (t) => {
  const { backend } = setup(t);
  await backend.put("hosts/h/a.md", Buffer.from("real"));
  const lying = { list: (p) => backend.list(p), get: async () => Buffer.from("tampered") };
  const cache = tmp(t, "cache");
  await assert.rejects(pull({ backend: lying, host: "h", cacheDir: cache }), /md5 mismatch/);
});

test("pull of a host that never pushed is an error, not an empty store", async (t) => {
  const { backend } = setup(t);
  const cache = tmp(t, "cache");
  await assert.rejects(pull({ backend, host: "nobody", cacheDir: cache }), /nothing under hosts\/nobody\//);
});

test("a host name that is not a single safe path segment is refused", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1" });
  for (const host of ["", "a/b", "..", ".hidden"]) {
    await assert.rejects(push({ root, backend, host }), /host/);
  }
});

test("push and pull with dryRun count what they would do and change nothing", async (t) => {
  const { backend, bucket } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1", "b.md": "2" });

  const plan = await push({ root, backend, host: "h", dryRun: true });
  assert.deepEqual({ put: plan.put, deleted: plan.deleted }, { put: 2, deleted: 0 });
  assert.deepEqual(fs.readdirSync(bucket), []);

  await push({ root, backend, host: "h" });
  const cache = tmp(t, "cache");
  const pplan = await pull({ backend, host: "h", cacheDir: cache, dryRun: true });
  assert.deepEqual({ fetched: pplan.fetched, reused: pplan.reused }, { fetched: 2, reused: 0 });
  assert.deepEqual(fs.readdirSync(cache), []);
});
