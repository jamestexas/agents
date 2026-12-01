// Push one machine's writable tree to hosts/<host>/ on a remote, and pull
// another machine's prefix into a local cache that the HUD reads as a store.
//
// Write 1:1 carries over from the stores model: a machine pushes only its own
// prefix, so two machines never write the same object and there is nothing to
// merge. Pull is the mirror: it writes only inside its cache directory.
//
// A pull builds a complete new copy beside the current one and then swaps a
// `current` symlink onto it with one rename, so a reader sees the old tree or
// the new one and never a mix. A pull that fails part-way removes its partial
// copy and leaves `current` where it was.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { SKIP_NAMES } from "../cards/kinds/fs.mjs";
import { md5 } from "./backend.mjs";

// Machine-private config: it is where the remote URL itself lives.
const PRIVATE_FILES = new Set(["hud.local.toml"]);

export function hostPrefix(host) {
  if (typeof host !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host) || host.includes("..")) {
    throw new Error(`host must be one path segment of letters, digits, '.', '_' or '-': ${JSON.stringify(host)}`);
  }
  return `hosts/${host}/`;
}

/**
 * Every file a push would send, as {rel, abs}. Skips what the tree walk
 * skips (dot-prefixed segments, `_hud`, `.git`), symlinks, and the private
 * overlay.
 */
export function localFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith(".") || SKIP_NAMES.has(d.name)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (!rel && PRIVATE_FILES.has(d.name)) continue;
      if (d.isDirectory()) walk(path.join(dir, d.name), r);
      else if (d.isFile()) out.push({ rel: r, abs: path.join(dir, d.name) });
    }
  };
  walk(root, "");
  return out;
}

export async function push({ root, backend, host, dryRun = false }) {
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
  let put = 0;
  let unchanged = 0;
  for (const f of files) {
    const name = prefix + f.rel;
    const buf = fs.readFileSync(f.abs);
    const have = remote.get(name);
    remote.delete(name);
    if (have && have.md5 === md5(buf)) {
      unchanged++;
      continue;
    }
    if (!dryRun) await backend.put(name, buf);
    put++;
  }
  if (!dryRun) for (const name of remote.keys()) await backend.del(name);
  return { put, unchanged, deleted: remote.size };
}

function safeRel(rel) {
  const segs = rel.split("/");
  return rel !== "" && !rel.includes("\\") && segs.every((s) => s !== "" && s !== "." && s !== "..");
}

const CURRENT = "current";

export async function pull({ backend, host, cacheDir, dryRun = false }) {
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
  const reusable = (o) => {
    const old = prevDir ? path.join(prevDir, ...o.name.slice(prefix.length).split("/")) : null;
    return old && fs.existsSync(old) && md5(fs.readFileSync(old)) === o.md5 ? old : null;
  };
  if (dryRun) {
    const reused = objects.filter(reusable).length;
    return { fetched: objects.length - reused, reused, gen: null };
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const gen = `gen-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const genDir = path.join(cacheDir, gen);

  let fetched = 0;
  let reused = 0;
  try {
    for (const o of objects) {
      const rel = o.name.slice(prefix.length);
      const dest = path.join(genDir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const old = reusable(o);
      if (old) {
        fs.copyFileSync(old, dest);
        reused++;
        continue;
      }
      const buf = await backend.get(o.name);
      if (md5(buf) !== o.md5) throw new Error(`pull: md5 mismatch for ${o.name}`);
      fs.writeFileSync(dest, buf);
      fetched++;
    }
  } catch (err) {
    fs.rmSync(genDir, { recursive: true, force: true });
    throw err;
  }

  const link = path.join(cacheDir, `.current-${randomBytes(3).toString("hex")}`);
  fs.symlinkSync(gen, link);
  fs.renameSync(link, cur);

  // Keep the copy just replaced: a reader that resolved `current` a moment
  // ago may still be walking it. It goes on the next pull.
  const keep = new Set([gen, prev && path.basename(prev)]);
  for (const name of fs.readdirSync(cacheDir)) {
    if (name.startsWith("gen-") && !keep.has(name)) fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
  }
  return { fetched, reused, gen };
}
