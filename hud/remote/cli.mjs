// hud remote push | pull | run | status
//
//   push [--dry-run]       copy this machine's tree to <url>/hosts/<host>/
//   pull [--dry-run]       refresh every [read.<name>] remote store's cache
//   run [--once] [--interval <seconds>]
//                          push then pull, repeatedly (default every 60s); the
//                          loop a service runs so nothing has to be typed
//   archive [--dry-run]    put today's git bundle of the tree on the remote
//                          (archive/<host>/<day>.bundle), keeping archive_days
//   archive --list         this machine's archives on the remote
//   archive --get [<day>] --to <file>
//                          download one (the newest without <day>); then
//                          `git clone <file> <dir>` rebuilds the history
//   status [--json]        the last result of each, from any of the above
//   restore <host> [--to <dir>] [--force]
//                          bring <host>'s pushed tree back into HUD_ROOT (or
//                          --to): the first-boot step on a new home disk
//
// `run` also archives, at most once a day: the day of the last archive is in
// status.json, so the loop asks the remote only when the day has changed.
//
// Every push and pull, whichever verb ran it, records its outcome in
// <cache>/status.json, so `status` answers "is this machine syncing?" without
// a network call. Exit status: 1 if anything failed, else 0. No [remote] is
// not a failure: it prints how to set one up.

import fs from "node:fs";
import path from "node:path";

import { configWarnLine, defaultRoot, loadConfigDetail } from "../server.mjs";
import { archive, archiveDay, fetchArchive, listArchives } from "./archive.mjs";
import { openBackend } from "./backend.mjs";
import { remoteCacheBase, remoteCacheDir, remoteConfig } from "./config.mjs";
import { pull, push, restore } from "./sync.mjs";
import { codeWatcher } from "../code-change.mjs";

const DEFAULT_INTERVAL_S = 60;

function statusPath() {
  return path.join(remoteCacheBase(), "status.json");
}

function readStatus() {
  try {
    return JSON.parse(fs.readFileSync(statusPath(), "utf8"));
  } catch {
    return { push: null, pull: {} };
  }
}

function record(update) {
  const st = readStatus();
  update(st);
  fs.mkdirSync(path.dirname(statusPath()), { recursive: true });
  const tmp = `${statusPath()}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`);
  fs.renameSync(tmp, statusPath());
}

function setup() {
  const root = defaultRoot();
  const detail = loadConfigDetail(root);
  const rc = remoteConfig(detail.data);
  for (const w of rc.warns) process.stderr.write(`hud: ${configWarnLine(detail, w)}\n`);
  return { root, rc };
}

function noRemote() {
  process.stdout.write(
    "no [remote] url configured — nothing to sync.\n\n" +
      "Add it to hud.local.toml (machine-private, never committed):\n\n" +
      '    [remote]\n    url = "gs://<bucket>/hud"\n',
  );
}

async function doPush({ root, rc }, dryRun) {
  if (!rc.host) return true; // remoteConfig already said why
  const at = new Date().toISOString();
  try {
    const lockPath = path.join(remoteCacheBase(), `push-${rc.host}.lock`);
    const r = await push({ root, backend: openBackend(rc.url, { auth: rc.auth }), host: rc.host, dryRun, lockPath });
    if (dryRun) {
      process.stdout.write(`would push ${rc.host}: ${r.put} to send, ${r.unchanged} unchanged, ${r.deleted} to delete\n`);
    } else {
      process.stdout.write(`pushed ${rc.host}: ${r.put} sent, ${r.unchanged} unchanged, ${r.deleted} deleted\n`);
      record((st) => {
        st.push = { ok: true, at, host: rc.host, ...r };
      });
    }
    return true;
  } catch (err) {
    process.stdout.write(`failed push ${rc.host}: ${err.message}\n`);
    if (!dryRun) {
      record((st) => {
        st.push = { ok: false, at, host: rc.host, error: err.message };
      });
    }
    return false;
  }
}

async function doArchive({ root, rc }, dryRun, { daily = false } = {}) {
  if (!rc.host || rc.archiveDays === 0) return true;
  const last = readStatus().archive;
  // A skip is not the day's archive: a tree that gets its first commit later
  // today is archived on the next cycle, not tomorrow's.
  if (daily && last?.ok && !last.skipped && last.day === archiveDay()) return true;
  const at = new Date().toISOString();
  try {
    const r = await archive({ root, backend: openBackend(rc.url, { auth: rc.auth }), host: rc.host, keep: rc.archiveDays, dryRun });
    const pruned = r.pruned.length ? `, ${r.pruned.length} pruned` : "";
    const verb = dryRun ? "would archive" : "archived";
    if (r.skipped) process.stdout.write(`archive ${rc.host}: skipped, ${root} is ${r.skipped}\n`);
    else process.stdout.write(r.made ? `${verb} ${rc.host}: ${r.name}${r.size === null ? "" : ` (${r.size} bytes)`}${pruned}\n` : `archive ${rc.host}: ${r.name} already there${pruned}\n`);
    if (!dryRun) record((st) => {
      st.archive = r.skipped
        ? { ok: true, at, host: rc.host, day: r.day, skipped: r.skipped }
        : { ok: true, at, host: rc.host, day: r.day, name: r.name, made: r.made, pruned: r.pruned.length };
    });
    return true;
  } catch (err) {
    process.stdout.write(`failed archive ${rc.host}: ${err.message}\n`);
    if (!dryRun) record((st) => {
      const prev = st.archive || {};
      st.archive = { ok: false, at, host: rc.host, error: err.message, last_ok: prev.ok ? prev.day : prev.last_ok ?? null };
    });
    return false;
  }
}

async function doArchiveRead({ rc }, rest) {
  const backend = openBackend(rc.url, { auth: rc.auth });
  if (rest.includes("--list")) {
    const all = await listArchives({ backend, host: rc.host });
    if (!all.length) process.stdout.write(`no archives for ${rc.host}\n`);
    for (const a of all) process.stdout.write(`${a.day}  ${a.size} bytes  ${a.name}\n`);
    return 0;
  }
  const i = rest.indexOf("--to");
  const file = i >= 0 ? rest[i + 1] : null;
  if (!file) {
    process.stderr.write("hud remote archive --get [<day>] --to <file>\n");
    return 2;
  }
  const g = rest.indexOf("--get");
  const day = rest[g + 1] && !rest[g + 1].startsWith("-") ? rest[g + 1] : undefined;
  const r = await fetchArchive({ backend, host: rc.host, day, file: path.resolve(file) });
  process.stdout.write(`fetched ${r.name} (${r.size} bytes) to ${r.file}\n\n    git clone ${r.file} <dir>\n`);
  return 0;
}

async function doPull({ rc }, dryRun) {
  let ok = true;
  const backend = rc.stores.length ? openBackend(rc.url, { auth: rc.auth }) : null;
  for (const s of rc.stores) {
    const at = new Date().toISOString();
    try {
      const r = await pull({ backend, host: s.host, cacheDir: remoteCacheDir(s.name), dryRun });
      if (dryRun) {
        process.stdout.write(`would pull ${s.name}: ${r.fetched} to fetch, ${r.reused} reused\n`);
      } else {
        process.stdout.write(`pulled ${s.name}: ${r.fetched} fetched, ${r.reused} reused\n`);
        record((st) => {
          st.pull[s.name] = { ok: true, at, host: s.host, fetched: r.fetched, reused: r.reused };
        });
      }
    } catch (err) {
      ok = false;
      process.stdout.write(`failed ${s.name}: ${err.message}\n`);
      if (!dryRun) {
        // The last good copy stays readable; only the status says it is stale.
        record((st) => {
          const prev = st.pull[s.name] || {};
          st.pull[s.name] = { ok: false, at, host: s.host, error: err.message, last_ok: prev.ok ? prev.at : prev.last_ok ?? null };
        });
      }
    }
  }
  return ok;
}

function printStatus(json) {
  const st = readStatus();
  if (json) {
    process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    return;
  }
  const state = (r) => (!r.ok ? "FAILED " : r.skipped ? "skipped" : "ok     ");
  const why = (r) => (!r.ok ? `  ${r.error}` : r.skipped ? `  ${r.skipped}` : "");
  const row = (label, r) =>
    r ? `  ${label.padEnd(12)} ${state(r)} ${r.at}${why(r)}\n` : `  ${label.padEnd(12)} never\n`;
  process.stdout.write(`remote status (${statusPath()})\n`);
  process.stdout.write(row("push", st.push));
  for (const [name, r] of Object.entries(st.pull || {})) process.stdout.write(row(`pull ${name}`, r));
  const a = st.archive;
  process.stdout.write(row("archive", a).replace(/\n$/, a?.ok && a.name ? `  ${a.name}\n` : "\n"));
}

const USAGE =
  "usage: hud remote push|pull [--dry-run] | run [--once] [--interval <s>] | status [--json]\n" +
  "       hud remote restore <host> [--to <dir>] [--force]\n" +
  "       hud remote archive [--dry-run] | --list | --get [<day>] --to <file>\n";

async function doRestore({ root, rc }, rest) {
  const host = rest[0];
  const i = rest.indexOf("--to");
  const dest = i >= 0 ? path.resolve(rest[i + 1] || "") : root;
  const r = await restore({ backend: openBackend(rc.url, { auth: rc.auth }), host, dest, force: rest.includes("--force") });
  process.stdout.write(
    `restored ${host}: ${r.restored} file(s) into ${dest} (${r.unchanged} already current, ${r.fetched} fetched, ${r.reused} from an earlier attempt)\n`,
  );
  if (!fs.existsSync(path.join(dest, ".git"))) {
    process.stdout.write(
      `\n${dest} is not a git repository, and 'hud sync' commits into one. Either\n` +
        `    git -C ${dest} init\n` +
        "or rebuild its history from the newest daily archive first and restore into it with --force:\n" +
        `    hud remote archive --get --to /tmp/hud.bundle && git clone /tmp/hud.bundle ${dest}\n`,
    );
  }
  return 0;
}

async function main(argv) {
  const [verb, ...rest] = argv;
  const flag = (f) => rest.includes(f);
  if (verb === "restore" && (!rest[0] || rest[0].startsWith("-"))) {
    process.stderr.write(USAGE);
    return 2;
  }
  const env = setup();

  if (verb === "status") return printStatus(flag("--json")), 0;
  if (!["push", "pull", "run", "restore", "archive"].includes(verb)) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (!env.rc.url) {
    // `hud pull` calls this for every machine; only an explicit verb explains.
    if (!flag("--quiet")) noRemote();
    // A restore that cannot reach anything has not restored anything.
    return verb === "restore" ? 1 : 0;
  }
  if (verb === "restore") {
    try {
      return await doRestore(env, rest);
    } catch (err) {
      process.stdout.write(`failed restore ${rest[0]}: ${err.message}\n`);
      return 1;
    }
  }
  const dryRun = flag("--dry-run") || flag("-n");
  if (verb === "archive") {
    if (flag("--list") || flag("--get")) {
      try {
        return await doArchiveRead(env, rest);
      } catch (err) {
        process.stdout.write(`failed archive ${env.rc.host}: ${err.message}\n`);
        return 1;
      }
    }
    return (await doArchive(env, dryRun)) ? 0 : 1;
  }
  if (verb === "push") return (await doPush(env, dryRun)) ? 0 : 1;
  if (verb === "pull") return (await doPull(env, dryRun)) ? 0 : 1;

  const i = rest.indexOf("--interval");
  const interval = i >= 0 ? Number(rest[i + 1]) : DEFAULT_INTERVAL_S;
  if (!Number.isFinite(interval) || interval < 5) {
    process.stderr.write("hud remote run: --interval must be at least 5 seconds\n");
    return 2;
  }
  const codeChanged = codeWatcher();
  for (;;) {
    // Re-read the config each cycle, as the server does per request, so an
    // edited hud.local.toml takes effect without restarting the loop.
    const cycle = setup();
    const okPush = await doPush(cycle, false);
    const okPull = await doPull(cycle, false);
    const okArchive = await doArchive(cycle, false, { daily: true });
    if (flag("--once")) return okPush && okPull && okArchive ? 0 : 1;
    // The config is re-read each cycle; the code is not, so exit for a restart.
    const why = codeChanged();
    if (why) {
      process.stdout.write(why);
      return 0;
    }
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`hud remote: ${err.message}\n`);
    process.exit(1);
  },
);
