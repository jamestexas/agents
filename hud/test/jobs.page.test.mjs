// The jobs page: /j and /j/<name>, fed by /api/job and /api/job/<name>, the
// same document `hud job status --json` prints. Read-only like every other
// GET route; a loop's items grouped by what they are doing, each with its
// latest review run, and rows from another machine's store marked as theirs.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveRoute } from "../server.mjs";
import { localDay } from "../loop.mjs";
import { cli, tree } from "./jobs.test.mjs";
import { loadJobs, runJob } from "../jobs.mjs";
import { machineId } from "../loop.mjs";
import { running, serve } from "./review-fixtures.mjs";

const LOOP = { schema: "hud.loop/1", title: "Reviews", every: "20m", caps: { per_day: 5, concurrent: 2, attempts: 2 }, discover: ["true"], act: { cmd: ["true"], cost_field: "total_cost_usd" }, done: { file: "out/{id}.json" } };
const now = new Date();
const iso = (minsAgo) => new Date(now.getTime() - minsAgo * 60_000).toISOString();

function jobsTree(t) {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "hud-other-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, "loops", "reviews"), { recursive: true });
  fs.writeFileSync(path.join(other, "loops", "reviews", "state.json"), JSON.stringify({ items: { "o/r#9": { status: "running", lane: "mine", title: "theirs", started: iso(3) } }, last_tick: { at: iso(400) } }));
  const root = tree(t, {
    "loops/reviews.json": LOOP,
    "loops/reviews/state.json": {
      day: localDay(now),
      dispatched_today: 3,
      spend: { day: localDay(now), usd: 1.25, reported: 2, unreported: 1 },
      last_tick: { at: iso(2), found: 5, dispatched: 1 },
      items: {
        "owner/repo#101": { status: "running", lane: "mine", title: "still running", url: "https://github.com/owner/repo/pull/101", started: iso(22) },
        "o/r#2": { status: "queued", lane: "mine", title: "next up" },
        "o/r#3": { status: "held", lane: "team", hold: "waits on you", hold_kind: "you", reason: "waits on you" },
        "o/r#4": { status: "held", lane: "team", hold: "team approved", hold_kind: "team", reason: "team approved" },
        "o/r#5": { status: "done", lane: "mine", finished: iso(30), cost_usd: 0.5 },
        "o/r#6": { status: "done", lane: "mine", finished: "2000-01-01T00:00:00Z" },
        "o/r#7": { status: "deadletter", lane: "mine", reason: "exited 1" },
      },
    },
    "projects/example-one/prs/PR-101/raw/state.json": JSON.stringify(running),
    ".generated/jobs/reviews.json": { name: "reviews", kind: "loop", pid: 42, state: "running", started: iso(60), last_run: { at: iso(2), exit: 0, ok: true } },
    "hud.toml": `[read.laptop]\npath = "${other}"\n[cards.reviews]\nkind = "fs"\nglob = "projects/*/prs/PR-*/raw/state.json"\nshape = "review-state"\n[cards.loops]\nkind = "cmd"\ncmd = "hud loop status --rows"\nshape = "loop"\n[cards.notes]\nkind = "fs"\nglob = "notes/*.json"\nshape = "pages"\n`,
    "hud.local.toml": '[jobs]\nrun = ["reviews", "board"]\n[jobs.board]\nkind = "command"\nevery = "5m"\ncmd = ["node", "/private/producer.mjs"]\nboard = "reviews/queue"\n',
  });
  return root;
}

test("routes: /j is the overview and /j/<name> one job; anything else under /j is refused", () => {
  assert.deepEqual(resolveRoute("/j"), { kind: "jobs" });
  assert.deepEqual(resolveRoute("/j/"), { kind: "jobs" });
  assert.deepEqual(resolveRoute("/j/reviews"), { kind: "job", job: "reviews" });
  assert.equal(resolveRoute("/j/a/b").kind, "invalid");
  assert.equal(resolveRoute("/j/%2e%2e").kind, "invalid");
  assert.deepEqual(resolveRoute("/jobs"), { kind: null }, "only the one-letter route");
});

test("GET /j and /j/<name> serve the app shell", async (t) => {
  const { get } = await serve(t, jobsTree(t));
  for (const p of ["/j", "/j/reviews", "/j/nope"]) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    assert.match(await res.text(), /<html/i);
  }
});

test("/api/job: one entry per job, with caps, spend, heartbeat and other machines' ticks, and no command line", async (t) => {
  const { get, verb } = await serve(t, jobsTree(t));
  const res = await get("/api/job");
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.equal(doc.schema, "hud.job-status/1");
  const reviews = doc.jobs.find((j) => j.name === "reviews");
  assert.equal(reviews.run_here, true);
  assert.equal(reviews.unit, null, "the server never asks a service manager");
  assert.equal(reviews.heartbeat.pid, 42);
  assert.deepEqual(reviews.loop.caps, { per_day: 5, dispatched_today: 3, concurrent: 2, running: 1 });
  assert.deepEqual(reviews.loop.spend, { day: localDay(now), usd: 1.25, reported: 2, unreported: 1 });
  assert.deepEqual(reviews.loop.elsewhere, [{ store: "laptop", last_tick: iso(400), ticking: false }]);
  const board = doc.jobs.find((j) => j.name === "board");
  assert.deepEqual(board.command, { every_s: 300, hours: null, board: "reviews/queue" });
  assert.doesNotMatch(JSON.stringify(doc), /producer\.mjs/, "a command's path can be private; it is never served");
  assert.deepEqual(doc.sidebar_cards.sort(), ["loops", "reviews"], "the cards a job page would duplicate");
  assert.equal((await verb("POST", "/api/job")).status, 405);
});

test("/api/job/<name>: a loop's items grouped by status, held by kind, with the review run joined and other stores read-only", async (t) => {
  const { get } = await serve(t, jobsTree(t));
  const doc = await (await get("/api/job/reviews")).json();
  const ids = (g) => g.map((r) => r.id).sort();
  assert.deepEqual(ids(doc.items.running), ["o/r#9", "owner/repo#101"]);
  assert.deepEqual(ids(doc.items.queued), ["o/r#2"]);
  assert.deepEqual(Object.keys(doc.items.held_by_kind).sort(), ["team", "you"]);
  assert.deepEqual(ids(doc.items.done_today), ["o/r#5"], "done on an earlier day is not today's");
  assert.deepEqual(ids(doc.items.deadletter), ["o/r#7"]);
  const mine = doc.items.running.find((r) => r.id === "owner/repo#101");
  assert.equal(mine.readonly, false);
  assert.equal(mine.review.phase, "refute", "the latest review run for the pull request");
  const theirs = doc.items.running.find((r) => r.id === "o/r#9");
  assert.equal(theirs.store, "laptop");
  assert.equal(theirs.readonly, true);
  assert.equal(doc.items.done_today[0].cost_usd, 0.5);
  assert.equal((await get("/api/job/nope")).status, 404);
  assert.equal((await get("/api/job/a%2Fb")).status, 404);
});

test("hud job status --json prints the document the page reads, with the unit's state added", async (t) => {
  const root = jobsTree(t);
  const manager = { kind: "fake", unit: (n) => `unit-${n}`, state: async (n) => (n === "reviews" ? "active" : "inactive") };
  const r = await cli(root, ["status", "--json"], { manager });
  assert.equal(r.code, 0, r.err);
  const doc = JSON.parse(r.out);
  assert.equal(doc.schema, "hud.job-status/1");
  assert.deepEqual(doc.jobs.find((j) => j.name === "reviews").unit, { name: "unit-reviews", state: "active" });
  assert.equal(doc.jobs.find((j) => j.name === "reviews").loop.spend.usd, 1.25);
  const text = await cli(root, ["status", "reviews"], { manager });
  assert.match(text.out, /spend today: \$1\.25 from 2 act\(s\), 1 not reported/);
});

test("spend with nothing reported today reads 'not reported', not $0.00", async (t) => {
  const root = tree(t, { "loops/reviews.json": LOOP, "loops/reviews/state.json": { items: {}, spend: { day: localDay(now), usd: 0, reported: 0, unreported: 2 } }, "hud.local.toml": '[jobs]\nrun = ["reviews"]\n' });
  const manager = { kind: "fake", unit: (n) => n, state: async () => "inactive" };
  const r = await cli(root, ["status", "reviews", "--json"], { manager });
  assert.equal(JSON.parse(r.out).jobs[0].loop.spend.usd, null);
  assert.match((await cli(root, ["status", "reviews"], { manager })).out, /spend today: not reported/);
});

// ----------------------------------------------------------------- the page

const HTML = fs.readFileSync(path.join(import.meta.dirname, "..", "ui", "index.html"), "utf8");
const fn = (name) => {
  const start = HTML.indexOf(`function ${name}(`);
  assert.ok(start > 0, `index.html defines ${name}`);
  const next = HTML.indexOf("\n      function ", start + 10);
  const nextAsync = HTML.indexOf("\n      async function ", start + 10);
  const end = Math.min(...[next, nextAsync].filter((i) => i > 0));
  return HTML.slice(start, end);
};

test("the page opens /j and /j/<name> from /api/job, the way /p opens from /api/project", () => {
  assert.match(fn("applyLocation"), /route\.kind === "jobs"[\s\S]*openJobs\(/);
  assert.match(fn("applyLocation"), /route\.kind === "job"[\s\S]*openJob\(route\.job/);
  assert.match(fn("openJobs"), /fetch\("\/api\/job"/);
  assert.match(fn("openJob"), /fetch\("\/api\/job\/" \+ encodeURIComponent\(name\)/);
  assert.match(fn("renderNav"), /navLink\("\/j", "Jobs"/);
});

test("a job page is tables and lists, never the board's graph", () => {
  for (const name of ["openJobs", "openJob", "jobsNode", "jobNode", "jobItemsNode"]) {
    assert.doesNotMatch(fn(name), /mermaid|renderBoard|graphNode/i, `${name} draws no graph`);
  }
  assert.match(fn("jobsNode"), /gridNode\(/, "the overview is a table");
  assert.match(fn("jobItemsNode"), /gridNode\(/, "each group of items is a table");
  assert.match(fn("jobItemsNode"), /readonly/, "another machine's rows are marked");
});

test("while a job page is open, the sidebar cards that list the same items are hidden, and come back after", () => {
  assert.match(fn("hideDuplicateCards"), /sidebar_cards/);
  assert.match(fn("hideDuplicateCards"), /job-dupe/);
  assert.match(HTML, /body\.job-open \.job-dupe\s*\{[^}]*display:\s*none/);
  assert.match(fn("applyLocation"), /classList\.toggle\("job-open"/);
});

test("a failed command's argv and paths are never served, whether the runner wrote them or an older heartbeat did", async (t) => {
  const root = jobsTree(t);
  // A real failed run: a script under a private path that does not exist.
  await runJob(root, loadJobs(root).jobs.get("board"), { once: true, stdout: () => {}, stderr: () => {} });
  const { get } = await serve(t, root);
  const fresh = await (await get("/api/job")).text();
  assert.doesNotMatch(fresh, /private|producer/);
  assert.match(JSON.parse(fresh).jobs.find((j) => j.name === "board").heartbeat.last_run.error, /^node: exit \d+$/);
  // A heartbeat from before this rule, carrying a command line.
  const hb = path.join(root, ".generated", "jobs", "board.json");
  fs.writeFileSync(hb, JSON.stringify({ name: "board", kind: "command", state: "stopped", last_run: { at: iso(1), exit: 1, ok: false, error: "Command failed: node /private/producer.mjs" } }));
  for (const p of ["/api/job", "/api/job/board"]) {
    const text = await (await get(p)).text();
    assert.doesNotMatch(text, /private|producer/, p);
  }
});

test("a heartbeat that says running with a dead pid on this machine is shown as dead", async (t) => {
  const root = tree(t, {
    "hud.local.toml": '[jobs]\nrun = ["x"]\n[jobs.x]\nkind = "command"\nevery = "5m"\ncmd = ["true"]\n',
    ".generated/jobs/x.json": { name: "x", kind: "command", state: "running", pid: 2 ** 22 + 12345, machine: machineId(), started: iso(10) },
  });
  const manager = { kind: "fake", unit: (n) => n, state: async () => "inactive" };
  const doc = JSON.parse((await cli(root, ["status", "x", "--json"], { manager })).out);
  assert.equal(doc.jobs[0].heartbeat.state, "dead");
  assert.match((await cli(root, ["status", "x"], { manager })).out, /dead/);
});
