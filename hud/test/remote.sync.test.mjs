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

test("localFiles skips the loops' rebuildable caches (PR snapshot, GraphQL quota); push deletes an earlier copy", async (t) => {
  const root = tmp(t, "root");
  write(root, {
    "inbox/a.md": "a",
    "loops/reviews/state.json": "{}",
    "loops/reviews/events.jsonl": "{}\n",
    "loops/reviews/prs-snapshot.json": "{\"big\":true}",
    "loops/reviews/graphql-quota.json": "{}",
    "projects/p/prs-snapshot.json": "kept: not under loops/<name>/",
    "loops/prs-snapshot.json": "kept: not a loop's own file",
  });
  assert.deepEqual(
    localFiles(root).map((f) => f.rel).sort(),
    ["inbox/a.md", "loops/prs-snapshot.json", "loops/reviews/events.jsonl", "loops/reviews/state.json", "projects/p/prs-snapshot.json"],
  );
  // A bucket that already holds a snapshot from before loses it at the next push.
  const { backend } = setup(t);
  await backend.put("hosts/h/loops/reviews/prs-snapshot.json", Buffer.from("old"));
  const r = await push({ root, backend, host: "h" });
  assert.equal(r.deleted, 1);
  assert.ok(!(await backend.list("hosts/h/")).some((o) => o.name.endsWith("prs-snapshot.json") && o.name.includes("/loops/reviews/")));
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
  // a.md v2 landed before b.md failed, so it comes from the kept partial copy.
  assert.deepEqual({ fetched: ok.fetched, reused: ok.reused }, { fetched: 1, reused: 1 });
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

test("an object rewritten between the listing and its download is taken at its newer version", async (t) => {
  // The other machine keeps pushing while this one pulls: a loop's state file
  // changes every tick. A download that matches the object as it is now is
  // the object, newer than the listing, not a corrupt one.
  const { backend } = setup(t);
  await backend.put("hosts/h/state.json", Buffer.from("tick 1"));
  await backend.put("hosts/h/a.md", Buffer.from("steady"));
  const racing = {
    list: (p) => backend.list(p),
    get: async (name) => {
      if (name === "hosts/h/state.json") await backend.put(name, Buffer.from("tick 2"));
      return backend.get(name);
    },
  };
  const cache = tmp(t, "cache");
  const r = await pull({ backend: racing, host: "h", cacheDir: cache });
  assert.equal(r.fetched, 2);
  assert.deepEqual(read(path.join(cache, "current")), { "state.json": "tick 2", "a.md": "steady" });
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

/** Wrap a backend so every call waits `ms` and the peak number in flight is recorded. */
function slow(backend, ms = 15) {
  const stats = { inFlight: 0, peak: 0 };
  const wrap = (fn) => async (...args) => {
    stats.inFlight++;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    try {
      await new Promise((r) => setTimeout(r, ms));
      return await fn(...args);
    } finally {
      stats.inFlight--;
    }
  };
  return {
    stats,
    backend: { list: (p) => backend.list(p), get: wrap(backend.get), put: wrap(backend.put), del: wrap(backend.del) },
  };
}

test("push and pull run transfers concurrently, never more than `concurrency` at once", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  const files = {};
  for (let i = 0; i < 20; i++) files[`f${i}.md`] = `body ${i}`;
  write(root, files);

  const up = slow(backend);
  const r = await push({ root, backend: up.backend, host: "h", concurrency: 4 });
  assert.equal(r.put, 20);
  assert.equal(up.stats.peak, 4);

  const down = slow(backend);
  const cache = tmp(t, "cache");
  const p = await pull({ backend: down.backend, host: "h", cacheDir: cache, concurrency: 3 });
  assert.equal(p.fetched, 20);
  assert.equal(down.stats.peak, 3);
  assert.equal(fs.readFileSync(path.join(cache, "current", "f7.md"), "utf8"), "body 7");
});

test("deletes run concurrently too", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  const files = { "keep.md": "k" };
  for (let i = 0; i < 10; i++) files[`gone${i}.md`] = "x";
  write(root, files);
  await push({ root, backend, host: "h" });
  for (let i = 0; i < 10; i++) fs.rmSync(path.join(root, `gone${i}.md`));

  const s = slow(backend);
  const r = await push({ root, backend: s.backend, host: "h", concurrency: 5 });
  assert.equal(r.deleted, 10);
  assert.equal(s.stats.peak, 5);
});

test("one failed upload fails the push, and no delete runs after it", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1", "b.md": "2", "c.md": "3", "old.md": "x" });
  await push({ root, backend, host: "h" });
  fs.rmSync(path.join(root, "old.md"));
  write(root, { "a.md": "changed", "b.md": "changed", "c.md": "changed" });

  let deletes = 0;
  const flaky = {
    list: (p) => backend.list(p),
    get: (n) => backend.get(n),
    put: async (n, b) => {
      if (n.endsWith("b.md")) throw new Error("upload refused");
      return backend.put(n, b);
    },
    del: async (n) => {
      deletes++;
      return backend.del(n);
    },
  };
  await assert.rejects(push({ root, backend: flaky, host: "h", concurrency: 8 }), /upload refused/);
  // Deleting before every upload has landed could leave the remote with less
  // than either the old tree or the new one.
  assert.equal(deletes, 0);
});

test("the default concurrency is above one", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  const files = {};
  for (let i = 0; i < 12; i++) files[`f${i}.md`] = `${i}`;
  write(root, files);
  const s = slow(backend);
  await push({ root, backend: s.backend, host: "h" });
  assert.ok(s.stats.peak > 1, `peak was ${s.stats.peak}`);
});

test("a failed pull keeps what it downloaded, and the next pull reuses it", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  const files = {};
  for (let i = 0; i < 6; i++) files[`f${i}.md`] = `${i}`;
  write(root, files);
  await push({ root, backend, host: "h" });

  const gets = [];
  const failLast = {
    list: (p) => backend.list(p),
    get: async (name) => {
      gets.push(name);
      if (name.endsWith("f5.md")) throw new Error("network down");
      return backend.get(name);
    },
  };
  const cache = tmp(t, "cache");
  await assert.rejects(pull({ backend: failLast, host: "h", cacheDir: cache, concurrency: 1 }), /network down/);
  assert.equal(fs.existsSync(path.join(cache, "current")), false, "current must never point at a partial copy");

  const r = await pull({ backend, host: "h", cacheDir: cache, concurrency: 1 });
  assert.deepEqual({ fetched: r.fetched, reused: r.reused }, { fetched: 1, reused: 5 });
  assert.deepEqual(Object.keys(read(path.join(cache, "current"))).sort(), Object.keys(files).sort());
  assert.deepEqual(fs.readdirSync(cache).filter((n) => n.startsWith("partial")), [], "the partial copy is cleared once a pull succeeds");
});

test("two pulls into one cache, or two pushes of one host, run one at a time", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  const files = {};
  for (let i = 0; i < 10; i++) files[`f${i}.md`] = `${i}`;
  write(root, files);
  const locks = tmp(t, "locks");
  const lockPath = path.join(locks, "push-h.lock");

  let inFlight = 0;
  let peak = 0;
  const counting = {
    list: (p) => backend.list(p),
    get: (n) => backend.get(n),
    del: (n) => backend.del(n),
    put: async (n, b) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return backend.put(n, b);
    },
  };
  await Promise.all([
    push({ root, backend: counting, host: "h", concurrency: 1, lockPath }),
    push({ root, backend: counting, host: "h", concurrency: 1, lockPath }),
  ]);
  assert.equal(peak, 1, "two pushes overlapped");
  assert.equal(fs.existsSync(lockPath), false, "the lock is released");

  const cache = tmp(t, "cache");
  const [a, b] = await Promise.all([
    pull({ backend, host: "h", cacheDir: cache }),
    pull({ backend, host: "h", cacheDir: cache }),
  ]);
  assert.equal(a.fetched + a.reused, 10);
  assert.equal(b.fetched + b.reused, 10);
  assert.equal(Object.keys(read(path.join(cache, "current"))).length, 10);
});

test("a lock left by a process that no longer exists is taken over", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1" });
  const lockPath = path.join(tmp(t, "locks"), "push.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
  const r = await push({ root, backend, host: "h", lockPath });
  assert.equal(r.put, 1);
});

test("a lock held by a live process makes the other wait, then fail with its pid", async (t) => {
  const { backend } = setup(t);
  const root = tmp(t, "root");
  write(root, { "a.md": "1" });
  const lockPath = path.join(tmp(t, "locks"), "push.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  await assert.rejects(push({ root, backend, host: "h", lockPath, lockWaitMs: 50 }), new RegExp(`held by pid ${process.pid}`));
});
