// [remote] and [read.<name>] remote = "<host>": how a remote store becomes an
// ordinary read store, and why the remote's URL is never served.
//
// HUD_REMOTE_CACHE points the cache at a tmp dir in every case, so no test
// reads or writes ~/.cache.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildTree, readStores, servedConfig } from "../server.mjs";
import { platformCacheHome, remoteCacheBase, remoteCacheDir, remoteConfig } from "../remote/config.mjs";
import { openBackend } from "../remote/backend.mjs";
import { pull, push } from "../remote/sync.mjs";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-rcfg-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withCache(t) {
  const cache = tmp(t, "cache");
  const prev = process.env.HUD_REMOTE_CACHE;
  process.env.HUD_REMOTE_CACHE = cache;
  t.after(() => {
    if (prev === undefined) delete process.env.HUD_REMOTE_CACHE;
    else process.env.HUD_REMOTE_CACHE = prev;
  });
  return cache;
}

const note = (title) => `---\ntitle: ${title}\ntype: context\nstatus: active\n---\n\n# ${title}\n`;

test("the cache base is HUD_REMOTE_CACHE, else XDG_CACHE_HOME, else the platform's cache home", () => {
  const home = "/home/u";
  assert.equal(remoteCacheBase({ HOME: home, HUD_REMOTE_CACHE: "/x", XDG_CACHE_HOME: "/y" }, "darwin"), "/x");
  assert.equal(remoteCacheBase({ HOME: home, XDG_CACHE_HOME: "/y" }, "darwin"), "/y/hud/remote");
  assert.equal(remoteCacheBase({ HOME: home }, "darwin"), "/home/u/Library/Caches/hud/remote");
  assert.equal(remoteCacheBase({ HOME: home }, "linux"), "/home/u/.cache/hud/remote");
});

test("macOS keeps the cache out of Spotlight; every other platform uses ~/.cache", () => {
  // Spotlight indexes ~/.cache (a pull writes a whole new tree each time, so
  // it re-records every file) and skips ~/Library/Caches.
  assert.equal(platformCacheHome("/h", "darwin"), "/h/Library/Caches");
  for (const p of ["linux", "freebsd", "win32"]) assert.equal(platformCacheHome("/h", p), "/h/.cache");
});

test("remoteConfig reads url and host, defaulting host to this machine's name", () => {
  const cfg = { remote: { url: "gs://b/hud", host: "laptop" }, read: { ws: { remote: "workspace" }, git: { path: "~/x" } } };
  assert.deepEqual(remoteConfig(cfg, { hostname: () => "ignored" }), {
    url: "gs://b/hud",
    host: "laptop",
    auth: "auto",
    archiveDays: 14,
    stores: [{ name: "ws", host: "workspace" }],
    warns: [],
  });
  assert.equal(remoteConfig({ remote: { url: "gs://b" } }, { hostname: () => "my-box.local" }).host, "my-box.local");
});

test("remoteConfig with no [remote] is off, and a remote store without it is a warning", () => {
  const r = remoteConfig({ read: { ws: { remote: "workspace" } } }, { hostname: () => "h" });
  assert.equal(r.url, null);
  assert.deepEqual(r.stores, []);
  assert.match(r.warns.join("\n"), /read store 'ws' names a remote host but \[remote\] has no url/);
});

test("a host name that is not one safe segment is a warning, and push is off", () => {
  const r = remoteConfig({ remote: { url: "gs://b" } }, { hostname: () => "a/b" });
  assert.equal(r.host, null);
  assert.match(r.warns.join("\n"), /set \[remote\] host/);
});

test("a pulled remote store is read like any other, and its entries carry its name", async (t) => {
  withCache(t);
  const bucket = tmp(t, "bucket");
  const other = tmp(t, "other");
  fs.mkdirSync(path.join(other, "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(other, "projects", "p", "CONTEXT.md"), note("from the workspace"));
  const backend = openBackend(`file://${bucket}`);
  await push({ root: other, backend, host: "workspace" });
  await pull({ backend, host: "workspace", cacheDir: remoteCacheDir("ws") });

  const root = tmp(t, "root");
  fs.writeFileSync(path.join(root, "hud.toml"), `[read.ws]\nremote = "workspace"\n`);
  fs.writeFileSync(path.join(root, "hud.local.toml"), `[remote]\nurl = "file://${bucket}"\n`);

  const { stores, warns } = readStores(root);
  assert.deepEqual(warns, []);
  assert.deepEqual(stores.map((s) => s.name), ["ws"]);

  const entry = buildTree(root).sections.find((s) => s.name === "projects").entries[0];
  assert.equal(entry.title, "from the workspace");
  assert.equal(entry.store, "ws");
});

test("a remote store that has not been pulled yet is ignored with a warning naming the fix", (t) => {
  withCache(t);
  const root = tmp(t, "root");
  fs.writeFileSync(path.join(root, "hud.toml"), `[remote]\nurl = "gs://b"\n\n[read.ws]\nremote = "workspace"\n`);
  const { stores, warns } = readStores(root);
  assert.deepEqual(stores, []);
  assert.match(warns.join("\n"), /read store 'ws' has not been pulled yet; run 'hud pull'/);
});

test("a read store naming both path and remote is refused rather than guessed", (t) => {
  withCache(t);
  const root = tmp(t, "root");
  fs.writeFileSync(path.join(root, "hud.toml"), `[remote]\nurl = "gs://b"\n\n[read.ws]\npath = "/tmp"\nremote = "workspace"\n`);
  const { stores, warns } = readStores(root);
  assert.deepEqual(stores, []);
  assert.match(warns.join("\n"), /read store 'ws' names both path and remote/);
});

test("/api/config never serves [remote], wherever it was set", () => {
  const out = servedConfig({ remote: { url: "gs://private" }, backup: { cmd: "x" }, sources: {} });
  assert.deepEqual(out, { sources: {} });
});

test("remoteConfig passes [remote] auth through, and warns on an unknown value", () => {
  assert.equal(remoteConfig({ remote: { url: "gs://b", host: "h", auth: "metadata" } }).auth, "metadata");
  assert.equal(remoteConfig({ remote: { url: "gs://b", host: "h" } }).auth, "auto");
  const bad = remoteConfig({ remote: { url: "gs://b", host: "h", auth: "magic" } });
  assert.equal(bad.auth, "auto");
  assert.match(bad.warns.join("\n"), /\[remote\] auth/);
});
