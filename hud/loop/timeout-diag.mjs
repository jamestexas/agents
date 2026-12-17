// hud loop: what an act was doing when act.timeout killed it. An act that
// hangs looks like any slow one until the timeout, then like any failure:
// an empty log, no cost, "timed out". Taken just before the kill, this says
// what it was waiting in (its child processes), and how long it had been
// quiet (its log's last write, and its Claude session transcript's), so a
// hang of a new kind is visible the first time it happens.
//
// Every part is best effort and never throws: a diagnosis that fails leaves
// its field null and says why in `errors`; it never fails the settle.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_CHILDREN = 20;
const MAX_COMMAND = 300;

/** Rows of `ps -o pid=,ppid=,command=` output; lines that are not one are skipped. */
export function parsePs(stdout) {
  const rows = [];
  for (const line of String(stdout).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return rows;
}

/** Every process on this machine, from `ps` (macOS and Linux both have it). Throws when ps cannot run. */
export function listProcesses() {
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", timeout: 3000, maxBuffer: 8 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`ps exited ${r.status}: ${String(r.stderr).trim().split("\n").pop()}`);
  return parsePs(r.stdout);
}

/** The processes under `pid`, every generation, breadth first; not `pid` itself. */
export function descendants(rows, pid) {
  const byParent = new Map();
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
    byParent.get(r.ppid).push(r);
  }
  const out = [];
  const seen = new Set([pid]);
  const queue = [pid];
  while (queue.length) {
    for (const r of byParent.get(queue.shift()) ?? []) {
      if (seen.has(r.pid)) continue;
      seen.add(r.pid);
      out.push(r);
      queue.push(r.pid);
    }
  }
  return out;
}

/**
 * The act's Claude session transcript, or null. Claude Code writes a session
 * to <config dir>/projects/<its cwd, mangled>/<session id>.jsonl; the cwd's
 * mangling is Claude's to change, so this looks in every project directory
 * for the session id, which is a UUID and so names one file. The config dir
 * is the act's CLAUDE_CONFIG_DIR, else ~/.claude, as Claude Code reads it.
 * Null when the act never ran claude with --session-id {session}.
 */
export function transcriptFile(session, env = process.env) {
  if (typeof session !== "string" || !/^[A-Za-z0-9-]+$/.test(session)) return null;
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  let dirs;
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = path.join(projects, d.name, `${session}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

const idleSince = (file, now) => Math.max(0, Math.round((now - fs.statSync(file).mtimeMs) / 1000));

/**
 * What an act was doing at the moment of its timeout kill:
 * `{ children: [{pid, ppid, command}] | null, log_idle_s, transcript_idle_s, errors? }`.
 * `pid` is the act's process, `log` its log file, `session` its session id,
 * `env` the environment it was started with.
 */
export function timeoutDiag({ pid, log, session, env = process.env, now = Date.now(), listProcesses: list = listProcesses }) {
  const errors = [];
  let children = null;
  try {
    children = descendants(list(), pid)
      .slice(0, MAX_CHILDREN)
      .map((r) => ({ pid: r.pid, ppid: r.ppid, command: String(r.command).slice(0, MAX_COMMAND) }));
  } catch (e) {
    errors.push(`children: ${e.message}`);
  }
  let logIdle = null;
  if (log) {
    try {
      logIdle = idleSince(log, now);
    } catch (e) {
      errors.push(`log: ${e.message}`);
    }
  }
  let transcriptIdle = null;
  try {
    const file = transcriptFile(session, env);
    if (file) transcriptIdle = idleSince(file, now);
  } catch (e) {
    errors.push(`transcript: ${e.message}`);
  }
  return { children, log_idle_s: logIdle, transcript_idle_s: transcriptIdle, ...(errors.length ? { errors } : {}) };
}

const human = (s) => (s === null || s === undefined ? "unknown" : s >= 120 ? `${Math.round(s / 60)}m` : `${s}s`);

/** One `hud loop status` line for an acts.jsonl row that carries timeout_diag. */
export function diagLine(act) {
  const d = act.timeout_diag ?? {};
  const running = d.children === null || d.children === undefined ? "children unknown" : d.children.length ? d.children.map((c) => `${c.pid} ${c.command}`).join("; ") : "no child processes";
  return `- ${act.settled} ${act.id}  killed at timeout; log idle ${human(d.log_idle_s)}, transcript idle ${human(d.transcript_idle_s)}; running: ${running}`;
}
