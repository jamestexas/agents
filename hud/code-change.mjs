// Lets a long-lived job notice that its own code changed.
//
// `hud remote run`, `hud mail poll`, `hud loop run` and a command job's runner
// are each one node process that imports its modules once, at start. Updating
// the checkout (a git pull, a fast-forward) changes nothing in a process that
// is already running: the job keeps the old code until something restarts it.
//
// Every one of those jobs runs under a supervisor that starts it again when it
// exits (systemd's Restart=always, launchd's KeepAlive), and each is written so
// a restart between cycles loses nothing. So the fix is to exit there: after a
// cycle, a supervised job compares the code it started with to the code on
// disk, and on a difference it says so and exits 0. The supervisor brings it
// back on the new code, RestartSec (or ThrottleInterval) later.
//
// Unsupervised, as when a person runs `hud remote run` in a terminal, nothing
// would start it again, so it never exits for this.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Directories under the machinery that hold no code a job loads. */
const SKIP = new Set(["test", "ui", "docs", "mod", "node_modules", ".git"]);

/**
 * Whether something will start this process again when it exits: systemd sets
 * INVOCATION_ID for a unit's processes, and launchd names a hud job's agent
 * in XPC_SERVICE_NAME (a terminal's is `0` or the terminal's own id).
 * HUD_RESTART_ON_CODE_CHANGE=0 or 1 overrides the guess.
 */
export function supervised(env = process.env) {
  const o = env.HUD_RESTART_ON_CODE_CHANGE;
  if (o === "0") return false;
  if (o === "1") return true;
  if (env.INVOCATION_ID) return true;
  return /^local\.hud(\.|$)/.test(env.XPC_SERVICE_NAME || "");
}

/**
 * A short fingerprint of the code under `dir`: every .mjs file and the `hud`
 * script, outside tests, docs and the browser bundle. A pull rewrites what it
 * changes, so the newest mtime moves; a file added or removed moves the count.
 */
export function codeStamp(dir = HERE) {
  let count = 0;
  let newest = 0;
  let bytes = 0;
  const walk = (d, top) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(p, false);
        continue;
      }
      if (!(e.name.endsWith(".mjs") || (top && e.name === "hud"))) continue;
      try {
        const st = fs.statSync(p);
        count++;
        bytes += st.size;
        newest = Math.max(newest, st.mtimeMs);
      } catch {
        // gone between the listing and the stat: the next look counts it
      }
    }
  };
  walk(dir, true);
  return `${count}:${bytes}:${newest}`;
}

/**
 * Returns a function to call between cycles: null while the code is the code
 * this process started with, else the line to log before exiting 0. Always
 * null when unsupervised. HUD_CODE_DIR names another directory to watch.
 */
export function codeWatcher({ env = process.env, dir = env.HUD_CODE_DIR || HERE, stamp = codeStamp } = {}) {
  if (!supervised(env)) return () => null;
  const first = stamp(dir);
  return () =>
    stamp(dir) === first
      ? null
      : `${new Date().toISOString()} hud code changed under ${dir} since this process started; exiting so its supervisor restarts it on the new code\n`;
}
