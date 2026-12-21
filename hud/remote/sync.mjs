// Push one machine's writable tree to hosts/<host>/ on a remote, and pull
// another machine's prefix into a local cache that the HUD reads as a store.
//
// Write 1:1 carries over from the stores model: a machine pushes only its own
// prefix, so two machines never write the same object and there is nothing to
// merge. Pull is the mirror: it writes only inside its cache directory.
//
// A pull builds a complete new copy beside the current one and then swaps a
// `current` symlink onto it with one rename, so a reader sees the old tree or
// the new one and never a mix. A pull that fails part-way leaves `current`
// where it was and keeps what it downloaded as `partial`, which the next pull
// reuses wherever the md5 still matches.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { SKIP_NAMES } from "../cards/kinds/fs.mjs";
import { md5 } from "./backend.mjs";
import { withLock } from "./lock.mjs";

// Transfers in flight at once. Each one is a round trip to the object store,
// so sending them one at a time spends nearly all its time waiting: a first
// push of ~10k files took ~30 minutes sequentially.
export const DEFAULT_CONCURRENCY = 16;

/**
 * Run fn over items with at most `limit` calls in flight. The first failure
 * stops new calls from starting, waits for those already running, and
 * rejects with that failure.
 */
async function eachLimit(items, limit, fn) {
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (failed === null && next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (err) {
        if (failed === null) failed = err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  if (failed !== null) throw failed;
}

/**
 * Check a download against the listing it came from. The host being read
 * keeps pushing while this machine pulls (a loop's state file changes every
 * tick), so an object can be rewritten between the listing and its download.
 * A buffer that matches the object as it is now is that object at a newer
 * version, and is kept: a pull was never a snapshot across files, since a
 * push sends them one at a time. Bytes that match neither the listing nor
 * the object now are refused.
 */
async function verify(backend, o, buf, verb) {
  const got = md5(buf);
  if (got === o.md5) return;
  const now = (await backend.list(o.name)).find((x) => x.name === o.name);
  if (now && got === now.md5) return;
  throw new Error(`${verb}: md5 mismatch for ${o.name}`);
}

// Machine-private config: it is where the remote URL itself lives.
const PRIVATE_FILES = new Set(["hud.local.toml"]);

// A loop's caches that it rebuilds on its own (loops/<name>/<file>): the PR
// snapshot a full discover sweep remakes, and the GraphQL quota readings.
// Rewritten every pass, they would add a version to a versioned bucket each
// time (the snapshot runs to megabytes) and buy nothing on another machine.
const LOOP_CACHES = new Set(["prs-snapshot.json", "graphql-quota.json"]);
const isLoopCache = (rel) => {
  const segs = rel.split("/");
  return segs.length === 3 && segs[0] === "loops" && LOOP_CACHES.has(segs[2]);
};

export function hostPrefix(host) {
  if (typeof host !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host) || host.includes("..")) {
    throw new Error(`host must be one path segment of letters, digits, '.', '_' or '-': ${JSON.stringify(host)}`);
  }
  return `hosts/${host}/`;
}

/**
 * Every file a push would send, as {rel, abs}. Skips what the tree walk
 * skips (dot-prefixed segments, `_hud`, `.git`), symlinks, the private
 * overlay, and the loops' rebuildable caches (LOOP_CACHES). A copy already in
 * the bucket is then deleted by the push, as any file gone from the tree is.
 */
export function localFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith(".") || SKIP_NAMES.has(d.name)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (!rel && PRIVATE_FILES.has(d.name)) continue;
      if (d.isDirectory()) walk(path.join(dir, d.name), r);
      else if (d.isFile() && !isLoopCache(r)) out.push({ rel: r, abs: path.join(dir, d.name) });
    }
  };
  walk(root, "");
  return out;
}

/**
 * `lockPath`, when given, serializes pushes across processes (lock.mjs);
 * `hud remote` passes one per host. A dry run takes no lock.
 */
export async function push(opts) {
  if (!opts.lockPath || opts.dryRun) return pushUnlocked(opts);
  return withLock(opts.lockPath, () => pushUnlocked(opts), { waitMs: opts.lockWaitMs });
}

async function pushUnlocked({ root, backend, host, dryRun = false, concurrency = DEFAULT_CONCURRENCY }) {
  const prefix = hostPrefix(host);
  let st;
  try {
    st = fs.statSync(root);
  } catch {
    st = null;
  }
  if (!st || !st.isDirectory()) throw new Error(`push: ${root} is not a directory`);
  const files = localFiles(root);
  // An empty tree is far more likely a missing mount or a wrong HUD_ROOT than
  // a deliberate wipe, and deleting the remote copy is the one step here that
  // cannot be undone from this machine.
  if (!files.length) throw new Error(`push: no files under ${root}; refusing to empty ${prefix}`);

  const remote = new Map((await backend.list(prefix)).map((o) => [o.name, o]));
  const send = [];
  let unchanged = 0;
  for (const f of files) {
    const name = prefix + f.rel;
    const have = remote.get(name);
    remote.delete(name);
    if (have && have.md5 === md5(fs.readFileSync(f.abs))) unchanged++;
    else send.push({ name, abs: f.abs });
  }
  const gone = [...remote.keys()];
  if (!dryRun) {
    // Read each file when it is sent, not up front, so memory holds at most
    // `concurrency` files rather than the whole tree.
    await eachLimit(send, concurrency, (f) => backend.put(f.name, fs.readFileSync(f.abs)));
    // Deletes start only once every upload has landed: deleting first could
    // leave the remote with less than either the old tree or the new one.
    await eachLimit(gone, concurrency, (name) => backend.del(name));
  }
  return { put: send.length, unchanged, deleted: gone.length };
}

function safeRel(rel) {
  const segs = rel.split("/");
  return rel !== "" && !rel.includes("\\") && segs.every((s) => s !== "" && s !== "." && s !== "..");
}

const CURRENT = "current";
const PARTIAL = "partial";

export async function pull(opts) {
  hostPrefix(opts.host);
  if (opts.dryRun) return pullUnlocked(opts);
  return withLock(path.join(opts.cacheDir, ".lock"), () => pullUnlocked(opts), { waitMs: opts.lockWaitMs });
}

async function pullUnlocked({ backend, host, cacheDir, dryRun = false, concurrency = DEFAULT_CONCURRENCY }) {
  const prefix = hostPrefix(host);
  const objects = await backend.list(prefix);
  if (!objects.length) throw new Error(`pull: nothing under ${prefix}; has that host pushed?`);
  for (const o of objects) {
    if (!safeRel(o.name.slice(prefix.length))) throw new Error(`pull: unsafe object name: ${o.name}`);
  }

  const cur = path.join(cacheDir, CURRENT);
  let prev = null;
  try {
    prev = fs.readlinkSync(cur);
  } catch {
    prev = null;
  }
  const prevDir = prev ? path.resolve(cacheDir, prev) : null;
  const partialDir = path.join(cacheDir, PARTIAL);
  const reusable = (o) => {
    const rel = o.name.slice(prefix.length).split("/");
    for (const dir of [prevDir, partialDir]) {
      if (!dir) continue;
      const old = path.join(dir, ...rel);
      if (fs.existsSync(old) && md5(fs.readFileSync(old)) === o.md5) return old;
    }
    return null;
  };
  if (dryRun) {
    const reused = objects.filter(reusable).length;
    return { fetched: objects.length - reused, reused, gen: null };
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const gen = `gen-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const genDir = path.join(cacheDir, gen);

  let reused = 0;
  const fetch = [];
  try {
    for (const o of objects) {
      const rel = o.name.slice(prefix.length);
      const dest = path.join(genDir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const old = reusable(o);
      if (old) {
        fs.copyFileSync(old, dest);
        reused++;
      } else {
        fetch.push({ o, dest });
      }
    }
    await eachLimit(fetch, concurrency, async ({ o, dest }) => {
      const buf = await backend.get(o.name);
      await verify(backend, o, buf, "pull");
      fs.writeFileSync(dest, buf);
    });
  } catch (err) {
    // Keep what landed: genDir already holds everything reused from the old
    // partial copy, so it replaces it.
    fs.rmSync(partialDir, { recursive: true, force: true });
    try {
      fs.renameSync(genDir, partialDir);
    } catch {
      fs.rmSync(genDir, { recursive: true, force: true });
    }
    throw err;
  }
  fs.rmSync(partialDir, { recursive: true, force: true });

  const link = path.join(cacheDir, `.current-${randomBytes(3).toString("hex")}`);
  fs.symlinkSync(gen, link);
  fs.renameSync(link, cur);

  // Keep the copy just replaced: a reader that resolved `current` a moment
  // ago may still be walking it. It goes on the next pull.
  const keep = new Set([gen, prev && path.basename(prev)]);
  for (const name of fs.readdirSync(cacheDir)) {
    if (name.startsWith("gen-") && !keep.has(name)) fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
  }
  return { fetched: fetch.length, reused, gen };
}

// Files a fresh target may already hold without counting as a tree: setup
// writes hud.local.toml first, since restore needs it to find the remote.
const RESTORE_IGNORES = (name) => name.startsWith(".") || PRIVATE_FILES.has(name);
const STAGING = ".hud-restore";

/**
 * Restore hosts/<host>/ into `dest`, a working tree rather than a cache.
 *
 * A non-empty `dest` is refused unless `force`; with it, files that differ
 * are replaced and nothing is deleted, so local work survives. Everything is
 * downloaded into <dest>/.hud-restore first and moved into place only once it
 * has all arrived, so a restore that fails leaves the tree as it was, and the
 * rerun reuses whatever the staging copy already holds.
 */
export async function restore(opts) {
  hostPrefix(opts.host);
  fs.mkdirSync(opts.dest, { recursive: true });
  return withLock(path.join(opts.dest, `${STAGING}.lock`), () => restoreUnlocked(opts), { waitMs: opts.lockWaitMs });
}

async function restoreUnlocked({ backend, host, dest, force = false, concurrency = DEFAULT_CONCURRENCY }) {
  const prefix = hostPrefix(host);
  const objects = await backend.list(prefix);
  if (!objects.length) throw new Error(`restore: nothing under ${prefix}; has that host pushed?`);
  for (const o of objects) {
    if (!safeRel(o.name.slice(prefix.length))) throw new Error(`restore: unsafe object name: ${o.name}`);
  }
  const occupied = fs.readdirSync(dest).filter((n) => !RESTORE_IGNORES(n));
  if (occupied.length && !force) {
    throw new Error(
      `restore: ${dest} is not empty (${occupied.slice(0, 3).join(", ")}${occupied.length > 3 ? ", ..." : ""}); ` +
        "pass --force to restore into it (files that differ are replaced, nothing is deleted), or --to another directory",
    );
  }

  const staging = path.join(dest, STAGING);
  const same = (file, o) => fs.existsSync(file) && fs.statSync(file).isFile() && md5(fs.readFileSync(file)) === o.md5;
  const move = [];
  const fetch = [];
  let unchanged = 0;
  let reused = 0;
  for (const o of objects) {
    const rel = o.name.slice(prefix.length).split("/");
    const target = path.join(dest, ...rel);
    const staged = path.join(staging, ...rel);
    if (same(target, o)) {
      unchanged++;
      continue;
    }
    move.push({ staged, target });
    if (same(staged, o)) reused++;
    else fetch.push({ o, staged });
  }
  await eachLimit(fetch, concurrency, async ({ o, staged }) => {
    const buf = await backend.get(o.name);
    await verify(backend, o, buf, "restore");
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, buf);
  });
  for (const { staged, target } of move) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(staged, target);
  }
  fs.rmSync(staging, { recursive: true, force: true });
  return { restored: move.length, unchanged, fetched: fetch.length, reused };
}
