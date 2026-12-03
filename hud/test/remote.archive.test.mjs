// Daily archives: a git bundle of the tree under archive/<host>/<day>.bundle.
// Everything runs against the file:// backend and a throwaway git repository.
//
// What matters most: an archive must actually rebuild the history (clone it
// and the commits are there), a push must never delete one, and pruning must
// keep exactly the newest `keep` days.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { archive, archiveDay, fetchArchive, listArchives } from "../remote/archive.mjs";
import { openBackend } from "../remote/backend.mjs";
import { remoteConfig } from "../remote/config.mjs";
import { push } from "../remote/sync.mjs";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hud-archive-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

function repo(t) {
  const root = tmp(t, "tree");
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.md"), "one\n");
  git(root, "add", "a.md");
  git(root, "commit", "-q", "-m", "first");
  fs.mkdirSync(path.join(root, "boards", ".history"), { recursive: true });
  fs.writeFileSync(path.join(root, "boards", ".history", "b.json"), "{}\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "second");
  return root;
}

const remote = (t) => openBackend(pathToFileURL(tmp(t, "remote")).href);
const at = (day) => new Date(`${day}T12:00:00`);

test("an archive clones back into the full history", async (t) => {
  const root = repo(t);
  const backend = remote(t);
  const r = await archive({ root, backend, host: "laptop", now: at("2026-12-03") });
  assert.equal(r.name, "archive/laptop/2026-12-03.bundle");
  assert.equal(r.made, true);
  assert.ok(r.size > 0);

  const file = path.join(tmp(t, "dl"), "hud.bundle");
  await fetchArchive({ backend, host: "laptop", file });
  const back = path.join(tmp(t, "clone"), "hud");
  execFileSync("git", ["clone", "-q", file, back]);
  assert.equal(git(back, "log", "--format=%s").trim(), "second\nfirst");
  // .history is a dot directory the tree push skips; the bundle carries it.
  assert.equal(fs.readFileSync(path.join(back, "boards", ".history", "b.json"), "utf8"), "{}\n");
});

test("one archive a day: a second call the same day makes nothing", async (t) => {
  const root = repo(t);
  const backend = remote(t);
  const calls = [];
  const run = (args, o) => (calls.push(args[0] + (args[1] ? ` ${args[1]}` : "")), execFileSync("git", args, { cwd: o.cwd, encoding: "utf8" }));
  await archive({ root, backend, host: "laptop", now: at("2026-12-03"), run });
  const before = calls.length;
  const r = await archive({ root, backend, host: "laptop", now: at("2026-12-03"), run });
  assert.equal(r.made, false);
  assert.equal(calls.length, before, "no git call once today's archive exists");
});

test("pruning keeps the newest `keep` days and nothing else", async (t) => {
  const root = repo(t);
  const backend = remote(t);
  for (const d of ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]) await archive({ root, backend, host: "laptop", now: at(d), keep: 10 });
  await backend.put("archive/laptop/notes.txt", Buffer.from("not an archive"));
  await backend.put("archive/desk/2026-11-01.bundle", Buffer.from("another host"));
  const r = await archive({ root, backend, host: "laptop", now: at("2026-12-02"), keep: 3 });
  assert.deepEqual(r.pruned, ["archive/laptop/2026-11-28.bundle", "archive/laptop/2026-11-29.bundle"]);
  assert.deepEqual((await listArchives({ backend, host: "laptop" })).map((a) => a.day), ["2026-11-30", "2026-12-01", "2026-12-02"]);
  const left = (await backend.list("archive/")).map((o) => o.name).sort();
  assert.ok(left.includes("archive/laptop/notes.txt"), "a stray object is not ours to delete");
  assert.ok(left.includes("archive/desk/2026-11-01.bundle"), "another host's archives are untouched");
});

test("a push never deletes an archive", async (t) => {
  const root = repo(t);
  const backend = remote(t);
  await archive({ root, backend, host: "laptop", now: at("2026-12-03") });
  const r = await push({ root, backend, host: "laptop" });
  assert.equal(r.deleted, 0);
  assert.equal((await listArchives({ backend, host: "laptop" })).length, 1);
});

test("a dry run writes and deletes nothing", async (t) => {
  const root = repo(t);
  const backend = remote(t);
  for (const d of ["2026-11-30", "2026-12-01"]) await archive({ root, backend, host: "laptop", now: at(d) });
  const r = await archive({ root, backend, host: "laptop", now: at("2026-12-02"), keep: 1, dryRun: true });
  assert.equal(r.made, true);
  assert.equal(r.size, null);
  assert.equal(r.pruned.length, 2);
  assert.deepEqual((await listArchives({ backend, host: "laptop" })).map((a) => a.day), ["2026-11-30", "2026-12-01"]);
});

test("a tree that is not a git repository is skipped, and nothing is put or pruned", async (t) => {
  const root = tmp(t, "plain");
  fs.writeFileSync(path.join(root, "a.md"), "x\n");
  const backend = remote(t);
  await backend.put("archive/laptop/2026-01-01.bundle", Buffer.from("old"));
  const r = await archive({ root, backend, host: "laptop", now: at("2026-12-03"), keep: 1 });
  assert.match(r.skipped, /not a git repository/);
  assert.equal(r.made, false);
  assert.deepEqual((await backend.list("archive/")).map((o) => o.name), ["archive/laptop/2026-01-01.bundle"]);
});

test("fetch picks the newest by default and names the days it has", async (t) => {
  const root = repo(t);
  const backend = remote(t);
  for (const d of ["2026-12-01", "2026-12-02"]) await archive({ root, backend, host: "laptop", now: at(d) });
  const dir = tmp(t, "dl");
  assert.equal((await fetchArchive({ backend, host: "laptop", file: path.join(dir, "x") })).day, "2026-12-02");
  await assert.rejects(fetchArchive({ backend, host: "laptop", day: "2026-11-01", file: path.join(dir, "y") }), /have 2026-12-01, 2026-12-02/);
});

test("archiveDay is the local calendar day", () => {
  assert.equal(archiveDay(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("archive_days config: default, zero turns it off, junk warns", () => {
  const base = { remote: { url: "file:///x", host: "laptop" } };
  assert.equal(remoteConfig(base).archiveDays, 14);
  assert.equal(remoteConfig({ remote: { ...base.remote, archive_days: 0 } }).archiveDays, 0);
  const bad = remoteConfig({ remote: { ...base.remote, archive_days: "lots" } });
  assert.equal(bad.archiveDays, 14);
  assert.match(bad.warns.join("\n"), /archive_days/);
});
