// Runs a job: what a unit executes through `hud job run <name>`. A loop job
// is the loop's own passes, a sync, mail or serve job is a child process kept
// going, and a command job is its command run on its interval. Each keeps a
// heartbeat in .generated/jobs/<name>.json, which `hud job status` and the
// page read.
//
// `hud job` is jobs.mjs, the command line. It loads this module when a job is
// run and for no other verb. What a job is and the heartbeat are in
// jobs-config.mjs.

import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { inHours } from "./loop/config.mjs";
import { machineId } from "./loop/state.mjs";
import { run as runLoop } from "./loop/tick.mjs";
import { DEFAULT_PORT, loadConfig, loadLocalLayers } from "./tree.mjs";
import { writeBoard } from "./boards-format.mjs";
import { STOP_GRACE, beat, jobsEnvOf, readHeartbeat } from "./jobs-config.mjs";
import { codeWatcher } from "./code-change.mjs";
import { withGhToken } from "./gh-token.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60_000;

/** A duration for a message: whole seconds under a minute, else minutes. */
const fmtDuration = (ms) => (ms < MIN ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / MIN)}m`);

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
