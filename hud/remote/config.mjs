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
// $XDG_CACHE_HOME/hud/remote, else ~/.cache/hud/remote.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_KEEP_DAYS } from "./archive.mjs";
import { AUTH_MODES } from "./auth.mjs";
import { hostPrefix } from "./sync.mjs";

const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function remoteCacheBase(env = process.env) {
  if (env.HUD_REMOTE_CACHE) return env.HUD_REMOTE_CACHE;
  const xdg = env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), ".cache");
  return path.join(xdg, "hud", "remote");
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
