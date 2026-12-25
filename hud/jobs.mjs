#!/usr/bin/env node
// hud job — one noun for anything the HUD runs on its own, one command to run
// it, and one place that says which of them run on this machine.
//
//   hud job list                         every job, its kind, whether it runs here
//   hud job run <name> [--once]          what a unit executes: runs the job by
//                                        its kind and keeps a heartbeat
//
// What a job is, which jobs run here and the heartbeat each one keeps are in
// jobs-config.mjs, which the status summary reads too. Running one is in
// jobs-run.mjs. This file is the command line.

import { spawnSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDef } from "./loop/config.mjs";
import { readState } from "./loop/state.mjs";
import { DEFAULT_PORT, loadConfig } from "./tree.mjs";
import { defaultManager } from "./service/manager.mjs";
import { loadJobs, readHeartbeat } from "./jobs-config.mjs";
import { statusText, summarize } from "./jobs-status.mjs";
import { readStores } from "./tree.mjs";

// The definitions and the heartbeat stay exported from here, for the tests
// that take them from jobs.mjs.
export { HEARTBEAT_SCHEMA, KINDS, SAFE_ERROR, STOP_GRACE, beat, heartbeatFile, jobsEnvOf, loadJobs, readHeartbeat } from "./jobs-config.mjs";

const MACHINERY = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60_000;

// ---------------------------------------------------------------------- run

/**
 * Runs a job by its kind; jobs-run.mjs says how. The runner is loaded here,
 * when a job is run, and by no other verb: the rest list, start, stop and
 * report on jobs from files and the service manager, and need none of what a
 * run loads. Because of that load, the run begins after this call has
 * returned its promise; runJob in jobs-run.mjs begins before it returns.
 */
export async function runJob(...args) {
  const runner = await import("./jobs-run.mjs");
  return runner.runJob(...args);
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
