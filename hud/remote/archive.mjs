// A daily archive of the tree's git history, kept on the remote beside the
// pushed tree:
//
//   archive/<host>/<YYYY-MM-DD>.bundle
//
// The push (sync.mjs) mirrors the working tree, deletions included, and skips
// dot-prefixed paths, so .git and boards/.history never leave the machine
// through it. A git bundle is the whole repository (every commit, branch and
// tag) in one file that `git clone` reads like a remote, so one object a day
// is enough to rebuild the history anywhere with nothing but the bucket.
//
// Archives live outside hosts/, the only prefix a push lists and deletes in,
// so a push can never remove one. Only prune() here does, and it keeps the
// newest `keep` days.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_KEEP_DAYS, hostPrefix } from "./config.mjs";

// The default is in config.mjs, which reads [remote] archive_days. It stays
// exported from here.
export { DEFAULT_KEEP_DAYS };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function archivePrefix(host) {
  hostPrefix(host); // the same one-segment rule as a push's prefix
  return `archive/${host}/`;
}

/** The local calendar day, so an archive's name is the day it was made where it was made. */
export function archiveDay(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function runGit(args, { cwd }) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
}

/** This host's archives on the remote, oldest first: [{name, day, size}]. */
export async function listArchives({ backend, host }) {
  const prefix = archivePrefix(host);
  return (await backend.list(prefix))
    .map((o) => ({ name: o.name, day: o.name.slice(prefix.length).replace(/\.bundle$/, ""), size: o.size }))
    .filter((a) => DAY.test(a.day) && a.name === `${prefix}${a.day}.bundle`)
    .sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * Make today's bundle of `root` and put it on the remote, unless today's is
 * already there; then prune to the newest `keep` days. Returns
 * {name, day, made, size, pruned, skipped?}. `run` is git, injectable for tests.
 */
export async function archive({ root, backend, host, now = new Date(), keep = DEFAULT_KEEP_DAYS, dryRun = false, run = runGit }) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error(`archive: keep must be a whole number of days, at least 1: ${keep}`);
  const day = archiveDay(now);
  const name = `${archivePrefix(host)}${day}.bundle`;
  const have = await listArchives({ backend, host });

  let made = false;
  let size = have.find((a) => a.day === day)?.size ?? null;
  if (size === null) {
    // Asking git rather than looking for .git: a worktree or a gitfile is a
    // repository too. A tree that is not one, or has no commit yet, has no
    // history to archive, which is a state to report rather than a failure.
    try {
      run(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: root });
    } catch {
      return { name, day, made: false, size: null, pruned: [], skipped: "not a git repository with a commit" };
    }
    if (!dryRun) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hud-archive-"));
      try {
        const file = path.join(dir, `${day}.bundle`);
        run(["bundle", "create", file, "--all"], { cwd: root });
        // A bundle that git cannot read back is not an archive; refuse to
        // replace nothing with it rather than find out at restore time.
        run(["bundle", "verify", "--quiet", file], { cwd: root });
        const buf = fs.readFileSync(file);
        await backend.put(name, buf);
        size = buf.length;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    made = true;
  }

  const days = [...new Set([...have.map((a) => a.day), day])].sort();
  const drop = days.slice(0, Math.max(0, days.length - keep));
  const pruned = have.filter((a) => drop.includes(a.day));
  if (!dryRun) for (const a of pruned) await backend.del(a.name);
  return { name, day, made, size, pruned: pruned.map((a) => a.name) };
}

/** Download one archive to `file` (a day, or the newest when `day` is omitted). */
export async function fetchArchive({ backend, host, day, file }) {
  const all = await listArchives({ backend, host });
  if (!all.length) throw new Error(`no archives for ${host}`);
  const pick = day ? all.find((a) => a.day === day) : all.at(-1);
  if (!pick) throw new Error(`no archive for ${host} on ${day}; have ${all.map((a) => a.day).join(", ")}`);
  const buf = await backend.get(pick.name);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, buf);
  return { name: pick.name, day: pick.day, size: buf.length, file };
}
