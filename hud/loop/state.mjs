// hud loop: what a loop keeps on disk beside its definition. state.json,
// events.jsonl, requests.jsonl, the acts.jsonl ledger (and the budget's
// projection read from it), the act log directory, and the done marks an act
// leaves in the tree (the done test and done.awaiting). And machineId: the
// machine and boot that a pid recorded in any of them is a pid on, which a
// job's heartbeat records too.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DAY_MS, STATE_SCHEMA, doneFor, fill, isObject, loopsDir } from "./config.mjs";

/** An empty state for a loop that has never run. */
export function emptyState(name) {
  return { schema: STATE_SCHEMA, name, day: null, dispatched_today: 0, items: {}, last_tick: null };
}

/**
 * Whether an act left its mark: the first file matching `done.file` (one `*`
 * per path segment allowed, filled from the item first) whose JSON has every
 * `done.equals` field at its filled value (or at one of them, for a list:
 * a mark an operator may move on, as from rendered to posted, stays done) and
 * no `done.not` field at its value. `not` is for a mark that looks finished but is not the work: a
 * preliminary pass, a dry run.
 */
export function isDone(root, def, vars) {
  return doneMark(root, def, vars) !== null;
}

/** The JSON of the first file that satisfies the done test (see isDone), or null. */
export function doneMark(root, def, vars) {
  return doneMarkFile(root, def, vars)?.data ?? null;
}

/** As doneMark, with the file it came from: `{file, data}`, or null. */
export function doneMarkFile(root, def, vars) {
  const done = doneFor(def, vars);
  const pattern = fill(done.file, vars);
  const filled = (v) => (typeof v === "string" ? fill(v, vars) : v);
  const want = Object.fromEntries(Object.entries(done.equals ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.map(filled) : filled(v)]));
  const refuse = Object.fromEntries(Object.entries(done.not ?? {}).map(([k, v]) => [k, typeof v === "string" ? fill(v, vars) : v]));
  for (const file of globFiles(root, pattern)) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (Object.entries(want).every(([k, v]) => (Array.isArray(v) ? v.includes(data?.[k]) : data?.[k] === v)) && !Object.entries(refuse).some(([k, v]) => data?.[k] === v)) return { file, data };
  }
  return null;
}

/**
 * With done.awaiting: whether the done mark says the act finished but its
 * result waits on the operator, as `{awaiting: <reason>, hold_kind}`, else
 * null. The reason is filled from the mark's own scalar fields, then the
 * item's, so "rendered {verdict} at {head}, not posted" reads the run.
 */
export function awaitingFor(root, def, vars) {
  const m = awaitingMark(root, def, vars);
  return m ? { awaiting: m.awaiting, hold_kind: m.hold_kind } : null;
}

/** As awaitingFor, with the done mark it read: `{awaiting, hold_kind, file, data}`, or null. */
export function awaitingMark(root, def, vars) {
  const aw = def.done ? doneFor(def, vars).awaiting : null;
  if (!aw) return null;
  const mark = doneMarkFile(root, def, vars);
  const data = mark?.data;
  if (!isObject(data)) return null;
  const filled = (v) => (typeof v === "string" ? fill(v, vars) : v);
  const match = Object.entries(aw.equals).every(([k, v]) => (Array.isArray(v) ? v.map(filled).includes(data[k]) : data[k] === filled(v)));
  if (!match) return null;
  const scalars = Object.fromEntries(Object.entries(data).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => [k, String(v)]));
  let reason = "the act finished; its result waits on you";
  if (aw.reason) {
    try {
      reason = fill(aw.reason, { ...vars, ...scalars });
    } catch {
      reason = aw.reason;
    }
  }
  return { awaiting: reason, hold_kind: aw.hold_kind || "you", file: mark.file, data };
}

/** Paths under root matching a pattern whose segments may contain `*`. */
export function globFiles(root, pattern) {
  let dirs = [root];
  const parts = pattern.split("/").filter(Boolean);
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const re = new RegExp("^" + part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
    const next = [];
    for (const dir of dirs) {
      let names;
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of names) {
        if (!re.test(d.name)) continue;
        if (last ? d.isFile() : d.isDirectory()) next.push(path.join(dir, d.name));
      }
    }
    dirs = next;
  }
  return dirs.sort();
}

export const stateFile = (root, name) => path.join(loopsDir(root), name, "state.json");
const eventsFile = (root, name) => path.join(loopsDir(root), name, "events.jsonl");
export const requestsFile = (root, name) => path.join(loopsDir(root), name, "requests.jsonl");

/**
 * Where a discover command records that its upstream asked it to wait (a
 * GitHub rate limit): { until (ISO), reason }. The loop passes the path to
 * discover as HUD_LOOP_WAIT_FILE; discover writes and removes it, the loop
 * only reads it.
 */
export const discoverWaitFile = (root, name) => path.join(loopsDir(root), name, "discover-wait.json");

/**
 * The wait discover recorded, while it stands: { until (epoch ms), reason },
 * else null. A file that is missing, unreadable, or names no time, or a time
 * already past, never stops a pass.
 */
export function readDiscoverWait(root, name, now = new Date()) {
  let w;
  try {
    w = JSON.parse(fs.readFileSync(discoverWaitFile(root, name), "utf8"));
  } catch {
    return null;
  }
  const until = Date.parse(w?.until ?? "");
  if (!Number.isFinite(until) || until <= now.getTime()) return null;
  return { until, reason: String(w?.reason ?? "discover asked to wait") };
}

/** A standing discover wait in one line: until when, how long from `now`, why. */
export function discoverWaitLine(w, now = new Date()) {
  const mins = Math.max(1, Math.ceil((w.until - now.getTime()) / 60_000));
  return `discover waits until ${new Date(w.until).toISOString().slice(11, 16)} UTC (${mins}m): ${w.reason}`;
}

/** How long a request waits for its item to be acted on before it lapses. */
export const REQUEST_TTL_MS = DAY_MS;

/**
 * Asks the loop to act on one item by hand. Appended, never rewritten here,
 * so it cannot race the running loop's own writes; the next pass reads it.
 *
 * `opts` rides on the row and applies to this request only:
 *   slack                       {channel, ts}: the ask came from Slack, so
 *                               it does not force past another person's
 *                               review at the head (see requestEnv)
 *   over_budget                 true: dispatched past caps.usd_per_day
 *   despite_changes_requested   true: a hand request goes past another
 *                               person's changes-requested at the head
 */
export function addRequest(root, name, ref, now = new Date(), opts = {}) {
  const file = requestsFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { ref, at: now.toISOString() };
  if (isObject(opts.slack) && opts.slack.channel && opts.slack.ts) row.slack = { channel: String(opts.slack.channel), ts: String(opts.slack.ts) };
  if (opts.over_budget === true) row.over_budget = true;
  if (opts.despite_changes_requested === true) row.despite_changes_requested = true;
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

/**
 * The environment a request's one-item command runs with, so the discover
 * command knows the item was asked for, where from, and what the asker
 * waived. Explicit, one variable per fact:
 *
 *   HUD_LOOP_REQUEST=1                        asked for by hand or from Slack
 *   HUD_LOOP_REQUEST_SOURCE=slack|hand        a Slack ask does not force past
 *                                             another person's review at the head
 *   HUD_LOOP_DESPITE_CHANGES_REQUESTED=1      a hand request goes past another
 *                                             person's changes-requested at the head
 *   HUD_LOOP_REQUEST_AT=<ISO>                 when it was asked: a re-review of a
 *                                             head already reviewed is one per request
 */
export function requestEnv(r = {}) {
  return {
    HUD_LOOP_REQUEST: "1",
    HUD_LOOP_REQUEST_SOURCE: r.slack ? "slack" : "hand",
    ...(typeof r.at === "string" && r.at ? { HUD_LOOP_REQUEST_AT: r.at } : {}),
    ...(r.despite_changes_requested === true ? { HUD_LOOP_DESPITE_CHANGES_REQUESTED: "1" } : {}),
  };
}

// ------------------------------------------------------------------ the act ledger

/**
 * loops/<name>/acts.jsonl: one line per settled act (and per triage skip),
 * so `hud loop stats` and the budget's projection have a history longer than
 * the state's one day of spend. Fields: id, generation, session, lane,
 * started, settled, outcome (done | failed | deadletter | triage-skip),
 * cost_usd (null when the act reported nothing), cost_charged_usd and
 * cost_source "budget" (when it reported nothing and caps.usd_per_day
 * charged it its --max-budget-usd instead), exit and signal (how the act's
 * process ended, null when unknown), mode and triage (when a triage
 * decided), mark (the done mark's file, relative to the tree). Kept
 * to ACTS_KEEP_DAYS once it passes ACTS_TRIM_BYTES.
 */
const actsFile = (root, name) => path.join(loopsDir(root), name, "acts.jsonl");
export const ACTS_KEEP_DAYS = 30;
const ACTS_TRIM_BYTES = 512 * 1024;

export function appendAct(root, name, row, now = new Date()) {
  const file = actsFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size <= ACTS_TRIM_BYTES) return;
  const keep = readActs(root, name).filter((a) => now - Date.parse(a.settled ?? a.started ?? 0) < ACTS_KEEP_DAYS * DAY_MS);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, keep.map((a) => JSON.stringify(a)).join("\n") + (keep.length ? "\n" : ""));
  fs.renameSync(tmp, file);
}

/** Every ledger line that parses, oldest first. */
export function readActs(root, name) {
  let text = "";
  try {
    text = fs.readFileSync(actsFile(root, name), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const a = JSON.parse(line);
      if (isObject(a) && typeof a.id === "string") out.push(a);
    } catch {
      /* a torn line */
    }
  }
  return out;
}

export const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** How many recent reported acts the budget's projection reads. */
export const PROJECT_FROM = 20;

/**
 * The act's own dollar ceiling, when its command carries `--max-budget-usd N`
 * (or `--max-budget-usd=N`), filled from the loop's vars; else null.
 */
export function maxBudgetOf(def) {
  return maxBudgetIn(def.act.cmd, def.vars ?? {});
}

/**
 * The `--max-budget-usd` a command carries, filled from `vars`, else null
 * (no flag, a value `vars` cannot fill, or not a positive number). Given an
 * act's filled argv and no vars, it is the budget that one act was given,
 * lane vars and all.
 */
export function maxBudgetIn(cmd, vars = {}) {
  for (let i = 0; i < cmd.length; i++) {
    let v = null;
    if (cmd[i] === "--max-budget-usd") v = cmd[i + 1];
    else if (cmd[i].startsWith("--max-budget-usd=")) v = cmd[i].slice("--max-budget-usd=".length);
    if (v === null || v === undefined) continue;
    try {
      v = fill(v, vars);
    } catch {
      return null; // a per-item value: no single ceiling
    }
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * What the next act is projected to cost: the median of the last
 * PROJECT_FROM reported act costs in the ledger, capped by the act's own
 * --max-budget-usd. With no reported act yet, 0: there is no evidence, so the
 * budget binds only once today's reported spend reaches it.
 */
export function projectedCost(root, def) {
  const costs = readActs(root, def.name)
    .filter((a) => a.outcome !== "triage-skip" && typeof a.cost_usd === "number")
    .slice(-PROJECT_FROM)
    .map((a) => a.cost_usd);
  const m = median(costs);
  if (m === null) return 0;
  const ceiling = maxBudgetOf(def);
  return ceiling === null ? m : Math.min(m, ceiling);
}

/** Pending requests, newest per ref, lapsed ones dropped. */
export function readRequests(root, name, now = new Date()) {
  let text = "";
  try {
    text = fs.readFileSync(requestsFile(root, name), "utf8");
  } catch {
    return [];
  }
  const byRef = new Map();
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line);
      if (typeof r?.ref === "string" && now - Date.parse(r.at) < REQUEST_TTL_MS) byRef.set(r.ref, r);
    } catch {
      /* a torn or foreign line */
    }
  }
  return [...byRef.values()];
}

/**
 * Drops the requests this pass settled, re-reading the file first so a
 * request appended while the pass ran survives.
 */
export function dropRequests(root, name, settled, now) {
  if (!settled.size) return;
  const pending = readRequests(root, name, now).filter((r) => !settled.has(r.ref));
  const file = requestsFile(root, name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, pending.map((r) => JSON.stringify(r)).join("\n") + (pending.length ? "\n" : ""));
  fs.renameSync(tmp, file);
}

export const logDir = (root, name) => path.join(root, ".generated", "loops", name);

export function readState(root, name) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(root, name), "utf8"));
    return isObject(s) && isObject(s.items) ? s : emptyState(name);
  } catch {
    return emptyState(name);
  }
}

export function writeState(root, name, state) {
  const file = stateFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...state, updated: new Date().toISOString() }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function appendEvent(root, name, event) {
  const file = eventsFile(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), loop: name, ...event }) + "\n");
}

/**
 * What a recorded pid is a pid on: this boot of this machine. A state restored
 * onto a new machine, or read after a reboot, carries pids that name nothing
 * there, or name some other process. The boot id tells them apart on Linux;
 * elsewhere the host name is the best there is.
 */
export function machineId() {
  try {
    return `${os.hostname()}/${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`;
  } catch {
    return os.hostname();
  }
}
