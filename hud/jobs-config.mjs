// hud job: what a job is, which jobs run on this machine, and the heartbeat
// each one keeps. `hud job` is the command over them (jobs.mjs), the runner
// runs one (jobs-run.mjs) and the status summary reports on them
// (jobs-status.mjs). All three read this module and it imports none of them.
// The summary is served by a server that only reads, and while these lived
// in jobs.mjs that server loaded the job runner to get three names.
//
// What a job is comes from two places, and only two:
//
//   - A loop job is its loop file. loops/<name>.json is content and syncs with
//     the tree, so the job's name, the unit instance and the loop's state
//     directory are one name and cannot drift apart.
//   - Everything else, and which jobs run HERE, is hud.local.toml: `[jobs] run`
//     lists the jobs this machine runs, and `[jobs.<name>]` declares a job that
//     is not a loop. That file is machine-local, never synced and never served,
//     so two machines cannot both claim a job by sharing a config, and a
//     command path that names something private never reaches the port.
//
// Kinds are a closed set. A job that is neither a loop, the remote sync nor
// the server is a command, so a private context extends the HUD with commands
// and config, never with a new kind in this file.
//
// A stanza is checked on its own, as cards are (cards/registry.mjs): one that
// cannot run is kept with its reason, said by `list` and `status`, and every
// other job is unaffected.

import fs from "node:fs";
import path from "node:path";

import { checkHours, listLoops, parseDuration } from "./loop/config.mjs";
import { CONFIG_TOML, loadLocalLayers, parseToml } from "./tree.mjs";

export const HEARTBEAT_SCHEMA = "hud.job-heartbeat/1";
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
/**
 * What a token looks like: GitHub's prefixes, a JWT, or a long unbroken run of
 * token characters. hud.local.toml is plain config, never a secret store, so a
 * value shaped like one is refused rather than written into every job.
 */
const TOKENISH = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9+_-]{40,}/;

/**
 * `[jobs.env]`: names and string values every job on this machine gets in its
 * environment, applied by the runner whatever starts it (systemd, launchd or
 * by hand). Errors refuse the whole table; a job does not run on half of it.
 * @returns {{env: Record<string,string>, errors: string[]}}
 */
export function jobsEnvOf(raw) {
  const errors = [];
  if (raw === undefined) return { env: {}, errors };
  if (!isObject(raw)) return { env: {}, errors: ["jobs.env: not a table of NAME = \"value\""] };
  const env = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ENV_NAME.test(k)) errors.push(`jobs.env.${k}: a name is upper-case letters, digits and underscores`);
    else if (k === "HUD_ROOT") errors.push("jobs.env.HUD_ROOT: set by the runner, not here");
    else if (typeof v !== "string") errors.push(`jobs.env.${k}: must be a string`);
    else if (TOKENISH.test(v)) errors.push(`jobs.env.${k}: looks like a token; hud.local.toml holds commands that print one, never the token itself`);
    else env[k] = v;
  }
  return errors.length ? { env: {}, errors } : { env, errors };
}
const BOARD = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]{0,59})$/;
/** The longest a Node timer can wait; past it, setTimeout fires after 1ms. */
const MAX_TIMER = 2 ** 31 - 1;
/** How long a stopped command has after SIGTERM before its group gets SIGKILL. */
export const STOP_GRACE = 10_000;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strList = (v) => Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s !== "");

/**
 * Every kind. `status: "now"` kinds run; a `"next"` kind is declared so a
 * stanza for it is told apart from a typo. `settings` is what a stanza of the
 * kind may say besides `kind`.
 */
export const KINDS = Object.freeze({
  loop: Object.freeze({ status: "now", required: [], settings: [], runs: "hud loop run <name>: the loop file is the whole config" }),
  sync: Object.freeze({ status: "now", required: [], settings: [], runs: "hud remote run: configured by [remote]" }),
  mail: Object.freeze({ status: "now", required: [], settings: [], runs: "hud mail poll: the fast mail poller, configured by [remote] and the [read.*] remote stores" }),
  serve: Object.freeze({ status: "now", required: [], settings: [], runs: "the HUD server: configured by [serve]" }),
  command: Object.freeze({ status: "now", required: ["cmd", "every"], settings: ["cmd", "every", "hours", "board", "stop_grace"], runs: "cmd every `every`, inside `hours`; with `board`, stdout is a hud.board/1 written through writeBoard" }),
});

/** Jobs every machine can run without declaring them; a loop of the same name wins. */
const BUILT_IN = { remote: "sync", mail: "mail", serve: "serve" };

/**
 * The jobs this tree and this machine declare.
 *
 * @returns {{jobs: Map<string, object>, run: string[], errors: string[], warnings: string[]}}
 *   `jobs` holds a job per name, or `{name, kind?, error}` for one that cannot
 *   run; `run` is `[jobs] run`, less names that are not jobs; `errors` repeats
 *   every refusal, `warnings` what was read but ignored.
 */
export function loadJobs(root, { kinds = KINDS } = {}) {
  const jobs = new Map();
  const errors = [];
  const warnings = [];
  const loops = new Set(listLoops(root));
  for (const name of loops) jobs.set(name, { name, kind: "loop" });
  for (const [name, kind] of Object.entries(BUILT_IN)) if (!loops.has(name)) jobs.set(name, { name, kind });

  const shared = readShared(root);
  if (shared && "jobs" in shared) warnings.push(`[jobs] in ${CONFIG_TOML} is ignored: which jobs run is machine-local, so [jobs] goes in hud.local.toml`);
  const table = loadLocalLayers(root)?.data?.jobs;
  const conf = isObject(table) ? table : {};
  if (table !== undefined && !isObject(table)) errors.push("jobs: not a table");

  const { env, errors: envErrors } = jobsEnvOf(conf.env);
  errors.push(...envErrors);

  for (const [name, raw] of Object.entries(conf)) {
    if (name === "run" || name === "env") continue;
    const where = `jobs.${name}`;
    if (!NAME.test(name)) {
      errors.push(`${where}: name must be lowercase letters, digits and dashes`);
      continue;
    }
    const built = checkJob(name, raw, { kinds, loops });
    if (built.error) {
      const line = `${where}: ${built.error}`;
      errors.push(line);
      jobs.set(name, { name, ...(built.kind ? { kind: built.kind } : {}), error: line });
    } else {
      jobs.set(name, built.job);
    }
  }

  const run = [];
  if (conf.run !== undefined && !(Array.isArray(conf.run) && conf.run.every((s) => typeof s === "string"))) {
    errors.push('jobs.run: must list job names, like run = ["reviews"]');
  }
  for (const name of Array.isArray(conf.run) ? conf.run : []) {
    if (typeof name !== "string") continue;
    if (!jobs.has(name)) errors.push(`jobs.run: "${name}" is not a job (a loops/<name>.json, a [jobs.<name>], remote, mail or serve)`);
    else if (!run.includes(name)) run.push(name);
  }
  return { jobs, run, env, errors, warnings };
}

function readShared(root) {
  try {
    return parseToml(fs.readFileSync(path.join(root, CONFIG_TOML), "utf8")).data;
  } catch {
    return null;
  }
}

/** One stanza into one job, or the reasons it cannot be one. */
function checkJob(name, raw, { kinds, loops }) {
  if (!isObject(raw)) return { error: "not a table" };
  const kind = raw.kind;
  if (typeof kind !== "string" || kind === "") return { error: "kind is required" };
  if (loops.has(name) && kind !== "loop") return { error: `loops/${name}.json makes ${name} a loop job; name this one something else` };
  const spec = kinds[kind];
  if (!spec) return { error: `unknown kind "${kind}" (one of ${Object.keys(kinds).filter((k) => kinds[k].status === "now").join(", ")})` };
  const problems = [];
  for (const field of spec.required) if (raw[field] === undefined) problems.push(`${kind} needs ${field}`);
  if (problems.length) return { kind, error: problems.join("; ") };
  if (spec.status !== "now") return { kind, error: `kind "${kind}" is not built yet` };
  for (const key of Object.keys(raw)) {
    if (key === "kind" || spec.settings.includes(key)) continue;
    if (kind === "loop" && key === "hours") problems.push(`hours: the loop owns its hours; set them in loops/${name}.json`);
    else if (kind === "loop") problems.push(`${key}: a loop job takes no settings here; loops/${name}.json is its config`);
    else problems.push(`${key}: a ${kind} job takes no ${key}`);
  }
  if (kind === "loop" && !loops.has(name)) problems.push(`no loops/${name}.json, so there is no loop to run`);
  const job = { name, kind };
  if (kind === "command") {
    if (!strList(raw.cmd)) problems.push("cmd must be a command: a non-empty list of strings");
    job.cmd = raw.cmd;
    job.every = parseDuration(raw.every);
    if (job.every === null) problems.push('every must look like "5m", "45s" or "2h"');
    else if (job.every > MAX_TIMER) problems.push("every must be under 24 days: a longer wait overflows the timer and would run at once");
    job.stop_grace = raw.stop_grace === undefined ? STOP_GRACE : parseDuration(raw.stop_grace);
    if (job.stop_grace === null) problems.push('stop_grace must look like "10s" or "1m"');
    else if (job.stop_grace > MAX_TIMER) problems.push("stop_grace must be under 24 days");
    job.hours = raw.hours === undefined ? null : checkHours(raw.hours, problems);
    if (raw.board !== undefined) {
      const m = typeof raw.board === "string" ? BOARD.exec(raw.board) : null;
      if (!m) problems.push('board must be "<project>/<name>", both lowercase with dashes');
      else job.board = { project: m[1], name: m[2] };
    }
  }
  return problems.length ? { kind, error: problems.join("; ") } : { job };
}

// ---------------------------------------------------------------- heartbeat

export const heartbeatFile = (root, name) => path.join(root, ".generated", "jobs", `${name}.json`);

export function readHeartbeat(root, name) {
  try {
    const hb = JSON.parse(fs.readFileSync(heartbeatFile(root, name), "utf8"));
    return isObject(hb) ? hb : null;
  } catch {
    return null;
  }
}

/** Merges `patch` into the job's heartbeat. Written whole and renamed, so a reader never sees half. */
export function beat(root, name, patch) {
  const file = heartbeatFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { ...(readHeartbeat(root, name) ?? {}), schema: HEARTBEAT_SCHEMA, name, ...patch, updated: new Date().toISOString() };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return next;
}

/**
 * What a heartbeat may say about a failed run: the command's name and how it
 * ended, never its arguments or a path. The heartbeat is served by /api/job,
 * and a command line can name something private, which is why [jobs] is not
 * served either. What the command printed goes to the job's log instead.
 */
export const SAFE_ERROR = /^([\w.+-]+: (exit \d+|killed by SIG[A-Z0-9]+|not found|could not start|timed out after \d+[sm])|board not written: [a-z0-9 ./-]+|pass failed; see hud job logs [a-z0-9-]+)$/;
