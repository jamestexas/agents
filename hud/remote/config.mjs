// The two config shapes a remote adds, and where a pulled store lives.
//
//   [remote]            # hud.local.toml: the url is private, like [backup]
//   url  = "gs://<bucket>/<path>"
//   host = "<name>"     # optional; this machine's prefix, default its hostname
//   auth = "metadata"   # optional; auto | adc | metadata | gcloud (auth.mjs)
//   archive_days = 14   # optional; daily git bundles kept (archive.mjs); 0 turns them off
//
//   [read.<name>]
//   remote = "<host>"   # read another machine's prefix instead of a `path`
//
// A pulled store is the directory <cache>/<name>/current, which readStores
// treats like any other read store. The cache is $HUD_REMOTE_CACHE, else
// $XDG_CACHE_HOME/hud/remote, else <platform cache home>/hud/remote:
// ~/Library/Caches on macOS, ~/.cache elsewhere (CACHE_HOME below).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// What a [remote] table may say. The modules that act on it (auth.mjs,
// archive.mjs, sync.mjs) take these from here, so reading the config loads
// none of them.

/** The token sources `auth` may name; auth.mjs says what each one is. */
export const AUTH_MODES = ["auto", "adc", "metadata", "gcloud"];

/** How many days of archives are kept when `archive_days` is not set. */
export const DEFAULT_KEEP_DAYS = 14;

/**
 * A machine's prefix on the remote, `hosts/<host>/`. Throws on a name that
 * is not one path segment: a push lists and deletes under this prefix.
 */
export function hostPrefix(host) {
  if (typeof host !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host) || host.includes("..")) {
    throw new Error(`host must be one path segment of letters, digits, '.', '_' or '-': ${JSON.stringify(host)}`);
  }
  return `hosts/${host}/`;
}

const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Where a platform keeps per-user caches when XDG_CACHE_HOME is unset. One
// entry per platform that needs something other than ~/.cache, so a Linux
// specific (or any other) is one line here.
//
//   darwin  ~/Library/Caches. Spotlight indexes ~/.cache, and every pull
//           writes a whole new tree, so each pull had it re-record ~20k
//           files; it skips ~/Library/Caches. (`.noindex` and
//           .metadata_never_index inside ~/.cache did not stop it.)
const CACHE_HOME = {
  darwin: (home) => path.join(home, "Library", "Caches"),
};

export function platformCacheHome(home, platform = process.platform) {
  return (CACHE_HOME[platform] ?? ((h) => path.join(h, ".cache")))(home);
}

export function remoteCacheBase(env = process.env, platform = process.platform) {
  if (env.HUD_REMOTE_CACHE) return env.HUD_REMOTE_CACHE;
  const base = env.XDG_CACHE_HOME || platformCacheHome(env.HOME || os.homedir(), platform);
  return path.join(base, "hud", "remote");
}

/** The cache directory for one remote read store; `current` inside it is the tree. */
export function remoteCacheDir(name, env = process.env) {
  return path.join(remoteCacheBase(env), name);
}

export function remoteConfig(cfg, { hostname = os.hostname } = {}) {
  const warns = [];
  const r = isTable(cfg?.remote) ? cfg.remote : {};
  const url = typeof r.url === "string" && r.url !== "" ? r.url : null;

  let host = null;
  if (url) {
    const want = typeof r.host === "string" && r.host !== "" ? r.host : hostname();
    try {
      hostPrefix(want);
      host = want;
    } catch {
      warns.push(`this machine's name ${JSON.stringify(want)} is not usable as a remote prefix; set [remote] host`);
    }
  }

  let auth = "auto";
  if (r.auth !== undefined) {
    if (AUTH_MODES.includes(r.auth)) auth = r.auth;
    else warns.push(`[remote] auth must be one of ${AUTH_MODES.join(", ")}; using auto`);
  }

  let archiveDays = DEFAULT_KEEP_DAYS;
  if (r.archive_days !== undefined) {
    if (Number.isInteger(r.archive_days) && r.archive_days >= 0) archiveDays = r.archive_days;
    else warns.push(`[remote] archive_days must be a whole number of days (0 turns archives off); using ${DEFAULT_KEEP_DAYS}`);
  }

  const stores = [];
  const read = isTable(cfg?.read) ? cfg.read : {};
  for (const [name, entry] of Object.entries(read)) {
    if (!isTable(entry) || typeof entry.remote !== "string") continue;
    if (!url) {
      warns.push(`read store '${name}' names a remote host but [remote] has no url; ignored`);
      continue;
    }
    stores.push({ name, host: entry.remote });
  }
  return { url, host, auth, archiveDays, stores, warns };
}

/**
 * One row per remote read store for `hud status`: whether its cache exists and
 * what the last pull recorded (remote/cli.mjs writes <cache>/status.json).
 * status is "ok", "failed" (the last good copy, if any, is still served) or
 * "not pulled".
 */
export function remoteStoreRows(cfg, env = process.env) {
  let recorded = {};
  try {
    recorded = JSON.parse(fs.readFileSync(path.join(remoteCacheBase(env), "status.json"), "utf8")).pull || {};
  } catch {
    recorded = {};
  }
  return remoteConfig(cfg).stores.map((s) => {
    const r = recorded[s.name];
    const pulled = fs.existsSync(path.join(remoteCacheDir(s.name, env), "current"));
    if (!pulled && !r?.ok) return { name: s.name, host: s.host, status: "not pulled", at: r?.at ?? null, error: r?.error ?? null };
    return { name: s.name, host: s.host, status: r && !r.ok ? "failed" : "ok", at: r?.at ?? null, error: r?.ok ? null : r?.error ?? null };
  });
}
