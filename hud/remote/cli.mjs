// hud remote push | pull | run | status
//
//   push [--dry-run]       copy this machine's tree to <url>/hosts/<host>/
//   pull [--dry-run]       refresh every [read.<name>] remote store's cache
//   run [--once] [--interval <seconds>]
//                          push then pull, repeatedly (default every 60s); the
//                          loop a service runs so nothing has to be typed
//   status [--json]        the last result of each, from any of the above
//   restore <host> [--to <dir>] [--force]
//                          bring <host>'s pushed tree back into HUD_ROOT (or
//                          --to): the first-boot step on a new home disk
//
// Every push and pull, whichever verb ran it, records its outcome in
// <cache>/status.json, so `status` answers "is this machine syncing?" without
// a network call. Exit status: 1 if anything failed, else 0. No [remote] is
// not a failure: it prints how to set one up.

import fs from "node:fs";
import path from "node:path";

import { configWarnLine, defaultRoot, loadConfigDetail } from "../server.mjs";
import { openBackend } from "./backend.mjs";
import { remoteCacheBase, remoteCacheDir, remoteConfig } from "./config.mjs";
import { pull, push, restore } from "./sync.mjs";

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
  const row = (label, r) =>
    r ? `  ${label.padEnd(12)} ${r.ok ? "ok    " : "FAILED"} ${r.at}${r.ok ? "" : `  ${r.error}`}\n` : `  ${label.padEnd(12)} never\n`;
  process.stdout.write(`remote status (${statusPath()})\n`);
  process.stdout.write(row("push", st.push));
  for (const [name, r] of Object.entries(st.pull || {})) process.stdout.write(row(`pull ${name}`, r));
}

const USAGE =
  "usage: hud remote push|pull [--dry-run] | run [--once] [--interval <s>] | status [--json]\n" +
  "       hud remote restore <host> [--to <dir>] [--force]\n";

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
        "or clone your tree's git remote first and restore into it with --force.\n",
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
  if (!["push", "pull", "run", "restore"].includes(verb)) {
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
  if (verb === "push") return (await doPush(env, dryRun)) ? 0 : 1;
  if (verb === "pull") return (await doPull(env, dryRun)) ? 0 : 1;

  const i = rest.indexOf("--interval");
  const interval = i >= 0 ? Number(rest[i + 1]) : DEFAULT_INTERVAL_S;
  if (!Number.isFinite(interval) || interval < 5) {
    process.stderr.write("hud remote run: --interval must be at least 5 seconds\n");
    return 2;
  }
  for (;;) {
    // Re-read the config each cycle, as the server does per request, so an
    // edited hud.local.toml takes effect without restarting the loop.
    const cycle = setup();
    const okPush = await doPush(cycle, false);
    const okPull = await doPull(cycle, false);
    if (flag("--once")) return okPush && okPull ? 0 : 1;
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
