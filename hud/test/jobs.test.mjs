// hud job: what the HUD runs on its own, declared per machine in
// hud.local.toml, run by one command, and watched from one page. The service
// manager is injected everywhere, so nothing here calls systemctl or
// launchctl; every tree is a temp dir.

import { test } from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CONFIG_LOCAL_TOML, CONFIG_TOML, loadConfig, loadConfigDetail, servedConfig } from "../server.mjs";
import { KINDS, heartbeatFile, loadJobs, main, readHeartbeat, runJob } from "../jobs.mjs";

const LOOP = {
  schema: "hud.loop/1",
  every: "20m",
  caps: { per_day: 3, concurrent: 1, attempts: 2 },
  discover: ["true"],
  act: { cmd: ["true"], timeout: "5m" },
  done: { file: "out/{id}.json" },
};

/** A temp tree with the given files; objects are written as JSON. */
export function tree(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-jobs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

/** Runs main() with stdout and stderr captured. */
export async function cli(root, argv, opts = {}) {
  let out = "";
  let err = "";
  const code = await main(argv, root, { ...opts, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err };
}

// ------------------------------------------------------------------ include

test("include merges extra TOML files in order, with hud.local.toml last", (t) => {
  const root = tree(t, {
    [CONFIG_TOML]: '[serve]\nport = 4870\nhost = "127.0.0.1"\n',
    "private/a.toml": '[cards.queue]\nkind = "cmd"\ncmd = "a"\ntitle = "from a"\n[serve]\nport = 5001\n',
    "private/b.toml": '[cards.queue]\ntitle = "from b"\n',
    [CONFIG_LOCAL_TOML]: 'include = ["private/a.toml", "private/b.toml"]\n[serve]\nport = 5002\n',
  });
  const cfg = loadConfig(root);
  assert.equal(cfg.cards.queue.title, "from b", "a later include wins over an earlier one");
  assert.equal(cfg.cards.queue.cmd, "a", "tables merge key by key across includes");
  assert.equal(cfg.serve.port, 5002, "hud.local.toml is applied after its includes");
  assert.equal(cfg.serve.host, "127.0.0.1");
});

test("include: a missing file, a nested include and a bad line are warned with the file's name; the rest still loads", (t) => {
  const root = tree(t, {
    "frag.toml": 'include = ["other.toml"]\n[cards.x]\nkind = "cmd"\ncmd = "x"\nnot a line\n',
    [CONFIG_LOCAL_TOML]: 'include = ["frag.toml", "missing.toml", 7]\n',
  });
  const detail = loadConfigDetail(root);
  assert.equal(detail.data.cards.x.cmd, "x");
  const warns = detail.warns.join("\n");
  assert.match(warns, /frag\.toml: line 5/);
  assert.match(warns, /frag\.toml: include is read only from hud\.local\.toml/);
  assert.match(warns, /missing\.toml.*(absent|unreadable)/);
  assert.match(warns, /include must list file paths/);
});

test("/api/config never serves [jobs] or include, whichever file they came from", () => {
  const cfg = { ticket_url_template: "x", jobs: { run: ["a"] }, include: ["p.toml"], backup: { push: true }, remote: { url: "gs://b" } };
  assert.deepEqual(servedConfig(cfg), { ticket_url_template: "x" });
  assert.deepEqual(servedConfig({ jobs: { run: [] } }), {});
});

// ----------------------------------------------------------------- registry

test("a loop job is its loop file; remote, mail and serve are always declared; nothing runs unless listed", (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/watch.json": LOOP });
  const { jobs, run, errors } = loadJobs(root);
  assert.deepEqual(errors, []);
  assert.deepEqual([...jobs.keys()].sort(), ["mail", "remote", "reviews", "serve", "watch"]);
  assert.equal(jobs.get("reviews").kind, "loop");
  assert.equal(jobs.get("remote").kind, "sync");
  assert.equal(jobs.get("mail").kind, "mail");
  assert.equal(jobs.get("serve").kind, "serve");
  assert.deepEqual(run, [], "off by default");
});

test("[jobs] run names what this machine runs; a command job is checked field by field", (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    [CONFIG_LOCAL_TOML]: [
      "[jobs]",
      'run = ["reviews", "queue-board", "remote"]',
      "[jobs.queue-board]",
      'kind = "command"',
      'every = "5m"',
      'cmd = ["node", "producer.mjs"]',
      'board = "reviews/queue"',
      "[jobs.queue-board.hours]",
      'from = "09:00"',
      'to = "17:00"',
      "days = [1, 2, 3, 4, 5]",
    ].join("\n"),
  });
  const { jobs, run, errors } = loadJobs(root);
  assert.deepEqual(errors, []);
  assert.deepEqual(run, ["reviews", "queue-board", "remote"]);
  const q = jobs.get("queue-board");
  assert.equal(q.kind, "command");
  assert.equal(q.every, 5 * 60_000);
  assert.deepEqual(q.cmd, ["node", "producer.mjs"]);
  assert.deepEqual(q.board, { project: "reviews", name: "queue" });
  assert.deepEqual(q.hours, { days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00", tz: null });
});

test("a bad stanza is refused with its reason and the others keep their place", (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    [CONFIG_LOCAL_TOML]: [
      "[jobs]",
      'run = ["good", "bad-every", "typo", "nope"]',
      "[jobs.good]",
      'kind = "command"',
      'every = "1h"',
      'cmd = ["true"]',
      "[jobs.bad-every]",
      'kind = "command"',
      'every = "soon"',
      'cmd = ["true"]',
      'board = "Not A Slug"',
      "[jobs.typo]",
      'kind = "comand"',
      "[jobs.reviews]",
      'kind = "loop"',
      "[jobs.reviews.hours]",
      'from = "09:00"',
      'to = "17:00"',
      "[jobs.Bad_Name]",
      'kind = "command"',
    ].join("\n"),
  });
  const { jobs, errors } = loadJobs(root);
  assert.equal(jobs.get("good").kind, "command");
  assert.match(jobs.get("bad-every").error, /every must look like "5m"/);
  assert.match(jobs.get("bad-every").error, /board must be "<project>\/<name>"/);
  assert.match(jobs.get("typo").error, /unknown kind "comand"/);
  assert.match(jobs.get("reviews").error, /hours.*the loop owns its hours/);
  assert.ok(errors.some((e) => /jobs\.Bad_Name: name must be/.test(e)));
  assert.ok(errors.some((e) => /jobs\.run: "nope" is not a job/.test(e)));
});

test("a kind declared but not built yet is told apart from a typo", (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: '[jobs.later]\nkind = "future"\n' });
  const kinds = { ...KINDS, future: { status: "next", required: [] } };
  const { jobs } = loadJobs(root, { kinds });
  assert.match(jobs.get("later").error, /kind "future" is not built yet/);
  for (const k of ["loop", "sync", "serve", "command"]) assert.equal(KINDS[k].status, "now", k);
});

test("a loop stanza needs its loop file; a command stanza cannot take a loop's name", (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    [CONFIG_LOCAL_TOML]: '[jobs.ghost]\nkind = "loop"\n[jobs.reviews]\nkind = "command"\nevery = "5m"\ncmd = ["true"]\n',
  });
  const { jobs } = loadJobs(root);
  assert.match(jobs.get("ghost").error, /no loops\/ghost\.json/);
  assert.match(jobs.get("reviews").error, /loops\/reviews\.json makes reviews a loop job/);
});

test("[jobs] from an include counts like the local file's", (t) => {
  const root = tree(t, {
    "private/jobs.toml": '[jobs.board]\nkind = "command"\nevery = "5m"\ncmd = ["true"]\n',
    [CONFIG_LOCAL_TOML]: 'include = ["private/jobs.toml"]\n[jobs]\nrun = ["board"]\n',
  });
  const { jobs, run } = loadJobs(root);
  assert.equal(jobs.get("board").kind, "command");
  assert.deepEqual(run, ["board"]);
});

test("[jobs] in hud.toml is ignored and said: which jobs run is machine-local", (t) => {
  const root = tree(t, { [CONFIG_TOML]: '[jobs]\nrun = ["remote"]\n' });
  const { run, warnings } = loadJobs(root);
  assert.deepEqual(run, []);
  assert.ok(warnings.some((w) => /\[jobs\] in hud\.toml is ignored/.test(w)));
});

// ---------------------------------------------------------------- list, run

test("hud job list says each job's kind, whether it runs here, and why a stanza was refused", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["reviews"]\n[jobs.typo]\nkind = "comand"\n',
  });
  const { code, out } = await cli(root, ["list"], { manager: { legacy: async () => [] } });
  assert.equal(code, 0);
  assert.match(out, /^reviews\s+loop\s+runs here/m);
  assert.match(out, /^remote\s+sync\s+-/m);
  assert.match(out, /^typo\s+INVALID\s+.*unknown kind "comand"/m);
});

test("hud job run refuses a job this machine does not list, and an unknown or invalid one", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: '[jobs.x]\nkind = "command"\nevery = "5m"\ncmd = ["true"]\n[jobs.bad]\nkind = "comand"\n' });
  assert.match((await cli(root, ["run", "x", "--once"])).err, /x is not in \[jobs\] run in hud\.local\.toml/);
  assert.match((await cli(root, ["run", "nope", "--once"])).err, /no job nope/);
  assert.match((await cli(root, ["run", "bad", "--once"])).err, /unknown kind/);
});

test("a command job runs its command and writes a heartbeat: pid, started, last run and exit code", async (t) => {
  const root = tree(t, {
    [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["hello"]\n[jobs.hello]\nkind = "command"\nevery = "5m"\ncmd = ["node", "-e", "console.log(process.env.HUD_ROOT ? \'ok\' : \'no root\')"]\n',
  });
  const { jobs } = loadJobs(root);
  const out = [];
  await runJob(root, jobs.get("hello"), { once: true, stdout: (s) => out.push(s) });
  const hb = readHeartbeat(root, "hello");
  assert.equal(hb.name, "hello");
  assert.equal(hb.kind, "command");
  assert.equal(hb.pid, process.pid);
  assert.ok(Date.parse(hb.started));
  assert.equal(hb.last_run.exit, 0);
  assert.ok(Date.parse(hb.last_run.at));
  assert.match(out.join(""), /ok/);
  assert.equal(heartbeatFile(root, "hello"), path.join(root, ".generated", "jobs", "hello.json"));
});

test("a failing command is recorded by its name and exit code; its stderr goes to the job's log, not the heartbeat", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["fail"]\n[jobs.fail]\nkind = "command"\nevery = "5m"\ncmd = ["node", "-e", "console.error(\'went wrong\'); process.exit(4)"]\n' });
  const { jobs } = loadJobs(root);
  let err = "";
  await runJob(root, jobs.get("fail"), { once: true, stdout: () => {}, stderr: (s) => (err += s) });
  const hb = readHeartbeat(root, "fail");
  assert.equal(hb.last_run.exit, 4);
  assert.equal(hb.last_run.error, "node: exit 4");
  assert.match(err, /went wrong/);
});

test("a long-running job exits 0 after a pass once its hud code changed, so its supervisor restarts it on the new code", async (t) => {
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["hello", "reviews"]\n[jobs.hello]\nkind = "command"\nevery = "5m"\ncmd = ["node", "-e", "console.log(1)"]\n',
  });
  const { jobs } = loadJobs(root);
  const codeChanged = () => "hud code changed under x; exiting\n";
  const out = [];
  // Not --once: without the code check each of these would run forever.
  assert.equal(await runJob(root, jobs.get("hello"), { stdout: (s) => out.push(s), codeChanged }), 0);
  assert.match(out.join(""), /hud code changed/);
  assert.equal(readHeartbeat(root, "hello").runs, 1);
  assert.equal(await runJob(root, jobs.get("reviews"), { stdout: () => {}, codeChanged }), 0);
  assert.equal(readHeartbeat(root, "reviews").runs, 1);
});

test("a loop job runs its loop pass by pass, and the heartbeat records each pass", async (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["reviews"]\n' });
  const { jobs } = loadJobs(root);
  await runJob(root, jobs.get("reviews"), { once: true, stdout: () => {} });
  const hb = readHeartbeat(root, "reviews");
  assert.equal(hb.kind, "loop");
  assert.equal(hb.last_run.exit, 0);
  assert.ok(fs.existsSync(path.join(root, "loops", "reviews", "state.json")), "the pass ran");
});

test("sync and serve jobs run their child and record its exit", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["remote", "serve"]\n' });
  const { jobs } = loadJobs(root);
  const seen = [];
  const spawnChild = async (argv, env) => (seen.push([argv.slice(1).join(" "), env.HUD_ROOT, env.HUD_PORT]), 3);
  await runJob(root, jobs.get("remote"), { once: true, spawnChild, stdout: () => {} });
  await runJob(root, jobs.get("serve"), { once: true, spawnChild, stdout: () => {} });
  assert.match(seen[0][0], /remote\/cli\.mjs run$/);
  assert.equal(seen[0][1], root);
  assert.match(seen[1][0], /server\.mjs$/);
  assert.equal(seen[1][2], "4870", "the server's port comes from [serve], else the default");
  assert.equal(readHeartbeat(root, "remote").last_run.exit, 3);
});

test("the mail job runs the fast mail poller with HUD_ROOT set", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["mail"]\n' });
  const { jobs, run, errors } = loadJobs(root);
  assert.deepEqual(errors, []);
  assert.deepEqual(run, ["mail"]);
  const seen = [];
  const spawnChild = async (argv, env) => (seen.push([argv.slice(1).join(" "), env.HUD_ROOT]), 0);
  await runJob(root, jobs.get("mail"), { once: true, spawnChild, stdout: () => {} });
  assert.match(seen[0][0], /\/mail\.mjs poll$/);
  assert.equal(seen[0][1], root);
});

// ------------------------------------------------------------ command, serve

const BOARD_DOC = { schema: "hud.board/1", title: "Queue", generated: "2026-01-02T03:04:05Z", sources: [], columns: [], rows: [{ id: "a", label: "A" }], edges: [] };

test("a board job writes its stdout through writeBoard, and an invalid document never replaces the last good board", async (t) => {
  const root = tree(t, {
    "producer.json": BOARD_DOC,
    [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["queue"]\n[jobs.queue]\nkind = "command"\nevery = "5m"\ncmd = ["node", "-e", "process.stdout.write(require(\'fs\').readFileSync(\'producer.json\', \'utf8\'))"]\nboard = "reviews/queue"\n',
  });
  const { jobs } = loadJobs(root);
  await runJob(root, jobs.get("queue"), { once: true, stdout: () => {} });
  const file = path.join(root, "projects", "reviews", "boards", "queue.json");
  const good = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(good).title, "Queue");
  assert.equal(readHeartbeat(root, "queue").last_run.board, "reviews/queue");

  fs.writeFileSync(path.join(root, "producer.json"), JSON.stringify({ ...BOARD_DOC, schema: "nope" }));
  await runJob(root, jobs.get("queue"), { once: true, stdout: () => {} });
  assert.equal(fs.readFileSync(file, "utf8"), good, "the last good board stands");
  const hb = readHeartbeat(root, "queue");
  assert.equal(hb.last_run.ok, false);
  assert.match(hb.last_run.error, /board not written/);

  fs.writeFileSync(path.join(root, "producer.json"), "not json");
  await runJob(root, jobs.get("queue"), { once: true, stdout: () => {} });
  assert.equal(fs.readFileSync(file, "utf8"), good);
  assert.match(readHeartbeat(root, "queue").last_run.error, /board not written/);
});

test("a command job outside its hours does not run, and its heartbeat says it is waiting", async (t) => {
  const marker = "ran.txt";
  const root = tree(t, {
    [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["night"]\n[jobs.night]\nkind = "command"\nevery = "5m"\ncmd = ["node", "-e", "require('fs').writeFileSync('${marker}', 'x')"]\n[jobs.night.hours]\nfrom = "00:00"\nto = "00:01"\ndays = [0]\n`,
  });
  const { jobs } = loadJobs(root);
  const job = jobs.get("night");
  // A Wednesday at noon is outside Sunday 00:00-00:01.
  await runJob(root, job, { once: true, stdout: () => {}, now: () => new Date(2026, 5, 17, 12, 0) });
  assert.equal(fs.existsSync(path.join(root, marker)), false);
  assert.match(readHeartbeat(root, "night").waiting, /outside hours/);
});

test("hud job serves answers whether hud start should go through the serve job: only when serve runs here and systemd manages jobs", async (t) => {
  const listed = tree(t, { [CONFIG_LOCAL_TOML]: '[jobs]\nrun = ["serve"]\n' });
  const unlisted = tree(t, {});
  assert.equal((await cli(listed, ["serves"], { platform: "linux" })).code, 0);
  assert.equal((await cli(listed, ["serves"], { platform: "darwin" })).code, 1, "macOS keeps the server's own launchd agent");
  assert.equal((await cli(unlisted, ["serves"], { platform: "linux" })).code, 1);
});

test("hud start and stop go through the serve job where it is safe, and keep their old paths otherwise", () => {
  const hud = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "hud"), "utf8");
  const start = hud.slice(hud.indexOf("cmd_start() {"), hud.indexOf("cmd_stop() {"));
  const stop = hud.slice(hud.indexOf("cmd_stop() {"), hud.indexOf("cmd_restart() {"));
  for (const [body, verb] of [[start, "start"], [stop, "stop"]]) {
    assert.match(body, /serve_is_job/, `${verb} asks first`);
    assert.match(body, new RegExp(`"\\$JOBS_JS" ${verb} serve`), `${verb} delegates to hud job ${verb} serve`);
  }
  assert.match(hud, /JOBS_JS="\$\{HUD_JOBS_JS:-\$MACHINERY_DIR\/jobs\.mjs\}"/);
  assert.match(hud, /serve_is_job\(\) \{[\s\S]*have_launchd && return 1[\s\S]*"\$JOBS_JS" serves/);
});

// ----------------------------------------------- stopping a command job

const until = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const aliveNow = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const commandJob = (t, name, cmd, every = "5m") => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["${name}"]\n[jobs.${name}]\nkind = "command"\nevery = "${every}"\ncmd = ${JSON.stringify(cmd)}\n` });
  return { root, job: loadJobs(root).jobs.get(name) };
};

test("stopping a command job stops its command's whole process group, and the heartbeat says stopped, by signal", async (t) => {
  const { root, job } = commandJob(t, "slow", ["sh", "-c", "sleep 30 & echo $! > child.pid; wait"]);
  const signals = new EventEmitter();
  const done = runJob(root, job, { stdout: () => {}, stderr: () => {}, signals });
  const pidFile = path.join(root, "child.pid");
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim());
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(aliveNow(grandchild));
  signals.emit("SIGTERM");
  assert.equal(await done, 143);
  await until(() => !aliveNow(grandchild), 3000);
  const hb = readHeartbeat(root, "slow");
  assert.equal(hb.state, "stopped");
  assert.equal(hb.last_run.signal, "SIGTERM");
  assert.equal(hb.last_run.exit, null, "a signal is not an exit code");
  assert.equal(hb.last_run.error, "sh: killed by SIGTERM");
});

test("stopping a command job between passes ends it at once", async (t) => {
  const { root, job } = commandJob(t, "idle", ["true"], "1h");
  const signals = new EventEmitter();
  const done = runJob(root, job, { stdout: () => {}, signals });
  await until(() => readHeartbeat(root, "idle")?.runs === 1);
  signals.emit("SIGTERM");
  assert.equal(await done, 143);
  assert.equal(readHeartbeat(root, "idle").state, "stopped");
});

test("a command killed by a signal is recorded as that signal; 127 is kept for a command that does not exist", async (t) => {
  const killed = commandJob(t, "killed", ["sh", "-c", "kill -KILL $$"]);
  await runJob(killed.root, killed.job, { once: true, stdout: () => {} });
  const k = readHeartbeat(killed.root, "killed").last_run;
  assert.deepEqual([k.exit, k.signal, k.error], [null, "SIGKILL", "sh: killed by SIGKILL"]);
  const missing = commandJob(t, "missing", ["/nonexistent/private/tool", "--flag"]);
  await runJob(missing.root, missing.job, { once: true, stdout: () => {} });
  const m = readHeartbeat(missing.root, "missing").last_run;
  assert.equal(m.exit, 127);
  assert.equal(m.error, "tool: not found");
});

// ------------------------------------------- a command that ignores TERM

const TRAPS_TERM = ["sh", "-c", "trap '' TERM; echo $$ > child.pid; while :; do sleep 0.1; done"];

test("stop_grace and every are checked: durations, and nothing a timer cannot wait", (t) => {
  const root = tree(t, {
    [CONFIG_LOCAL_TOML]: '[jobs.a]\nkind = "command"\nevery = "30d"\ncmd = ["true"]\n[jobs.b]\nkind = "command"\nevery = "5m"\nstop_grace = "soon"\ncmd = ["true"]\n[jobs.c]\nkind = "command"\nevery = "24d"\nstop_grace = "2s"\ncmd = ["true"]\n',
  });
  const { jobs } = loadJobs(root);
  assert.match(jobs.get("a").error, /every must be under 24 days/);
  assert.match(jobs.get("b").error, /stop_grace must look like "10s"/);
  assert.equal(jobs.get("c").every, 24 * 24 * 60 * 60_000);
  assert.equal(jobs.get("c").stop_grace, 2000);
  assert.equal(loadJobs(tree(t, { [CONFIG_LOCAL_TOML]: '[jobs.d]\nkind = "command"\nevery = "5m"\ncmd = ["true"]\n' })).jobs.get("d").stop_grace, 10_000, "10s unless the job says");
});

test("a stop that the command ignores is followed by SIGKILL after stop_grace, so nothing outlives the runner", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["stubborn"]\n[jobs.stubborn]\nkind = "command"\nevery = "5m"\nstop_grace = "1s"\ncmd = ${JSON.stringify(TRAPS_TERM)}\n` });
  const job = loadJobs(root).jobs.get("stubborn");
  const signals = new EventEmitter();
  const done = runJob(root, job, { stdout: () => {}, stderr: () => {}, signals });
  const pidFile = path.join(root, "child.pid");
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim());
  const sh = Number(fs.readFileSync(pidFile, "utf8"));
  const t0 = Date.now();
  signals.emit("SIGTERM");
  assert.equal(await done, 143);
  assert.ok(Date.now() - t0 >= 900, "TERM first, and a grace to act on it");
  await until(() => !aliveNow(sh), 3000);
  const last = readHeartbeat(root, "stubborn").last_run;
  assert.equal(last.signal, "SIGKILL");
  assert.equal(last.error, "sh: killed by SIGKILL");
});

test("a run past its every that ignores TERM is killed after stop_grace too", async (t) => {
  const root = tree(t, { [CONFIG_LOCAL_TOML]: `[jobs]\nrun = ["slowpoke"]\n[jobs.slowpoke]\nkind = "command"\nevery = "1s"\nstop_grace = "1s"\ncmd = ${JSON.stringify(TRAPS_TERM)}\n` });
  const job = loadJobs(root).jobs.get("slowpoke");
  await runJob(root, job, { once: true, stdout: () => {}, stderr: () => {} });
  const sh = Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"));
  await until(() => !aliveNow(sh), 3000);
  const last = readHeartbeat(root, "slowpoke").last_run;
  assert.equal(last.signal, "SIGKILL");
  assert.equal(last.error, "sh: timed out after 1s");
});
