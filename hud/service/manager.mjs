// The service manager behind `hud job start|stop|restart|status|logs`: systemd
// user units on Linux, launchd agents on macOS. Every call it makes goes
// through one injected `exec`, so the jobs CLI is tested against the files it
// writes and the argv it would run, and no test reaches a real manager.
//
// Each manager answers the same few questions: install a job's unit, start,
// stop and restart it, say its state, show its logs, and name the units from
// before jobs existed that would run the same work twice.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MACHINERY = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Runs argv; `inherit` hands the terminal over (logs -f), else output is captured. */
export function realExec(argv, { inherit = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ status: 127, stdout, stderr: e.message }));
    child.on("exit", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

/** Writes `text` to `file` unless it already says exactly that. Returns whether it wrote. */
function put(file, text) {
  try {
    if (fs.readFileSync(file, "utf8") === text) return false;
  } catch {
    /* absent: write it */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

/** A value quoted for a systemd Environment= line: `%` is a specifier, `"` and `\` are escaped. */
const sdQuote = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/**
 * systemd user units: one template, hud-job@.service, and per instance a
 * drop-in naming this machine's HUD_ROOT and PATH.
 */
export function systemdManager({ exec = realExec, home = os.homedir(), configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config") } = {}) {
  const unitDir = path.join(configHome, "systemd", "user");
  const unit = (name) => `hud-job@${name}.service`;
  const ctl = (...args) => exec(["systemctl", "--user", ...args]);
  // An old unit runs the same work when it is up or on its way up (a
  // Restart=always unit waiting out RestartSec reads `activating`), and it
  // will again when it is enabled: WantedBy=default.target starts it at the
  // next login. Either way the job would run beside it.
  const RUNNING = ["active", "activating", "reloading", "deactivating"];
  const blocking = async (u) => {
    const state = (await ctl("is-active", u)).stdout.trim();
    if (RUNNING.includes(state)) return state;
    if ((await ctl("is-enabled", u)).stdout.trim() === "enabled") return "enabled, so it starts again at the next login";
    return null;
  };
  return {
    kind: "systemd",
    unit,
    /** The command the template's ExecStart names; start refuses without it. */
    needs: () => {
      const hud = path.join(home, ".local", "bin", "hud");
      return fs.existsSync(hud) ? null : `the unit runs ${hud}, which does not exist: run \`hud link\` first`;
    },
    async install(name, { root, PATH }) {
      put(path.join(unitDir, "hud-job@.service"), fs.readFileSync(path.join(MACHINERY, "service", "systemd", "hud-job@.service"), "utf8"));
      put(
        path.join(unitDir, `${unit(name)}.d`, "hud.conf"),
        `# Written by \`hud job start ${name}\`: where this machine's tree and tools are.\n[Service]\nEnvironment=${sdQuote(`HUD_ROOT=${root}`)}\nEnvironment=${sdQuote(`PATH=${PATH}`)}\n`,
      );
      return ctl("daemon-reload");
    },
    start: (name) => ctl("enable", "--now", unit(name)),
    stop: (name) => ctl("disable", "--now", unit(name)),
    restart: (name) => ctl("restart", unit(name)),
    async state(name) {
      const r = await ctl("is-active", unit(name));
      return r.stdout.trim() || "unknown";
    },
    logs: (name, { lines = 40, follow = false } = {}) =>
      exec(["journalctl", "--user", "-u", unit(name), "-n", String(lines), ...(follow ? ["-f"] : []), "--no-pager"], { inherit: true }),
    /** The units from before jobs that run the same work: running, starting or enabled ones block a start. */
    async legacy(job) {
      const names = job.kind === "loop" ? [`hud-loop@${job.name}.service`] : job.kind === "sync" ? ["hud-remote.service", "hud-sync.timer"] : [];
      const found = [];
      for (const u of names) {
        const state = await blocking(u);
        if (state) found.push({ unit: u, state, fix: `systemctl --user disable --now ${u}` });
      }
      return found;
    },
  };
}

/** launchd agents: one plist per job, rendered from service/launchd/job.plist.template. */
export function launchdManager({ exec = realExec, home = os.homedir(), uid = process.getuid?.() ?? 0, serverLabel = "local.hud" } = {}) {
  const domain = `gui/${uid}`;
  const label = (name) => `local.hud.job.${name}`;
  const plist = (name) => path.join(home, "Library", "LaunchAgents", `${label(name)}.plist`);
  const loaded = async (l) => (await exec(["launchctl", "print", `${domain}/${l}`])).status === 0;
  const logFile = (root, name) => path.join(root, ".generated", "jobs", `${name}.log`);
  let lastRoot = null;
  return {
    kind: "launchd",
    unit: label,
    needs: () => null,
    async install(name, { root, PATH }) {
      lastRoot = root;
      const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const values = { LABEL: label(name), HUD: path.join(MACHINERY, "hud"), NAME: name, HUD_ROOT: root, PATH, LOG: logFile(root, name) };
      const text = fs.readFileSync(path.join(MACHINERY, "service", "launchd", "job.plist.template"), "utf8").replace(/@@([A-Z_]+)@@/g, (m, k) => (k in values ? esc(values[k]) : m));
      fs.mkdirSync(path.dirname(values.LOG), { recursive: true });
      put(plist(name), text);
      return { status: 0 };
    },
    async start(name) {
      if (await loaded(label(name))) return exec(["launchctl", "kickstart", `${domain}/${label(name)}`]);
      return exec(["launchctl", "bootstrap", domain, plist(name)]);
    },
    async stop(name) {
      const r = await exec(["launchctl", "bootout", `${domain}/${label(name)}`]);
      fs.rmSync(plist(name), { force: true });
      return { ...r, status: 0 };
    },
    restart: (name) => exec(["launchctl", "kickstart", "-k", `${domain}/${label(name)}`]),
    async state(name) {
      const r = await exec(["launchctl", "print", `${domain}/${label(name)}`]);
      if (r.status !== 0) return fs.existsSync(plist(name)) ? "inactive" : "absent";
      return /^\s*state = running/m.test(r.stdout) ? "active" : "inactive";
    },
    logs: (name, { lines = 40, follow = false, root = lastRoot } = {}) =>
      exec(["tail", "-n", String(lines), ...(follow ? ["-f"] : []), logFile(root, name)], { inherit: true }),
    /**
     * Agents from before jobs that run the same work: the server's own agent
     * (hud install), and, for the bucket sync, hand-made `<label>.remote` and
     * `<label>.sync` agents, the launchd twins of systemd's hud-remote.service
     * and hud-sync.timer. A loaded one blocks a start, so the work never runs
     * twice.
     */
    async legacy(job) {
      if (job.kind === "serve" && (await loaded(serverLabel))) return [{ unit: serverLabel, state: "loaded", fix: "hud uninstall (the server's own agent from hud install)" }];
      if (job.kind !== "sync") return [];
      const found = [];
      for (const l of [`${serverLabel}.remote`, `${serverLabel}.sync`]) {
        if (await loaded(l)) found.push({ unit: l, state: "loaded", fix: `launchctl bootout ${domain}/${l}, then remove ~/Library/LaunchAgents/${l}.plist` });
      }
      return found;
    },
  };
}

/** The manager for this platform. */
export function defaultManager({ serverLabel } = {}) {
  return process.platform === "darwin" ? launchdManager({ serverLabel: process.env.HUD_LABEL || serverLabel || "local.hud" }) : systemdManager();
}
