// gh-token.mjs: GitHub tokens from a command, for everything a loop runs.
//
// By default every `gh` a loop runs (its discover, its acts, the review
// scripts and agents inside them, git through `gh auth git-credential`) uses
// whatever login `gh` has stored. A machine that should not lend the HUD a
// person's login instead names a command that prints a token:
//
//   HUD_GH_TOKEN_COMMAND            the token for reads (the default use)
//   HUD_GH_DISCOVERY_TOKEN_COMMAND  for discover only, when set; else the above
//   HUD_GH_POST_TOKEN_COMMAND       for posting a review, and nothing else
//
// When any of them is set, the loop puts a `gh` shim (gh-token/gh) first on
// its children's PATH. The shim picks the command for its use
// (HUD_GH_TOKEN_USE: read, discovery or post), runs it, and runs the real gh
// with GH_TOKEN set to what it printed. The review skill's post step marks
// its one POST as `post`, and discover runs as `discovery`. Everything else
// is a read.
//
// It fails closed. A command that fails or prints nothing stops the gh call;
// there is no fallback to the stored login, which would be the quiet wrong
// answer. A post with a read command configured but no post command is
// refused for the same reason. With none of the three set, nothing changes.
//
// A minted token is kept until HUD_GH_TOKEN_TTL seconds old (default 2700,
// 45 minutes, under the hour most minted tokens live), so a review's hundred
// gh calls mint once. The cache is a 0600 file in a 0700 directory of this
// user's under $XDG_RUNTIME_DIR (memory-backed on Linux), else the system
// temp directory. It holds a token, so it is never under the HUD tree, which
// syncs. The shim never prints a token.
//
// A command runs with the shim off its PATH, so `gh auth token` reaches the
// real gh: HUD_GH_DISCOVERY_TOKEN_COMMAND='gh auth token' keeps discover on
// the stored login while acts use minted tokens.
//
// This separates uses against accidents, not against a determined agent: an
// act runs as you, and can run any of these commands itself.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SHIM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "gh-token");
const COMMANDS = ["HUD_GH_TOKEN_COMMAND", "HUD_GH_DISCOVERY_TOKEN_COMMAND", "HUD_GH_POST_TOKEN_COMMAND"];
export const USES = ["read", "discovery", "post"];
const DEFAULT_TTL = 2700;

const set = (v) => typeof v === "string" && v.trim() !== "";

/** Whether this environment names any token command. */
export const configured = (env = process.env) => COMMANDS.some((k) => set(env[k]));

/** `env` with the shim first on PATH when a token command is configured; else `env` unchanged. */
export function withGhToken(env) {
  if (!configured(env)) return env;
  const parts = String(env.PATH ?? "").split(path.delimiter).filter((p) => p && p !== SHIM_DIR);
  return { ...env, PATH: [SHIM_DIR, ...parts].join(path.delimiter) };
}

/**
 * The command for a use: { cmd, name } to mint with, { cmd: null } to run gh
 * as it is (nothing configured for this use), or { refuse } when running it
 * as it is would fall back to the stored login against the configuration.
 */
export function commandFor(use, env = process.env) {
  if (!USES.includes(use)) return { refuse: `HUD_GH_TOKEN_USE=${JSON.stringify(use)} is not one of ${USES.join(", ")}` };
  if (use === "post") {
    if (set(env.HUD_GH_POST_TOKEN_COMMAND)) return { cmd: env.HUD_GH_POST_TOKEN_COMMAND, name: "HUD_GH_POST_TOKEN_COMMAND" };
    if (configured(env)) return { refuse: "posting needs HUD_GH_POST_TOKEN_COMMAND; refusing to post with the read token or a stored login" };
    return { cmd: null };
  }
  if (use === "discovery" && set(env.HUD_GH_DISCOVERY_TOKEN_COMMAND)) return { cmd: env.HUD_GH_DISCOVERY_TOKEN_COMMAND, name: "HUD_GH_DISCOVERY_TOKEN_COMMAND" };
  if (set(env.HUD_GH_TOKEN_COMMAND)) return { cmd: env.HUD_GH_TOKEN_COMMAND, name: "HUD_GH_TOKEN_COMMAND" };
  return { cmd: null };
}

function cacheDir(env) {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const dir = path.join(env.XDG_RUNTIME_DIR || os.tmpdir(), `hud-gh-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  // Someone else's directory, a link, or one others can read is not a place for a token.
  if (!st.isDirectory() || (typeof process.getuid === "function" && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory of this user's; not caching a token there`);
  }
  return dir;
}

function ttlOf(env) {
  if (env.HUD_GH_TOKEN_TTL === undefined || env.HUD_GH_TOKEN_TTL === "") return DEFAULT_TTL;
  const n = Number(env.HUD_GH_TOKEN_TTL);
  if (!Number.isFinite(n) || n < 0) throw new Error(`HUD_GH_TOKEN_TTL=${JSON.stringify(env.HUD_GH_TOKEN_TTL)} is not a number of seconds`);
  return n;
}

/**
 * The environment a token command runs in: the shim off PATH, so a command
 * like `gh auth token` reaches the real gh (and its stored login) rather than
 * this shim minting with itself; and HUD_GH_TOKEN_MINTING set, so a command
 * that names the shim by its path is refused instead of recursing.
 */
export function mintEnv(env) {
  let self = SHIM_DIR;
  try {
    self = fs.realpathSync(SHIM_DIR);
  } catch {
    // keep the path as written
  }
  const keep = (d) => {
    if (!d || d === SHIM_DIR) return false;
    try {
      return fs.realpathSync(d) !== self;
    } catch {
      return true;
    }
  };
  const out = { ...env, PATH: String(env.PATH ?? "").split(path.delimiter).filter(keep).join(path.delimiter), HUD_GH_TOKEN_MINTING: "1" };
  delete out.HUD_GH_TOKEN_USE;
  return out;
}

/** The token for `cmd`, from the cache while fresh, else minted by running it. Throws when the command fails. */
export function tokenFor(cmd, name, { env = process.env, now = Date.now(), run = (c) => spawnSync("/bin/sh", ["-c", c], { encoding: "utf8", env: mintEnv(env), timeout: 60_000 }) } = {}) {
  const ttl = ttlOf(env);
  const dir = cacheDir(env);
  const file = path.join(dir, `${crypto.createHash("sha256").update(cmd).digest("hex").slice(0, 16)}.json`);
  if (ttl > 0) {
    try {
      const c = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof c.token === "string" && c.token && now - c.minted_at < ttl * 1000) return c.token;
    } catch {
      // absent or unreadable: mint
    }
  }
  const r = run(cmd);
  const token = String(r.stdout ?? "").trim();
  if (r.error || r.status !== 0 || !token) {
    const why = r.error ? r.error.message : r.status !== 0 ? `exit ${r.status}` : "it printed nothing";
    // stderr is the command's own; the token is on stdout, never echoed.
    const said = String(r.stderr ?? "").trim().split("\n").pop();
    throw new Error(`${name} failed (${why})${said ? `: ${said}` : ""}`);
  }
  if (/\s/.test(token)) throw new Error(`${name} printed more than one word; a token is one`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ token, minted_at: now }), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return token;
}

/** The real gh: the first `gh` on PATH that is not this shim. */
export function realGh(env = process.env) {
  const self = fs.realpathSync(SHIM_DIR);
  for (const d of String(env.PATH ?? "").split(path.delimiter)) {
    if (!d) continue;
    let real;
    try {
      real = fs.realpathSync(d);
    } catch {
      continue;
    }
    if (real === self) continue;
    const p = path.join(d, "gh");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // not here
    }
  }
  return null;
}

/** The shim: mint for this use, then run the real gh with GH_TOKEN. Returns the exit code. */
export function shim(argv, env = process.env) {
  const fail = (msg) => {
    process.stderr.write(`hud gh-token: ${msg}\n`);
    return 1;
  };
  // A token command that ran this shim again would mint with itself forever.
  if (env.HUD_GH_TOKEN_MINTING) return fail("a token command ran the gh-token shim; name the real gh, or a command that does not call it");
  const use = env.HUD_GH_TOKEN_USE || "read";
  const c = commandFor(use, env);
  if (c.refuse) return fail(c.refuse);
  const gh = realGh(env);
  if (!gh) return fail("no gh on PATH besides this shim");
  const childEnv = { ...env };
  if (c.cmd) {
    try {
      childEnv.GH_TOKEN = tokenFor(c.cmd, c.name, { env });
    } catch (e) {
      return fail(`${e.message}; not running gh with a stored login instead`);
    }
    delete childEnv.GITHUB_TOKEN;
  }
  const r = spawnSync(gh, argv, { stdio: "inherit", env: childEnv });
  if (r.error) return fail(`could not run ${gh}: ${r.error.message}`);
  if (r.signal) {
    process.kill(process.pid, r.signal);
    return 1;
  }
  return r.status ?? 1;
}
