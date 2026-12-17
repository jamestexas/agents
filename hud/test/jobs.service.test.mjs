// hud job start|stop|restart|status|logs: the service manager is a small
// module with an injected exec, so these tests read the files it writes and
// the argv it would run, and nothing calls systemctl, journalctl or launchctl.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { localDay } from "../loop.mjs";
import { launchdManager, systemdManager } from "../service/manager.mjs";
import { cli, tree } from "./jobs.test.mjs";

const LOOP = {
  schema: "hud.loop/1",
  every: "20m",
  discover: ["true"],
  act: { cmd: ["true"] },
  done: { file: "out/{id}.json" },
};

/** An exec that records argv and answers from a table of `argv prefix → result`. */
function fakeExec(answers = {}) {
  const calls = [];
  const exec = async (argv, opts = {}) => {
    calls.push(argv.join(" "));
    for (const [prefix, r] of Object.entries(answers)) if (argv.join(" ").startsWith(prefix)) return { status: 0, stdout: "", stderr: "", ...r };
    return { status: 0, stdout: "", stderr: "", inherit: opts.inherit };
  };
  return { calls, exec };
}

function home(t) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "hud-home-"));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  fs.mkdirSync(path.join(h, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(h, ".local", "bin", "hud"), "#!/bin/sh\n");
  return h;
}

const systemd = (t, answers) => {
  const h = home(t);
  const fx = fakeExec(answers);
  return { h, ...fx, manager: systemdManager({ exec: fx.exec, home: h, configHome: path.join(h, ".config") }) };
};

const listed = (run, extra = "") => ({ "loops/reviews.json": LOOP, "hud.local.toml": `[jobs]\nrun = ${JSON.stringify(run)}\n${extra}` });

test("systemd start installs the template once, writes HUD_ROOT and PATH as a drop-in, and enables the instance", async (t) => {
  const root = tree(t, listed(["reviews"]));
  const s = systemd(t, { "systemctl --user is-active": { stdout: "inactive\n", status: 3 } });
  const r = await cli(root, ["start", "reviews"], { manager: s.manager, env: { PATH: "/opt/bin:/usr/bin" } });
  assert.equal(r.code, 0, r.err);
  const unitDir = path.join(s.h, ".config", "systemd", "user");
  const template = fs.readFileSync(path.join(unitDir, "hud-job@.service"), "utf8");
  assert.match(template, /ExecStart=%h\/\.local\/bin\/hud job run %i/);
  const dropIn = fs.readFileSync(path.join(unitDir, "hud-job@reviews.service.d", "hud.conf"), "utf8");
  assert.match(dropIn, new RegExp(`Environment="HUD_ROOT=${fs.realpathSync(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.match(dropIn, /Environment="PATH=\/opt\/bin:\/usr\/bin"/);
  assert.ok(s.calls.includes("systemctl --user daemon-reload"));
  assert.ok(s.calls.includes("systemctl --user enable --now hud-job@reviews.service"));
});

test("systemd stop disables and stops; restart refreshes the drop-in and restarts; logs read the journal", async (t) => {
  const root = tree(t, listed(["reviews"]));
  const s = systemd(t);
  assert.equal((await cli(root, ["stop", "reviews"], { manager: s.manager })).code, 0);
  assert.equal((await cli(root, ["restart", "reviews"], { manager: s.manager, env: { PATH: "/x" } })).code, 0);
  assert.equal((await cli(root, ["logs", "reviews", "-n", "5"], { manager: s.manager })).code, 0);
  assert.ok(s.calls.includes("systemctl --user disable --now hud-job@reviews.service"));
  assert.ok(s.calls.includes("systemctl --user restart hud-job@reviews.service"));
  assert.ok(s.calls.includes("journalctl --user -u hud-job@reviews.service -n 5 --no-pager"));
  assert.ok(fs.existsSync(path.join(s.h, ".config", "systemd", "user", "hud-job@reviews.service.d", "hud.conf")));
});

test("start refuses a job this machine does not list, and an invalid one", async (t) => {
  const root = tree(t, listed([], '[jobs.bad]\nkind = "comand"\n'));
  const s = systemd(t);
  assert.match((await cli(root, ["start", "reviews"], { manager: s.manager })).err, /not in \[jobs\] run/);
  assert.match((await cli(root, ["start", "bad"], { manager: s.manager })).err, /unknown kind/);
  assert.equal(s.calls.filter((c) => c.includes("enable")).length, 0);
});

test("migration: start refuses while the old unit for the job is active, and names it", async (t) => {
  const root = tree(t, listed(["reviews", "remote"]));
  const s = systemd(t, {
    "systemctl --user is-active hud-loop@reviews.service": { stdout: "active\n" },
    "systemctl --user is-active hud-remote.service": { stdout: "inactive\n", status: 3 },
    "systemctl --user is-active hud-sync.timer": { stdout: "active\n" },
    "systemctl --user is-active": { stdout: "inactive\n", status: 3 },
  });
  const loop = await cli(root, ["start", "reviews"], { manager: s.manager });
  assert.equal(loop.code, 1);
  assert.match(loop.err, /hud-loop@reviews\.service is active/);
  assert.match(loop.err, /systemctl --user disable --now hud-loop@reviews\.service/);
  const sync = await cli(root, ["start", "remote"], { manager: s.manager });
  assert.match(sync.err, /hud-sync\.timer is active/);
  assert.equal(s.calls.filter((c) => c.includes("enable --now")).length, 0, "nothing was started");
});

test("single owner: start refuses a loop another machine's store shows ticking within its every", async (t) => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "hud-other-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, "loops", "reviews"), { recursive: true });
  const write = (at) => fs.writeFileSync(path.join(other, "loops", "reviews", "state.json"), JSON.stringify({ items: {}, last_tick: { at } }));
  const root = tree(t, { ...listed(["reviews"]), "hud.toml": `[read.laptop]\npath = "${other}"\n` });
  const s = systemd(t);
  write(new Date(Date.now() - 5 * 60_000).toISOString());
  const r = await cli(root, ["start", "reviews"], { manager: s.manager });
  assert.equal(r.code, 1);
  assert.match(r.err, /store laptop shows reviews ticking .*5m ago/);
  assert.match(r.err, /one host per loop/);
  write(new Date(Date.now() - 3 * 60 * 60_000).toISOString());
  assert.equal((await cli(root, ["start", "reviews"], { manager: s.manager })).code, 0, "a store that stopped ticking does not hold the loop");
});

test("systemd start refuses when the hud command the unit runs is not linked", async (t) => {
  const root = tree(t, listed(["reviews"]));
  const s = systemd(t);
  fs.rmSync(path.join(s.h, ".local", "bin", "hud"));
  const r = await cli(root, ["start", "reviews"], { manager: s.manager });
  assert.equal(r.code, 1);
  assert.match(r.err, /hud link/);
});

test("launchd start renders the job template with absolute paths and bootstraps it; stop boots it out and removes it", async (t) => {
  const root = tree(t, listed(["reviews"]));
  const h = home(t);
  const fx = fakeExec({ "launchctl print": { status: 113 } });
  const manager = launchdManager({ exec: fx.exec, home: h, uid: 501 });
  const r = await cli(root, ["start", "reviews"], { manager, env: { PATH: "/opt/bin:/usr/bin" } });
  assert.equal(r.code, 0, r.err);
  const plist = path.join(h, "Library", "LaunchAgents", "local.hud.job.reviews.plist");
  const text = fs.readFileSync(plist, "utf8");
  assert.doesNotMatch(text, /@@/);
  assert.match(text, /<string>job<\/string>\s*<string>run<\/string>\s*<string>reviews<\/string>/);
  assert.match(text, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.match(text, /\/opt\/bin:\/usr\/bin/);
  assert.ok(fx.calls.includes(`launchctl bootstrap gui/501 ${plist}`));
  assert.equal((await cli(root, ["stop", "reviews"], { manager })).code, 0);
  assert.ok(fx.calls.includes("launchctl bootout gui/501/local.hud.job.reviews"));
  assert.equal(fs.existsSync(plist), false);
});

test("launchd: serve refuses while the server's own agent is loaded", async (t) => {
  const root = tree(t, listed(["serve"]));
  const fx = fakeExec({ "launchctl print gui/501/local.hud.job": { status: 113 }, "launchctl print gui/501/local.hud": { status: 0 } });
  const r = await cli(root, ["start", "serve"], { manager: launchdManager({ exec: fx.exec, home: home(t), uid: 501 }) });
  assert.equal(r.code, 1);
  assert.match(r.err, /local\.hud is loaded/);
});

test("launchd: hand-made <label>.remote and <label>.sync agents run the bucket sync, so starting the remote job is refused and job list says where it runs", async (t) => {
  const root = tree(t, listed(["mail", "remote"], '[remote]\nurl = "gs://bkt/hud"\nhost = "a"\n'));
  const fx = fakeExec({ "launchctl print gui/501/local.hud.remote": { status: 0 }, "launchctl print gui/501/local.hud.sync": { status: 0 }, "launchctl print": { status: 113 } });
  const manager = launchdManager({ exec: fx.exec, home: home(t), uid: 501 });
  const r = await cli(root, ["start", "remote"], { manager });
  assert.equal(r.code, 1);
  assert.match(r.err, /local\.hud\.remote is loaded and runs the same work as job remote: stop it first \(launchctl bootout gui\/501\/local\.hud\.remote, then remove/);
  assert.match(r.err, /local\.hud\.sync is loaded/);
  const unlisted = tree(t, listed(["mail"]));
  const list = await cli(unlisted, ["list"], { manager });
  assert.match(list.out, /^remote\s+sync\s+runs here the old way: local\.hud\.remote, local\.hud\.sync \(to move it to jobs: launchctl bootout/m);
  assert.match(list.out, /^mail\s+mail\s+runs here$/m);
  const none = launchdManager({ exec: fakeExec({ "launchctl print": { status: 113 } }).exec, home: home(t), uid: 501 });
  assert.match((await cli(unlisted, ["list"], { manager: none })).out, /^remote\s+sync\s+-$/m, "nothing older loaded: -");
});

test("hud job status: the heartbeat, the unit's state and, for a loop, today's caps", async (t) => {
  const root = tree(t, {
    ...listed(["reviews"]),
    "loops/reviews/state.json": { day: localDay(), dispatched_today: 2, items: {}, last_tick: { at: new Date().toISOString(), found: 4, dispatched: 1 } },
    ".generated/jobs/reviews.json": { name: "reviews", kind: "loop", pid: 12, state: "running", started: "2026-06-01T00:00:00Z", last_run: { at: "2026-06-01T00:05:00Z", exit: 0, ok: true } },
  });
  const s = systemd(t, { "systemctl --user is-active hud-job@reviews.service": { stdout: "active\n" } });
  const r = await cli(root, ["status", "reviews"], { manager: s.manager });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /reviews\s+loop\s+runs here/);
  assert.match(r.out, /unit hud-job@reviews\.service: active/);
  assert.match(r.out, /last run 2026-06-01T00:05:00Z: exit 0/);
  assert.match(r.out, /caps: 2\/20 today/);
});

// ------------------------------------------------- restart, and old units

test("restart runs the same refusals as start: a loop another store shows ticking, and an old unit still running", async (t) => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "hud-other-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, "loops", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(other, "loops", "reviews", "state.json"), JSON.stringify({ items: {}, last_tick: { at: new Date(Date.now() - 5 * 60_000).toISOString() } }));
  const root = tree(t, { ...listed(["reviews"]), "hud.toml": `[read.laptop]\npath = "${other}"\n` });
  const s = systemd(t);
  for (const verb of ["start", "restart"]) {
    const r = await cli(root, [verb, "reviews"], { manager: s.manager });
    assert.equal(r.code, 1, verb);
    assert.match(r.err, /store laptop shows reviews ticking/, verb);
  }
  const plain = tree(t, listed(["reviews"]));
  const old = systemd(t, { "systemctl --user is-active hud-loop@reviews.service": { stdout: "active\n" } });
  for (const verb of ["start", "restart"]) assert.match((await cli(plain, [verb, "reviews"], { manager: old.manager })).err, /hud-loop@reviews\.service is active/, verb);
  assert.equal([...s.calls, ...old.calls].filter((c) => / (enable --now|restart) hud-job@/.test(c)).length, 0, "nothing was started or restarted");
});

test("an old unit activating, reloading, or waiting out Restart=always to come back refuses the start", async (t) => {
  const root = tree(t, listed(["reviews"]));
  for (const state of ["activating", "reloading"]) {
    const s = systemd(t, { "systemctl --user is-active hud-loop@reviews.service": { stdout: `${state}\n`, status: 3 } });
    const r = await cli(root, ["start", "reviews"], { manager: s.manager });
    assert.equal(r.code, 1, state);
    assert.match(r.err, new RegExp(`hud-loop@reviews\\.service is ${state}`));
    assert.match(r.err, /systemctl --user disable --now hud-loop@reviews\.service/);
  }
});

test("an old unit stopped but still enabled refuses the start: it comes back at the next login", async (t) => {
  const root = tree(t, listed(["reviews"]));
  const s = systemd(t, {
    "systemctl --user is-active hud-loop@reviews.service": { stdout: "inactive\n", status: 3 },
    "systemctl --user is-enabled hud-loop@reviews.service": { stdout: "enabled\n" },
  });
  const r = await cli(root, ["start", "reviews"], { manager: s.manager });
  assert.equal(r.code, 1);
  assert.match(r.err, /hud-loop@reviews\.service is enabled/);
  assert.match(r.err, /next login/);
  assert.match(r.err, /systemctl --user disable --now hud-loop@reviews\.service/);
  const off = systemd(t, { "systemctl --user is-enabled hud-loop@reviews.service": { stdout: "disabled\n", status: 1 }, "systemctl --user is-active": { stdout: "inactive\n", status: 3 } });
  assert.equal((await cli(root, ["start", "reviews"], { manager: off.manager })).code, 0, "a disabled, stopped old unit does not refuse");
});

// ------------------------------------------- serve and the port

import net from "node:net";

async function holdPort(t) {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => s.close());
  return s.address().port;
}

test("hud job start and restart serve refuse while something else holds the port, and name its pid", async (t) => {
  const port = await holdPort(t);
  const root = tree(t, { "hud.toml": `[serve]\nport = ${port}\n`, "hud.local.toml": '[jobs]\nrun = ["serve"]\n' });
  const s = systemd(t);
  for (const verb of ["start", "restart"]) {
    const r = await cli(root, [verb, "serve"], { manager: s.manager });
    assert.equal(r.code, 1, verb);
    assert.match(r.err, new RegExp(`port ${port} is held by pid ${process.pid}`), verb);
    assert.match(r.err, /which the serve job did not start/);
  }
  assert.equal(s.calls.filter((c) => / (enable --now|restart) hud-job@/.test(c)).length, 0);
});

test("the serve job's own server holding the port is not a refusal: restarting it is what restart is for", async (t) => {
  const port = await holdPort(t);
  // This process holds the port; its parent stands for the job's runner.
  const root = tree(t, {
    "hud.toml": `[serve]\nport = ${port}\n`,
    "hud.local.toml": '[jobs]\nrun = ["serve"]\n',
    ".generated/jobs/serve.json": { name: "serve", kind: "serve", state: "running", pid: process.ppid },
  });
  const s = systemd(t);
  const r = await cli(root, ["restart", "serve"], { manager: s.manager });
  assert.equal(r.code, 0, r.err);
});

test("start --all starts every job [jobs] run lists, in order, and nothing else", async (t) => {
  const root = tree(t, { ...listed(["reviews", "remote"]), "loops/watch.json": LOOP });
  const s = systemd(t, { "systemctl --user is-active": { stdout: "inactive\n", status: 3 } });
  const r = await cli(root, ["start", "--all"], { manager: s.manager, env: { PATH: "/x" } });
  assert.equal(r.code, 0, r.err);
  const enabled = s.calls.filter((c) => c.startsWith("systemctl --user enable --now"));
  assert.deepEqual(enabled, ["systemctl --user enable --now hud-job@reviews.service", "systemctl --user enable --now hud-job@remote.service"]);
  assert.match(r.out, /started hud-job@reviews\.service\nstarted hud-job@remote\.service/);
});

test("start --all goes on past a refusal, names it, and exits 1", async (t) => {
  const root = tree(t, listed(["reviews", "remote"]));
  const s = systemd(t, {
    "systemctl --user is-active hud-loop@reviews.service": { stdout: "active\n" },
    "systemctl --user is-active": { stdout: "inactive\n", status: 3 },
  });
  const r = await cli(root, ["start", "--all"], { manager: s.manager, env: { PATH: "/x" } });
  assert.equal(r.code, 1);
  assert.match(r.err, /not starting reviews: .*hud-loop@reviews\.service is active/);
  assert.deepEqual(s.calls.filter((c) => c.startsWith("systemctl --user enable --now")), ["systemctl --user enable --now hud-job@remote.service"]);
});

test("stop --all stops what [jobs] run lists and any other job still running", async (t) => {
  const root = tree(t, { ...listed(["reviews"]), "loops/watch.json": LOOP, "loops/backlog.json": LOOP });
  const s = systemd(t, {
    "systemctl --user is-active hud-job@watch.service": { stdout: "active\n" },
    "systemctl --user is-active": { stdout: "inactive\n", status: 3 },
  });
  const r = await cli(root, ["stop", "--all"], { manager: s.manager });
  assert.equal(r.code, 0, r.err);
  const stopped = s.calls.filter((c) => c.startsWith("systemctl --user disable --now"));
  assert.deepEqual(stopped, ["systemctl --user disable --now hud-job@reviews.service", "systemctl --user disable --now hud-job@watch.service"]);
});

test("--all with nothing listed does nothing and says so; a name with --all is refused", async (t) => {
  const root = tree(t, listed([]));
  const s = systemd(t, { "systemctl --user is-active": { stdout: "inactive\n", status: 3 }, "systemctl --user is-enabled": { stdout: "disabled\n", status: 1 } });
  const r = await cli(root, ["start", "--all"], { manager: s.manager });
  assert.equal(r.code, 0);
  assert.match(r.out, /nothing to do/);
  assert.equal((await cli(root, ["stop", "reviews", "--all"], { manager: s.manager })).code, 1);
  assert.equal(s.calls.filter((c) => / (enable --now|disable --now|restart) /.test(c)).length, 0);
});

test("--all with nothing listed fails and names an older unit still running the work, rather than reporting nothing to do", async (t) => {
  const root = tree(t, listed([]));
  const s = systemd(t, {
    "systemctl --user is-active hud-loop@reviews.service": { stdout: "active\n" },
    "systemctl --user is-active": { stdout: "inactive\n", status: 3 },
    "systemctl --user is-enabled": { stdout: "disabled\n", status: 1 },
  });
  for (const verb of ["start", "restart", "stop"]) {
    const r = await cli(root, [verb, "--all"], { manager: s.manager });
    assert.equal(r.code, 1, verb);
    assert.doesNotMatch(r.out, /nothing to do/, verb);
    assert.match(r.err, /lists no jobs, but older units still run HUD work/, verb);
    assert.match(r.err, /hud-loop@reviews\.service is active \(the work of job reviews\)/, verb);
  }
  assert.equal(s.calls.filter((c) => / (enable --now|disable --now|restart) /.test(c)).length, 0, "nothing was started or stopped");
});
