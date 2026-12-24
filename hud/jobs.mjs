#!/usr/bin/env node
// hud job — one noun for anything the HUD runs on its own, one command to run
// it, and one place that says which of them run on this machine.
//
//   hud job list                         every job, its kind, whether it runs here
//   hud job run <name> [--once]          what a unit executes: runs the job by
//                                        its kind and keeps a heartbeat
//
// What a job is, which jobs run here and the heartbeat each one keeps are in
// jobs-config.mjs, which the status summary reads too. This file runs a job
// and is the command line.

import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { inHours, loadDef } from "./loop/config.mjs";
import { machineId, readState } from "./loop/state.mjs";
import { run as runLoop } from "./loop/tick.mjs";
import { DEFAULT_PORT, loadConfig, loadLocalLayers } from "./tree.mjs";
import { writeBoard } from "./boards-format.mjs";
import { defaultManager } from "./service/manager.mjs";
import { STOP_GRACE, beat, jobsEnvOf, loadJobs, readHeartbeat } from "./jobs-config.mjs";
import { statusText, summarize } from "./jobs-status.mjs";
import { codeWatcher } from "./code-change.mjs";
import { withGhToken } from "./gh-token.mjs";
import { readStores } from "./tree.mjs";

// The definitions and the heartbeat stay exported from here, for the tests
// that take them from jobs.mjs.
export { HEARTBEAT_SCHEMA, KINDS, SAFE_ERROR, STOP_GRACE, beat, heartbeatFile, jobsEnvOf, loadJobs, readHeartbeat } from "./jobs-config.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60_000;

/** A duration for a message: whole seconds under a minute, else minutes. */
const fmtDuration = (ms) => (ms < MIN ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / MIN)}m`);

// ---------------------------------------------------------------------- run

const firstLine = (s) => String(s ?? "").trim().split("\n").filter(Boolean)[0] ?? null;
const expandArg = (a) => (a.startsWith("~/") ? path.join(os.homedir(), a.slice(2)) : a);

/**
 * A child that a sync or serve job keeps going. The unit stops this process
 * alone (KillMode=process, so a loop's acts outlive it), so the signal is
 * passed on here: a server left running after its job stopped would hold the
 * port against the next start.
 */
function defaultSpawnChild(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { env, stdio: "inherit" });
    const pass = (sig) => () => child.kill(sig);
    const onTerm = pass("SIGTERM");
    const onInt = pass("SIGINT");
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);
    child.on("error", () => resolve(127));
    child.on("exit", (code, signal) => {
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInt);
      resolve(code ?? (signal ? 128 : 1));
    });
  });
}

const MAX_OUT = 16 * 1024 * 1024;

/**
 * Runs a command job's command in its own process group, so stopping the job
 * stops the command and everything it started: the unit stops the runner
 * alone (KillMode=process), and a command left behind would run beside the
 * next start's. `stop` registers the kill with the runner.
 *
 * @returns {Promise<{exit: number|null, signal: string|null, stdout: string, error: string|null}>}
 */
function runCommand(root, job, { stderr, onChild, env = process.env }) {
  const [cmd, ...args] = job.cmd.map(expandArg);
  const name = path.basename(cmd);
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let failed = null;
    const child = spawn(cmd, args, { cwd: root, env: { ...env, HUD_ROOT: root }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let closed = false;
    let escalation = null;
    const signalGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* already gone */
      }
    };
    // SIGTERM first; a command that ignores it gets SIGKILL after the job's
    // grace, so a stop or a timeout always ends it: under KillMode=process
    // nothing else would.
    const killGroup = (sig) => {
      signalGroup(sig);
      if (sig === "SIGKILL" || escalation) return;
      escalation = setTimeout(() => closed || signalGroup("SIGKILL"), job.stop_grace ?? STOP_GRACE);
    };
    onChild(killGroup);
    child.stdout.on("data", (d) => {
      if (out.length < MAX_OUT) out += d;
    });
    child.stderr.on("data", (d) => stderr(String(d)));
    // A run may take up to one interval; the next would otherwise overlap it.
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
    }, job.every);
    child.on("error", (e) => (failed = e));
    child.on("close", (code, signal) => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      onChild(null);
      if (failed) {
        const missing = failed.code === "ENOENT";
        return resolve({ exit: missing ? 127 : 126, signal: null, stdout: "", error: `${name}: ${missing ? "not found" : "could not start"}` });
      }
      if (timedOut) return resolve({ exit: null, signal: signal ?? "SIGTERM", stdout: out, error: `${name}: timed out after ${fmtDuration(job.every)}` });
      if (signal) return resolve({ exit: null, signal, stdout: out, error: `${name}: killed by ${signal}` });
      resolve({ exit: code, signal: null, stdout: out, error: code ? `${name}: exit ${code}` : null });
    });
  });
}

/**
 * One pass of a command job. With `board`, stdout must be a hud.board/1
 * document; writeBoard validates it before it replaces anything, so a
 * producer that prints garbage leaves the last good board standing and the
 * heartbeat says why.
 */
export async function commandPass(root, job, { stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s), onChild = () => {}, env = process.env } = {}) {
  const r = await runCommand(root, job, { stderr, onChild, env });
  const last = { at: new Date().toISOString(), exit: r.exit, ...(r.signal ? { signal: r.signal } : {}), ok: r.exit === 0, ...(r.error ? { error: r.error } : {}) };
  if (job.board && r.exit === 0) {
    let doc;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      return { ...last, ok: false, error: "board not written: stdout is not json" };
    }
    try {
      writeBoard(root, job.board.project, job.board.name, doc);
      last.board = `${job.board.project}/${job.board.name}`;
    } catch (e) {
      stderr(`${e.message}\n`);
      Object.assign(last, { ok: false, error: "board not written: not a valid hud.board/1 document" });
    }
  } else if (r.stdout) {
    stdout(r.stdout);
  }
  return last;
}


/**
 * Runs a job by its kind until it ends (`once`: one pass), keeping its
 * heartbeat in .generated/jobs/<name>.json: pid and machine, when it started,
 * and its last run. The heartbeat is what `status` and the page read, so they
 * work the same with or without a service manager.
 *
 * @returns {Promise<number>} the exit code the runner should end with
 */
export async function runJob(
  root,
  job,
  { once = false, stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s), spawnChild = defaultSpawnChild, env = process.env, now = () => new Date(), signals = process, codeChanged = codeWatcher({ env }) } = {},
) {
  // [jobs.env], and the gh-token shim when it names a token command. The loop
  // runs in this process, so it goes into process.env too when that is `env`.
  const { env: extra, errors: envErrors } = jobsEnvOf(loadLocalLayers(root)?.data?.jobs?.env);
  if (envErrors.length) {
    stderr(`${envErrors.join("\n")}\nnot running ${job.name} until [jobs.env] in hud.local.toml is fixed\n`);
    return 2;
  }
  const jobEnv = withGhToken({ ...env, ...extra });
  if (env === process.env) Object.assign(process.env, jobEnv);
  env = jobEnv;
  const started = new Date().toISOString();
  beat(root, job.name, { kind: job.kind, pid: process.pid, machine: machineId(), started, state: "running" });
  const finish = (last) => beat(root, job.name, { last_run: last, waiting: null, runs: (readHeartbeat(root, job.name)?.runs ?? 0) + 1 });
  try {
    if (job.kind === "loop") {
      await runLoop(root, job.name, {
        once,
        codeChanged,
        // The pass's own error is in the job's log; the heartbeat is served.
        onPass: (err) => finish({ at: new Date().toISOString(), exit: err ? 1 : 0, ok: !err, ...(err ? { error: `pass failed; see hud job logs ${job.name}` } : {}) }),
      });
      return 0;
    }
    if (job.kind === "sync" || job.kind === "mail" || job.kind === "serve") {
      const childEnv = { ...env, HUD_ROOT: root };
      if (job.kind === "serve") childEnv.HUD_PORT = String(env.HUD_PORT || loadConfig(root).serve?.port || DEFAULT_PORT);
      const argv =
        job.kind === "sync"
          ? [process.execPath, path.join(MACHINERY, "remote", "cli.mjs"), "run"]
          : job.kind === "mail"
            ? [process.execPath, path.join(MACHINERY, "mail.mjs"), "poll"]
            : [process.execPath, path.join(MACHINERY, "server.mjs")];
      const code = await spawnChild(argv, childEnv);
      finish({ at: new Date().toISOString(), exit: code, ok: code === 0 });
      return code;
    }
    // Stopping: the command's process group is stopped with the runner, the
    // pass in flight is recorded by its signal, and the runner ends at once,
    // even between passes. 143 is a shell's exit for SIGTERM.
    let killCurrent = null;
    let wake = null;
    let stopped = null;
    const onStop = (sig) => () => {
      stopped = sig;
      killCurrent?.(sig);
      wake?.();
    };
    const handlers = { SIGTERM: onStop("SIGTERM"), SIGINT: onStop("SIGINT") };
    for (const [sig, h] of Object.entries(handlers)) signals.on(sig, h);
    try {
      for (;;) {
        if (inHours({ hours: job.hours }, now())) finish(await commandPass(root, job, { stdout, stderr, onChild: (k) => (killCurrent = k), env }));
        else beat(root, job.name, { waiting: `outside hours at ${now().toISOString()}` });
        if (stopped) return stopped === "SIGINT" ? 130 : 143;
        if (once) return 0;
        // Each pass is a fresh process, but this runner is not: exit for a restart.
        const why = codeChanged();
        if (why) {
          stdout(why);
          return 0;
        }
        await new Promise((r) => {
          const timer = setTimeout(r, job.every);
          wake = () => {
            clearTimeout(timer);
            r();
          };
        });
        wake = null;
        if (stopped) return stopped === "SIGINT" ? 130 : 143;
      }
    } finally {
      for (const [sig, h] of Object.entries(handlers)) signals.off(sig, h);
    }
  } finally {
    beat(root, job.name, { state: "stopped", stopped: new Date().toISOString() });
  }
}

// ---------------------------------------------------------------------- cli

const USAGE = `usage: hud job list
       hud job run <name> [--once]
       hud job start|stop|restart <name>|--all
       hud job status [<name>] [--json]
       hud job logs <name> [-f] [-n N]`;

/**
 * Why this machine must not start a job, or null. Two rules, both about one
 * piece of work never running twice:
 *
 *   - migration: a unit from before jobs (hud-loop@<name>, hud-remote,
 *     hud-sync, the server's launchd agent) still running the same work;
 *   - one host per loop: a read-only store (another machine's tree) shows the
 *     loop ticking within its `every`. Loop state lives in the synced tree, so
 *     two hosts running one loop would write one state file.
 */
export async function startRefusal(root, job, manager, { now = Date.now(), env = process.env } = {}) {
  const old = await manager.legacy(job);
  if (old.length) {
    return old.map((o) => `${o.unit} is ${o.state} and runs the same work as job ${job.name}: stop it first (${o.fix}), then hud job start ${job.name}`).join("\n");
  }
  if (job.kind === "loop") {
    const { def } = loadDef(root, job.name);
    const every = def?.every ?? 20 * MIN;
    for (const st of readStores(root).stores) {
      const at = Date.parse(readState(st.path, job.name).last_tick?.at ?? "");
      if (!Number.isNaN(at) && now - at <= every) {
        return `store ${st.name} shows ${job.name} ticking (last tick ${Math.round((now - at) / MIN)}m ago, within its every of ${every / MIN}m): one host per loop, so stop it there, or wait until it has stopped`;
      }
    }
  }
  if (job.kind === "serve") {
    const why = await servePortRefusal(root, env);
    if (why) return why;
  }
  return manager.needs();
}

/** Whether something listens on 127.0.0.1:port, by trying to listen there. */
function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", (e) => resolve(e.code === "EADDRINUSE"));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(false)));
  });
}

/**
 * The pid listening on a port, or null. `ss` first where there is one: a
 * busybox `lsof` ignores its flags and lists every open file, so only a bare
 * pid line from `lsof` is taken.
 */
export function portHolder(port) {
  const ss = spawnSync("ss", ["-Hltnp", `sport = :${port}`], { encoding: "utf8" });
  if (ss.status === 0) {
    const m = /pid=(\d+)/.exec(ss.stdout);
    return m ? Number(m[1]) : null;
  }
  const lsof = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
  const line = String(lsof.stdout ?? "").split("\n").find((l) => /^\d+$/.test(l));
  return line ? Number(line) : null;
}

const psField = (pid, field) => String(spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim();

/**
 * Why the serve job must not start: its port is held by something it did not
 * start. Checked here, not in `hud start`, so every way of starting serve
 * (hud start, hud job start, hud job restart) gets it. Without it, a server
 * started the old way still answering would make the HUD look served while
 * the job's own server failed to bind and retried every minute. The job's
 * own server, whose parent is the runner its heartbeat names, is not a
 * refusal: restarting it is what restart is for.
 */
async function servePortRefusal(root, env) {
  const port = Number(env.HUD_PORT || loadConfig(root).serve?.port || DEFAULT_PORT);
  if (!(await portInUse(port))) return null;
  const pid = portHolder(port);
  const runner = readHeartbeat(root, "serve")?.pid;
  if (pid && runner && Number(psField(pid, "ppid")) === runner) return null;
  if (!pid) return `port ${port} is held by a process this machine would not name: stop it, or pick another port ([serve] port or HUD_PORT)`;
  const command = psField(pid, "command");
  const old = command.includes(path.join(MACHINERY, "server.mjs"));
  return `port ${port} is held by pid ${pid} (${command || "unknown command"}), which the serve job did not start: ${old ? "it is a HUD server started the old way, which hud stop stops" : "stop it, or pick another port ([serve] port or HUD_PORT)"}`;
}

const realRoot = (root) => {
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
};

/** Start or restart one job, after the refusals; throws with the reason. */
async function startJob(root, job, verb, manager, { env, now, out }) {
  if (!loadJobs(root).run.includes(job.name)) throw new Error(`${job.name} is not in [jobs] run in hud.local.toml: add it there first, so this machine says it runs it`);
  // restart is checked like start: systemctl restart starts a stopped
  // unit, so it is the natural retry after a refused start.
  const why = await startRefusal(root, job, manager, { now, env });
  if (why) throw new Error(`not ${verb === "start" ? "starting" : "restarting"} ${job.name}: ${why}`);
  const step = async (what, p) => {
    const r = await p;
    if (r.status !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop()}`);
  };
  await step("install", manager.install(job.name, { root: realRoot(root), PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin" }));
  await step(verb, verb === "start" ? manager.start(job.name) : manager.restart(job.name));
  out(`${verb === "start" ? "started" : "restarted"} ${manager.unit(job.name)}\n`);
  return 0;
}

/** Stop and disable one job; throws if the service manager refuses. */
async function stopJob(job, manager, out) {
  const r = await manager.stop(job.name);
  if (r.status !== 0) throw new Error(`stop ${job.name} failed: ${(r.stderr || "").trim()}`);
  out(`stopped ${manager.unit(job.name)}; an act already running finishes on its own\n`);
  return 0;
}

/**
 * @param {string[]} argv
 * @param {string} root
 * @param {{stdout?: Function, stderr?: Function, spawnChild?: Function}} [opts]
 */
export async function main(argv, root = process.env.HUD_ROOT || path.join(os.homedir(), "hud"), opts = {}) {
  const out = opts.stdout ?? ((s) => process.stdout.write(s));
  const err = opts.stderr ?? ((s) => process.stderr.write(s));
  const [verb, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("-")));
  const [name] = rest.filter((a, i) => !a.startsWith("-") && rest[i - 1] !== "-n");
  const reg = loadJobs(root);
  const pick = () => {
    if (!name) throw new Error(USAGE);
    const job = reg.jobs.get(name);
    if (!job) throw new Error(`no job ${name}: not a loops/${name}.json, a [jobs.${name}] in hud.local.toml, remote, mail or serve`);
    if (job.error) throw new Error(job.error);
    return job;
  };
  try {
    switch (verb) {
      case "list": {
        for (const w of reg.warnings) err(`hud: ${w}\n`);
        let mgr = null;
        const listManager = () => (mgr ??= defaultManager({ serverLabel: loadConfig(root).serve?.label }));
        for (const job of [...reg.jobs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
          if (job.error) {
            out(`${job.name.padEnd(20)} ${"INVALID".padEnd(8)} ${job.error}\n`);
            continue;
          }
          // Work an older unit runs (from before jobs) is running here too,
          // just not as this job: say so, rather than "-".
          let old = [];
          try {
            old = await (opts.manager ?? listManager()).legacy(job);
          } catch {}
          const where = reg.run.includes(job.name) ? "runs here" : old.length ? `runs here the old way: ${old.map((o) => o.unit).join(", ")} (to move it to jobs: ${old[0].fix}, then list ${job.name} in [jobs] run)` : "-";
          out(`${job.name.padEnd(20)} ${job.kind.padEnd(8)} ${where}\n`);
        }
        for (const e of reg.errors.filter((e) => !reg.jobs.has(e.split(":")[0].replace(/^jobs\./, "")))) err(`hud: ${e}\n`);
        return 0;
      }
      case "run": {
        const job = pick();
        if (!reg.run.includes(job.name)) throw new Error(`${job.name} is not in [jobs] run in hud.local.toml, so this machine does not run it`);
        return await runJob(root, job, { once: flags.has("--once"), stdout: out, stderr: err, spawnChild: opts.spawnChild });
      }
      // Whether `hud start` / `hud stop` should go through the serve job: only
      // when this machine lists serve and jobs run under systemd. On macOS the
      // server keeps its own launchd agent (install.sh), which works today.
      case "serves":
        return reg.run.includes("serve") && (opts.platform ?? process.platform) !== "darwin" ? 0 : 1;
      case "start":
      case "restart":
      case "stop": {
        const manager = opts.manager ?? defaultManager({ serverLabel: loadConfig(root).serve?.label });
        const env = opts.env ?? process.env;
        const one = (job) => (verb === "stop" ? stopJob(job, manager, out) : startJob(root, job, verb, manager, { env, now: opts.now, out }));
        if (!flags.has("--all")) return await one(verb === "stop" ? (reg.jobs.get(name) ?? pick()) : pick());
        if (name) throw new Error(`${verb} takes a name or --all, not both`);
        // --all is every job this machine lists; stop also takes any other job
        // still running, so "off" leaves nothing of the HUD's going.
        const names = [...reg.run];
        if (verb === "stop") {
          for (const n of reg.jobs.keys()) {
            if (names.includes(n)) continue;
            let state = "unknown";
            try {
              state = await manager.state(n);
            } catch {}
            if (["active", "activating", "reloading"].includes(state)) names.push(n);
          }
        }
        if (!names.length) {
          // An empty list is only "nothing to do" when nothing else runs the
          // work either. A unit from before jobs (hud-loop@<name>, hud-remote)
          // still running is the HUD running unmanaged, on whatever code it
          // started with: say so and fail, rather than report success.
          const old = [];
          for (const job of reg.jobs.values()) {
            try {
              old.push(...(await manager.legacy(job)).map((o) => ({ ...o, job: job.name })));
            } catch {}
          }
          if (old.length) {
            err(`[jobs] run in hud.local.toml lists no jobs, but older units still run HUD work:\n${old.map((o) => `  ${o.unit} is ${o.state} (the work of job ${o.job}): ${o.fix}`).join("\n")}\nList the jobs in [jobs] run and stop those units, so one thing runs each piece of work.\n`);
            return 1;
          }
          out("nothing to do: [jobs] run in hud.local.toml lists no jobs, and no older unit runs HUD work\n");
          return 0;
        }
        // Each job on its own: one refusal does not stop the rest, and the exit
        // says whether any failed.
        let failed = 0;
        for (const n of names) {
          try {
            const job = reg.jobs.get(n);
            if (!job) throw new Error(`no job ${n}: [jobs] run lists it, but it is not a loops/${n}.json, a [jobs.${n}] in hud.local.toml, remote, mail or serve`);
            if (job.error && verb !== "stop") throw new Error(job.error);
            await one(job);
          } catch (e) {
            failed++;
            err(`${e.message}\n`);
          }
        }
        return failed ? 1 : 0;
      }
      case "status": {
        const manager = opts.manager ?? defaultManager({ serverLabel: loadConfig(root).serve?.label });
        const names = name ? [pick().name] : [...reg.jobs.keys()];
        const states = {};
        for (const n of names) {
          try {
            states[n] = await manager.state(n);
          } catch {
            states[n] = "unknown";
          }
        }
        const doc = summarize(root, { now: opts.now, states, unitOf: manager.unit });
        if (name) doc.jobs = doc.jobs.filter((j) => j.name === name);
        out(flags.has("--json") ? JSON.stringify(doc, null, 2) + "\n" : statusText(doc) + "\n");
        return 0;
      }
      case "logs": {
        const job = pick();
        const manager = opts.manager ?? defaultManager({ serverLabel: loadConfig(root).serve?.label });
        const n = rest.indexOf("-n");
        const lines = n >= 0 ? Number(rest[n + 1]) || 40 : 40;
        const r = await manager.logs(job.name, { lines, follow: flags.has("-f") || flags.has("--follow"), root: realRoot(root) });
        return r.status;
      }
      default:
        err(USAGE + "\n");
        return 2;
    }
  } catch (e) {
    err(`${e.message}\n`);
    return 1;
  }
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}
